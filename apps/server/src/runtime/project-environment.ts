/** Run fixed setup and verification steps in an explicitly trusted isolated checkout. */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { QualityCheck } from '@agent-office/shared';
import { assertPathInsideRoot, readBoundedTextFile } from '../common/fs-safety';

const locks = {
  pnpm: 'pnpm-lock.yaml',
  npm: 'package-lock.json',
  yarn: 'yarn.lock',
};
type Manager = keyof typeof locks;
type Program = { command: string; prefix: string[] };
const scripts = ['lint', 'typecheck', 'test', 'build'];
const windows = process.platform === 'win32';

function blocked(name: string, evidence: string): QualityCheck {
  return { name, status: 'failed', inconclusive: true, evidence };
}

// Resolve trusted PATH entries before changing cwd. Never execute a project-local
// .cmd via cmd.exe: npm, Corepack and pnpm all provide Node entry points.
async function program(manager: Manager): Promise<Program | undefined> {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const binary = join(dir, manager + (windows ? '.exe' : ''));
    if (existsSync(binary)) return { command: binary, prefix: [] };
    if (!windows) continue;
    const shim = join(dir, manager + '.cmd');
    if (!existsSync(shim)) continue;
    const text = await readFile(shim, 'utf8');
    for (const match of text.matchAll(/%(?:~dp0|dp0%)([^"%\r\n]*?\.c?js)"/gi)) {
      const entry = resolve(dir, match[1].replace(/^[\\/]+/, ''));
      if (
        new RegExp(`[\\\\/]${manager}(?:-cli)?\\.c?js$`, 'i').test(entry) &&
        existsSync(entry)
      ) {
        return { command: process.execPath, prefix: [entry] };
      }
    }
  }
}

function terminate(child: ChildProcess) {
  if (!child.pid) return;
  if (!windows) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
    return;
  }
  const killer = spawn(
    join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
    ['/PID', String(child.pid), '/T', '/F'],
    { windowsHide: true, stdio: 'ignore' },
  );
  killer.on('error', () => child.kill('SIGKILL'));
  killer.on('exit', (code) => {
    if (code) child.kill('SIGKILL');
  });
}

// Do not copy raw output from package scripts into logs or model prompts.
function diagnostics(text: string) {
  const codes = text.match(
    /\b(?:TS\d{3,6}|ERR_PNPM_[A-Z_]{1,60}|EACCES|ENOENT|ETIMEDOUT|ENOSPC|ECONNRESET|EAI_AGAIN|EINTEGRITY|ERESOLVE|EUSAGE|ENOTFOUND|E401|E403)\b/g,
  );
  const counts = text.match(/\b\d+ (?:failed|passed|skipped|total)\b/g);
  return [...new Set([...(codes ?? []), ...(counts ?? [])])]
    .slice(0, 8)
    .join(', ');
}

const SOURCE_LOCATION =
  /((?:[A-Za-z]:)?[\w@.\\/-]+?\.(?:[cm]?[jt]sx?|vue|svelte|json|css|scss|py|go|rs))(?:\((\d+),\d+\)|:(\d+)(?::\d+)?)(?:\s*[:-]\s*error\s+(TS\d{3,6}))?/g;
const FAILED_TEST_FILE =
  /^\s*(?:FAIL|✖|×)\s+((?:[A-Za-z]:)?[\w@.\\/-]+\.[cm]?[jt]sx?)\b/gm;

/**
 * File positions from failing script output, so a repair knows where to look. Only paths inside
 * the checkout, line numbers and TypeScript codes are kept; message text is never copied.
 */
