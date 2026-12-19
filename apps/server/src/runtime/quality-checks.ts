import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { QualityCheck as Check } from '@agent-office/shared';
import {
  assertPathInsideRoot,
  readBoundedTextFile,
  resolveGitBinary,
} from '../common/fs-safety';

const exec = promisify(execFile);
const MAX_BYTES = 4 * 1024 * 1024;
const dictionary =
  /(?:^|\/)(?:i18n|locales?|translations?|lang(?:uages?)?|messages?)\/.*\.json$/i;
const gitCheck = 'Git 补丁检查';
const localeCheck = '多语种内容检查';

/** Keep the review rubric scoped to the candidate; automated checks alone never certify the UI or the translation. */
export function qualityChecklist(files: string[]): string {
  const rules = [
    '仅复核当前待验收版本，逐项对照需求，说明实测证据和未验证范围。不得以修改者自检代替复查。',
  ];
  if (
    files.some(
      (file) =>
        /\.(?:html?|[jt]sx?|css|scss|vue|svelte|astro|php|mdx)$/i.test(file) ||
        dictionary.test(file),
    )
  ) {
    rules.push(
      '网站：以此版本的本地预览为准，检查受影响的桌面和移动页面、导航、链接、询价入口及 SEO。不得向生产环境提交表单。',
    );
  }
  if (files.some((file) => dictionary.test(file))) {
    rules.push(
      '翻译：对照原文逐项核查漏译、术语与上下文、型号、压力等级、单位、变量和链接，检查切换语种后的回退与排版。技术事实冲突需明确指出，不可自行推断。',
    );
  }
  return rules.join('\n');
}

/** Only read the current candidate and Git objects. No shell, npm scripts, external diff tools or text converters. */
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await exec(
    resolveGitBinary(),
    [
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.quotepath=false',
      ...args,
    ],
    {
      cwd,
      windowsHide: true,
      shell: false,
      timeout: 12_000,
      maxBuffer: MAX_BYTES,
      encoding: 'utf8',
    },
  );
  return stdout;
}

async function textFile(
  cwd: string,
  path: string,
  limit = MAX_BYTES,
): Promise<string | undefined> {
  const file = await assertPathInsideRoot(cwd, path);
  try {
    const { content, truncated } = await readBoundedTextFile(file, limit);
    if (truncated) throw new Error('file size limit');
    return content.replace(/^\uFEFF/, '');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function baseline(cwd: string) {
  const meta = await textFile(cwd, '.agent-office-wt.json', 8192);
  if (meta === undefined) return 'HEAD';
  const revision = JSON.parse(meta).baseCommit;
  if (
    typeof revision !== 'string' ||
    !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(revision)
  ) {
    throw new Error('invalid base commit');
  }
  return revision;
}

/** Avoid command-line truncation on Windows. A candidate can contain thousands of changed paths. */
function* batches(files: string[]) {
  let batch: string[] = [],
    length = 0;
  for (const file of files) {
    if (length + file.length > 16_000 && batch.length) {
      yield batch;
      batch = [];
      length = 0;
    }
    batch.push(file);
    length += file.length + 3;
  }
  if (batch.length) yield batch;
}

/** Never echo Git's raw stdout: whitespace diagnostics also include the offending source line. */
async function checkPatch(
  cwd: string,
  base: string,
  files: string[],
): Promise<Check> {
  let untracked = 0,
    inspected = 0;
  for (const batch of batches(files)) {
    try {
      await git(
        cwd,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--check',
        base,
        '--',
        ...batch,
      );
      const extra = await git(
        cwd,
        'ls-files',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...batch,
      );
      // Untracked files are invisible to git diff. Inspect only named, bounded source files,
      // without changing the index or applying a project's Git filters to their contents.
      const selected = new Set(batch);
      for (const file of extra.split('\0')) {
        if (!selected.has(file)) continue;
        untracked++;
        if (
          !/\.(?:[mc]?[jt]sx?|json|html?|s?css|vue|svelte|astro|php|xml|ya?ml|py|txt)$/i.test(
            file,
          )
        )
          continue;
        const content = await textFile(cwd, file).catch(() => undefined);
        if (content === undefined || content.includes('\0')) continue;
        inspected++;
        const issue = /^(?:<{7}|={7}|>{7})(?: |\r?$)|[ \t]\r?$/m.exec(content);
        if (issue) {
          const line = content.slice(0, issue.index).split('\n').length;
          return {
            name: gitCheck,
            status: 'failed',
            evidence:
              '新文件含行尾空白或冲突标记：' + file.slice(-160) + ':' + line,
          };
        }
      }
    } catch (error) {
      const output = (error as { stdout?: string }).stdout || '';
      const positions = [...output.matchAll(/^([^+\r\n][^\r\n]*?:\d+): /gm)]
        .slice(0, 4)
        .map((match) => match[1].slice(0, 160));
      return {
        name: gitCheck,
        status: 'failed',
        inconclusive: !positions.length,
        evidence: positions.length
          ? 'git diff --check 检出空白或冲突标记：' + positions.join('；')
          : 'git diff --check 未能完成，请检查版本基线和 Git 工作区。',
      };
    }
  }
  const tracked = files.length - untracked;
  return {
    name: gitCheck,
    status: tracked + inspected > 0 ? 'passed' : 'skipped',
    evidence:
      'git diff --check：已跟踪文件 ' +
      tracked +
      ' 个；另检查新文本 ' +
      inspected +
      ' 个，跳过 ' +
      (untracked - inspected) +
      ' 个。',
  };
}

type Entry = { key: string; value: string };

/** JSON-encoded paths distinguish a literal dotted translation key from an equivalent nested path. */
function entries(raw: string): Map<string, Entry> {
  const output = new Map<string, Entry>();
  function visit(value: unknown, path: string[]) {
    if (path.length > 64) throw new Error('dictionary nesting limit');
    if (typeof value === 'string' || value === null)
      output.set(JSON.stringify(path), {
        key: path.at(-1)!,
        value: value ?? '',
      });
    else if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value))
        visit(child, [...path, key]);
    }
  }
  const root = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!root || typeof root !== 'object')
    throw new Error('expected JSON object');
  visit(root, []);
  return output;
}

function variables(text: string) {
  return (
    text.match(
      /\{\{\s*[\w.-]+\s*\}\}|\$?\{\s*[\w.-]+\s*\}|%(?:\d+\$)?[sdif]/g,
    ) ?? []
  )
    .map((item) => item.replace(/\s+/g, ''))
    .sort()
    .join('|');
}

function links(text: string) {
  return (
    text.match(
      /(?:https?:\/\/|mailto:|tel:)[^\s<>"'“”]+|(?<=\b(?:href|src)=["'])\/[^\s"']+/gi,
    ) ?? []
  )
    .map((item) => item.replace(/[.,;:!?)，。；：！？）»]+$/g, ''))
    .sort()
    .join('|');
}

// Preserve multiplicity while allowing reordered clauses, decimal commas, localized units, and spacing.
const units: Record<string, string> = {
  мпа: 'mpa',
  кпа: 'kpa',
  бар: 'bar',
  мм: 'mm',
  кг: 'kg',
  '°с': '°c',
  '℃': '°c',
  '℉': '°f',
};
function specifications(text: string) {
  const normalized = text
    .toLowerCase()
    .replace(/(?<=\d),(?=\d)/g, '.')
    .replace(/−/g, '-')
    .replace(/мм\s*вод\.\s*ст\.|mmh₂o/g, 'mmh2o');
  const codes =
    normalized.match(
      /(?<![a-z])(?:dn|pn)\s*\d+(?:\.\d+)?|\b(?:wcb|wcc|wc6|wc9|cf8m?|cf3m?|lcb|lcc)\b/g,
    ) ?? [];
  const facts = codes.map((item) => item.replace(/\s+/g, ''));
  for (const match of normalized.matchAll(
    /(?<!\d)(-?\d+(?:\.\d+)?)\s*(mpa|kpa|bar|psi|mmh2o|mm|kg|мпа|кпа|бар|мм|кг|°[cсf]|℃|℉)(?![a-zа-я])/g,
  )) {
    facts.push(match[1] + (units[match[2]] ?? match[2]));
  }
  return facts.sort().join('|');
}

const comparisons = [
  ['占位符不一致', variables],
  ['链接不一致', links],
  ['型号或单位不一致', specifications],
] as const;