export function failureLocations(text: string, cwd: string): string[] {
  const root = cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  const relative = (raw: string) => {
    let path = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    if (path.toLowerCase().startsWith(root.toLowerCase()))
      path = path.slice(root.length);
    if (/^(?:[A-Za-z]:|\/)/.test(path) || path.split('/').includes('..'))
      return undefined;
    if (path.split('/').includes('node_modules')) return undefined;
    return path;
  };
  const found = new Set<string>();
  for (const m of text.matchAll(FAILED_TEST_FILE)) {
    const path = relative(m[1]);
    if (path) found.add('FAIL ' + path);
  }
  for (const m of text.matchAll(SOURCE_LOCATION)) {
    const path = relative(m[1]);
    if (!path) continue;
    found.add(path + ':' + (m[2] ?? m[3]) + (m[4] ? ' ' + m[4] : ''));
    if (found.size >= 12) break;
  }
  return [...found].slice(0, 12);
}

function execute(
  cwd: string,
  bin: Program,
  name: string,
  args: string[],
  setup: boolean,
  signal?: AbortSignal,
): Promise<QualityCheck> {
  if (signal?.aborted) return Promise.resolve(blocked(name, '已取消'));
  const start = Date.now();
  const env = {
    ...process.env,
    CI: 'true',
    NO_COLOR: '1',
  } as NodeJS.ProcessEnv;
  for (const key of Object.keys(env)) {
    if (
      /^(?:AGENT_OFFICE_|CODEX_|ANTHROPIC_|OPENAI_|GIT_DIR$|GIT_WORK_TREE$|GIT_INDEX_FILE$|npm_config_filter$|npm_config_production$)|(?:TOKEN|SECRET|PASSWORD|API_KEY)$/i.test(
        key,
      )
    )
      delete env[key];
  }
  delete env.NODE_ENV;
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return new Promise((resolveResult) => {
    const child = spawn(bin.command, [...bin.prefix, ...args], {
      cwd,
      env,
      windowsHide: true,
      detached: !windows,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '',
      interruption = '';
    const capture = (data: Buffer) => {
      tail = (tail + data.toString()).slice(-16_384);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const stop = (reason: string) => {
      if (!interruption) {
        interruption = reason;
        terminate(child);
      }
    };
    const abort = () => stop('已取消');
    const timer = setTimeout(() => stop('执行超时'), setup ? 300_000 : 900_000);
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => {
      interruption ||= '无法启动命令';
    });
    child.once('close', (code, sig) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const summary = diagnostics(tail);
      const duration = ((Date.now() - start) / 1000).toFixed(1) + 's';
      if (interruption || sig || code === null)
        return resolveResult(
          blocked(name, (interruption || '进程异常终止') + ' · ' + duration),
        );
      const locations = code !== 0 && !setup ? failureLocations(tail, cwd) : [];
      const evidence = [
        duration,
        'exit ' + code,
        summary,
        locations.length ? '位置: ' + locations.join('; ') : '',
      ]
        .filter(Boolean)
        .join(' · ');
      if (
        code !== 0 &&
        (setup ||
          /No tests found|command not found|ENOENT|EACCES|ENOSPC|ERR_PNPM_OUTDATED_LOCKFILE/i.test(
            tail,
          ))
      ) {
        return resolveResult(
          blocked(
            name,
            evidence + (/No tests found/i.test(tail) ? ' · 未发现测试' : ''),
          ),
        );
      }
      resolveResult({
        name,
        status: code === 0 ? 'passed' : 'failed',
        evidence,
      });
    });
  });
}

export async function runProjectEnvironment(
  cwd: string,
  phase: 'setup' | 'verify',
  signal?: AbortSignal,
  progress?: (message: string) => void,
): Promise<QualityCheck[]> {
  const checks: QualityCheck[] = [];
  const stage = phase === 'setup' ? '环境初始化' : '项目验证';
  if (signal?.aborted) return [blocked(stage, '已取消')];
  try {
    const manifest = async (file: string) => {
      const path = await assertPathInsideRoot(cwd, file);
      const { content, truncated } = await readBoundedTextFile(
        path,
        1024 * 1024,
      );
      if (truncated) throw new Error('manifest size limit');
      return JSON.parse(content.replace(/^\uFEFF/, ''));
    };
    const pkg = await manifest('package.json');
    const managers = (Object.keys(locks) as Manager[]).filter((key) =>
      existsSync(join(cwd, locks[key])),
    );
    if (managers.length !== 1)
      return [
        blocked(
          stage,
          '需要唯一的 pnpm-lock.yaml、package-lock.json 或 yarn.lock。',
        ),
      ];
    const manager = managers[0];
    await assertPathInsideRoot(cwd, locks[manager]);
    if (pkg.packageManager && !pkg.packageManager.startsWith(manager + '@')) {
      return [blocked(stage, 'packageManager 与锁文件不一致。')];
    }
    const bin = await program(manager);
    if (!bin)
      return [
        blocked(stage, '找不到可执行的 ' + manager + '，请检查服务的 PATH。'),
      ];
    const run = async (args: string[]) => {
      const name = [manager, ...args].join(' ');
      progress?.(stage + ' · ' + name);
      const check = await execute(
        cwd,
        bin,
        name,
        args,
        phase === 'setup',
        signal,
      );
      checks.push(check);
      progress?.(
        name +
          ' · ' +
          (check.status === 'passed' ? '通过' : '失败') +
          ' · ' +
          check.evidence,
      );
      return check.status === 'passed';
    };
    if (phase === 'setup') {
      const modernYarn =
        /^yarn@(?!1\.)/.test(pkg.packageManager) ||
        existsSync(join(cwd, '.yarnrc.yml'));
      const install =
        manager === 'pnpm'
          ? ['install', '--frozen-lockfile', '--prefer-offline']
          : manager === 'npm'
            ? ['ci', '--prefer-offline', '--include=dev', '--no-audit']
            : ['install', modernYarn ? '--immutable' : '--frozen-lockfile'];
      if (
        (await run(install)) &&
        manager === 'pnpm' &&
        existsSync(join(cwd, 'packages/shared/package.json'))
      ) {
        const shared = await manifest('packages/shared/package.json');
        if (shared.name === '@knowframe/shared' && shared.scripts?.build) {
          await run([
            '--filter',
            '@knowframe/shared',
            '--fail-if-no-match',
            'run',
            'build',
          ]);
        }
      }
    } else {
      // Older KnowFrame checkouts embed the absolute Windows drive and hidden
      // worktree path in Jest's glob, yielding zero matches. Keep all three suites.
      const config = 'apps/server/jest.config.ts';
      const splitTests =
        windows &&
        manager === 'pnpm' &&
        pkg.name === 'knowframe' &&
        pkg.scripts?.test === 'pnpm -r test' &&
        existsSync(join(cwd, config)) &&
        (await manifest('apps/server/package.json')).scripts?.test === 'jest' &&
        (
          await readBoundedTextFile(
            await assertPathInsideRoot(cwd, config),
            65_536,
          )
        ).content.includes('<rootDir>/src/**/__test__/**/*.spec.ts');
      for (const script of scripts) {
        if (signal?.aborted) {
          checks.push(blocked(stage, '已取消'));
          break;
        }
        if (!pkg.scripts?.[script]?.trim()) {
          checks.push({
            name: manager + ' run ' + script,
            status: 'skipped',
            evidence: '项目未定义此脚本',
          });
        } else if (script === 'test' && splitTests) {
          for (const target of ['shared', 'server', 'web']) {
            const args =
              target === 'server'
                ? [
                    'exec',
                    'jest',
                    '--testMatch',
                    '**/src/**/__test__/**/*.spec.ts',
                    '--maxWorkers=3',
                  ]
                : ['run', 'test'];
            await run([
              '--filter',
              '@knowframe/' + target,
              '--fail-if-no-match',
              ...args,
            ]);
            if (signal?.aborted) return checks;
          }
        } else {
          await run(['run', script]);
          if (signal?.aborted) break;
        }
      }
      if (checks.every((check) => check.status === 'skipped'))
        checks.push(blocked(stage, '未定义任何验证脚本。'));
    }
  } catch {
    checks.push(
      blocked(
        stage,
        '无法读取项目清单或执行包管理器，请检查工作树路径、权限及 package.json。',
      ),
    );
  }
  return checks;
}