async function checkTranslations(
  cwd: string,
  base: string | undefined,
  files: string[],
): Promise<Check[]> {
  let checked = 0,
    deleted = 0,
    unchangedEnglish = 0,
    count = 0;
  let inconclusive = false;
  const samples: string[] = [];
  const noteFailure = (message: string) => {
    count++;
    if (samples.length < 5) samples.push(message);
  };
  for (const file of files) {
    const label = file.slice(-120);
    try {
      const candidate = await textFile(cwd, file);
      const hadBase =
        base &&
        (await git(cwd, 'ls-tree', '-z', '--name-only', base, '--', file))
          .length > 0;
      if (candidate === undefined) {
        if (hadBase) noteFailure(label + '：翻译文件已删除');
        else {
          inconclusive = true;
          noteFailure(label + '：缺少待检文件');
        }
        continue;
      }
      let current: Map<string, Entry>;
      try {
        current = entries(candidate);
      } catch {
        noteFailure(label + '：候选 JSON 词典格式无效');
        continue;
      }
      const previous = hadBase
        ? entries(await git(cwd, 'cat-file', 'blob', base + ':' + file))
        : new Map<string, Entry>();
      const english = /(?:^|\/)en(?:[-_][a-z]{2})?(?:\/|\.json$)/i.test(file);
      let number = 0;
      for (const [path, { key, value }] of current) {
        number++;
        const before = previous.get(path)?.value;
        if (before === value) continue;
        checked++;
        // DQSV uses complete English phrases as keys. For opaque IDs, compare against
        // the last translation instead; never assume the ID is human-readable English.
        const literal =
          !english &&
          /[\s{}%]|https?:\/\/|(?:^|\b)(?:PN|DN)\d|^WCB$/i.test(key);
        const source = literal ? key : before || '';
        const added: string[] = [];
        if (!value.trim()) added.push('译文为空');
        else if (source) {
          for (const [name, extract] of comparisons) {
            const actual = extract(value);
            if (
              actual !== extract(source) &&
              (before === undefined || actual !== extract(before))
            )
              added.push(name);
          }
        }
        if (added.length)
          noteFailure(label + ' 第 ' + number + ' 项：' + added.join('、'));
        if (literal && key === value && /[a-z]{2,}\s+[a-z]{2,}/i.test(key))
          unchangedEnglish++;
      }
      // A removed source string or an unchanged brand name is not necessarily a defect.
      for (const path of previous.keys()) if (!current.has(path)) deleted++;
    } catch {
      inconclusive = true;
      noteFailure(
        label + '：无法读取完整的候选或基线词典，请检查 JSON、路径及 4 MB 上限',
      );
    }
  }
  const checks: Check[] = [
    {
      name: localeCheck,
      status: count ? 'failed' : checked ? 'passed' : 'skipped',
      ...(inconclusive ? { inconclusive } : {}),
      evidence:
        '本次新增或修改 ' +
        checked +
        ' 项，新发现 ' +
        count +
        ' 处异常。' +
        samples.join('；'),
    },
  ];
  if (deleted || unchangedEnglish)
    checks.push({
      name: '翻译人工复核',
      status: 'skipped',
      evidence:
        '删除键 ' +
        deleted +
        ' 项，疑似保留英文 ' +
        unchangedEnglish +
        ' 项。请核对源文删除、品牌名及漏译。',
    });
  return checks;
}

/** Run bounded checks against the exact submitted files, including edits already committed in an Office worktree. */
export async function runQualityChecks(
  workingDir: string,
  files: string[],
): Promise<Check[]> {
  const paths = [...new Set(files.map((file) => file.replaceAll('\\', '/')))];
  if (!paths.length)
    return [
      { name: gitCheck, status: 'skipped', evidence: '没有待检查的变更。' },
    ];
  let base: string | undefined;
  try {
    for (const file of paths) {
      if (
        isAbsolute(file) ||
        /[\0\r\n]|^[a-z]:/i.test(file) ||
        file.split('/').some((part) => !part || part === '..' || part === '.')
      ) {
        throw new Error('invalid path');
      }
      await assertPathInsideRoot(workingDir, file);
    }
    if (existsSync(join(workingDir, '.git'))) base = await baseline(workingDir);
  } catch {
    return [
      {
        name: gitCheck,
        status: 'failed',
        inconclusive: true,
        evidence: '待检路径或版本基线无效，无法核验变更。',
      },
    ];
  }
  const checks: Check[] = [
    base
      ? await checkPatch(workingDir, base, paths)
      : {
          name: gitCheck,
          status: 'skipped',
          evidence: '没有 Git 基线，无法检查补丁；翻译检查覆盖所选词典全文。',
        },
  ];
  const translations = paths.filter((file) => dictionary.test(file));
  if (translations.length)
    checks.push(...(await checkTranslations(workingDir, base, translations)));
  return checks;
}
