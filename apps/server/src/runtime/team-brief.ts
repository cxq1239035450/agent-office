import type {
  ParsedDeliveryReport,
  TaskHandoffMetadata,
  TaskRecord,
  WorktreeDiffFile,
} from '@agent-office/shared';

const STATUS_LABELS: Record<TaskRecord['status'], string> = {
  queued: '排队中',
  running: '执行中',
  waiting_approval: '待确认',
  completed: '已完成',
  failed: '失败',
  stalled: '已卡住',
  interrupted: '已中断',
  cancelled: '已取消',
};

const REVIEW_LABELS: Record<string, string> = {
  pending: '待复查',
  reviewing: '复查中',
  passed: '复查通过',
  changes_requested: '需修改',
  blocked: '复查受阻',
  stale: '复查已失效',
  reworking: '返工中',
  superseded: '已被返工版本替代',
};

const GOAL_MAX = 1_500;
const SIBLING_MAX = 8;
const UPSTREAM_REPORT_MAX = 2_500;
const DIFF_STAT_MAX = 600;
const BRIEF_MAX = 12_000;
const EXPECTED_FILES_MAX = 40;
const EXPECTED_FILE_LEN_MAX = 260;
const VERIFY_CMD_MAX = 1_000;
const HANDOFF_NOTES_MAX = 4_000;
/** Longest report stored on a task and handed to the lead. */
export const REPORT_MAX = 3_000;
/** Shorter final messages are already fully covered by the inline summary. */
const SUMMARY_COVERS = 600;

/** Final section every delegated or rework run is asked to end with. */
export const DELIVERY_REPORT_FORMAT = [
  '[交付要求]',
  '完成后在最终回复末尾单独输出下面这一段。主管和依赖你的同事只会看到这一段，请写清楚：',
  '[交付报告]',
  '结论：完成 / 部分完成 / 受阻，一句话说明',
  '改动：涉及的文件和要点；没有改动写“无”',
  '验证：实际运行的命令或检查及结果；没有验证的写明原因',
  '遗留问题：待决定事项、风险或需要其他岗位配合的内容；没有写“无”',
].join('\n');

const REPORT_MARKER =
  /(?:^|\n)[ \t]*(?:#{1,4}[ \t]*)?(?:\*\*)?[[【]?交付报告[\]】]?(?:\*\*)?[ \t]*[:：]?[ \t]*(?=\n|$)/g;

const REFLECTION_TAG_RE =
  /<!--\s*(?:MEMORY_NOTE|SHARED_MEMORY|PLAYBOOK_RULE):[\s\S]*?-->/gi;

const ANSI_ESCAPE_RE = new RegExp(
  `${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`,
  'g',
);

const NONE_VALUE_RE =
  /^(?:无|暂无|没有|none|n\/a|nil|-|—|无遗留|无风险|无遗留问题|暂无遗留问题)[。.!！]*$/i;

const REPORT_FIELD_MATCHERS: Array<{
  key: keyof Omit<ParsedDeliveryReport, 'raw'>;
  pattern: RegExp;
}> = [
  {
    key: 'conclusion',
    pattern:
      /^(?:[-*•]\s*)?(?:\*\*|__|\*)?(?:结论|总结|交付结论|结果|conclusion|summary)(?:\*\*|__|\*)?\s*[:：](?:(?:\*\*|__|\*)(?=\s|$))?\s*(.*)$/i,
  },
  {
    key: 'changes',
    pattern:
      /^(?:[-*•]\s*)?(?:\*\*|__|\*)?(?:改动|变更|修改内容|主要改动|changes?)(?:\*\*|__|\*)?\s*[:：](?:(?:\*\*|__|\*)(?=\s|$))?\s*(.*)$/i,
  },
  {
    key: 'verification',
    pattern:
      /^(?:[-*•]\s*)?(?:\*\*|__|\*)?(?:验证|测试|检查|验证结果|verification|tests?)(?:\*\*|__|\*)?\s*[:：](?:(?:\*\*|__|\*)(?=\s|$))?\s*(.*)$/i,
  },
  {
    key: 'risks',
    pattern:
      /^(?:[-*•]\s*)?(?:\*\*|__|\*)?(?:遗留问题|风险|待决定事项?|阻塞|未决问题|risks?|blockers?|open\s*questions?)(?:\*\*|__|\*)?\s*[:：](?:(?:\*\*|__|\*)(?=\s|$))?\s*(.*)$/i,
  },
];

const BLOCKED_CONCLUSION_RE =
  /^(?:受阻|阻塞|无法完成|未完成|执行受阻|任务受阻|blocked\b|cannot\s+complete\b|unable\s+to\s+complete\b|failed\b)/i;

/** Strips unmatched or wrapping Markdown emphasis markers (`**`, `__`, `*`) from a parsed field value. */
export function cleanMarkdownFieldValue(raw: string | undefined): string {
  let text = stripHandoffNoise(raw);
  if (!text) return '';
  // Unwrap leading paired emphasis (e.g. `**完成**`, `**受阻** — 原因`, `**无**（已通过）`).
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(
        /^\*\*([^*\n]+?)\*\*(?=$|[\s。.!！,，;；:：()（）[\]【】—-])/,
        '$1',
      )
      .replace(/^__([^_\n]+?)__(?=$|[\s。.!！,，;；:：()（）[\]【】—-])/, '$1')
      .replace(
        /^\*([^*\s\n](?:[^*\n]*?[^*\s\n])?)\*(?=$|[\s。.!！,，;；:：()（）[\]【】—-])/,
        '$1',
      )
      .trim();
    if (next === text) break;
    text = next;
  }
  // Strip any remaining unmatched emphasis left behind by a bold wrapper around `label: value`
  // (e.g. `**结论：完成**。已实现...` -> `完成**。已实现...`).
  const stripUnmatched = (marker: string) => {
    const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const count = (text.match(new RegExp(escaped, 'g')) ?? []).length;
    if (count % 2 !== 1) return;
    if (text.startsWith(marker)) {
      text = text.slice(marker.length).trim();
    } else if (text.endsWith(marker)) {
      text = text.slice(0, -marker.length).trim();
    } else {
      text = text
        .replace(
          new RegExp(
            `(?<=\\S)${escaped}(?=$|[\\s。.!！,，;；:：()（）\\[\\]【】—-])`,
          ),
          '',
        )
        .trim();
    }
  };
  stripUnmatched('**');
  stripUnmatched('__');
  stripUnmatched('*');
  return text;
}

function clip(text: string | undefined, max: number): string {
  if (max <= 0) return '';
  const clean = (text ?? '').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function oneLine(text: string | undefined, max: number): string {
  return clip((text ?? '').replace(/\s+/g, ' '), max);
}

/** Coordinator diagnostics share the spill file with stdout, but are not agent replies. */
export function isRuntimeLogLine(line: string): boolean {
  return /^\[(?:Barrier|开发环境|项目验证)\]\s/.test(line);
}

/** Strips hidden memory-reflection comments, ANSI escapes, and excessive blank lines. */
export function stripHandoffNoise(text: string | undefined): string {
  if (!text) return '';
  return text
    .replace(REFLECTION_TAG_RE, '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n')
    .trim();
}

/** Normalizes optional structured handoff metadata supplied at dispatch or MCP delegation time. */
export function normalizeHandoffMetadata(input?: {
  expectedFiles?: readonly string[];
  verifyCommand?: string;
  handoffNotes?: string;
}): TaskHandoffMetadata | undefined {
  if (!input) return undefined;
  const expectedFiles: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(input.expectedFiles)) {
    for (const raw of input.expectedFiles) {
      if (typeof raw !== 'string') continue;
      const cleaned = raw
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\.\/+/, '')
        .slice(0, EXPECTED_FILE_LEN_MAX);
      if (!cleaned) continue;
      const dedupeKey = cleaned.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      expectedFiles.push(cleaned);
      if (expectedFiles.length >= EXPECTED_FILES_MAX) break;
    }
  }
  const verifyCommand =
    typeof input.verifyCommand === 'string'
      ? input.verifyCommand.trim().slice(0, VERIFY_CMD_MAX) || undefined
      : undefined;
  const handoffNotes =
    typeof input.handoffNotes === 'string'
      ? stripHandoffNoise(input.handoffNotes).slice(0, HANDOFF_NOTES_MAX) ||
        undefined
      : undefined;
  if (!expectedFiles.length && !verifyCommand && !handoffNotes) {
    return undefined;
  }
  return {
    ...(expectedFiles.length ? { expectedFiles } : {}),
    ...(verifyCommand ? { verifyCommand } : {}),
    ...(handoffNotes ? { handoffNotes } : {}),
  };
}

/** Formats a verified worktree change list into a concise single-line summary. */
export function formatChangedFilesBrief(
  files?: readonly WorktreeDiffFile[],
  maxFiles = 12,
): string | undefined {
  if (!files?.length) return undefined;
  const shown = files
    .slice(0, maxFiles)
    .map((f) => `${f.status} ${f.path}`)
    .join(', ');
  return files.length > maxFiles
    ? `变更文件 (${files.length}): ${shown} 等 +${files.length - maxFiles} 项`
    : `变更文件 (${files.length}): ${shown}`;
}

/** True when a delivery report's `risks` field contains a real unresolved risk or decision. */
export function hasActionableRisk(risks?: string): boolean {
  const clean = cleanMarkdownFieldValue(risks);
  return Boolean(clean) && !NONE_VALUE_RE.test(clean);
}

/** True when a parsed delivery conclusion explicitly reports being blocked / unable to complete. */
export function isBlockedDeliveryConclusion(conclusion?: string): boolean {
  const clean = cleanMarkdownFieldValue(conclusion);
  return Boolean(clean) && BLOCKED_CONCLUSION_RE.test(clean);
}

/**
 * Detects an upstream task that exited cleanly (`completed`) with zero file changes while
 * explicitly reporting `结论：受阻 / blocked`, so dependent downstream tasks fail fast instead
 * of running against an unimplemented upstream.
 */
export function isBlockedUpstreamDelivery(
  task: Pick<TaskRecord, 'status' | 'changedFiles' | 'report' | 'summary'>,
): { blocked: boolean; reason?: string } {
  if (task.status !== 'completed') return { blocked: false };
  if (task.changedFiles && task.changedFiles.length > 0) {
    return { blocked: false };
  }
  const parsed = parseDeliveryReport(task.report ?? task.summary);
  if (!parsed?.conclusion || !isBlockedDeliveryConclusion(parsed.conclusion)) {
    return { blocked: false };
  }
  return {
    blocked: true,
    reason: oneLine(parsed.conclusion, 160),
  };
}

/**
 * Picks the agent's final answer from CLI output. Codex `agent_message`, Antigravity `result`,
 * and Factory `completion` frames win over generic frames; error, reasoning, and tool-call
 * frames never count, so a late reconnect notice or tool payload cannot replace it.
 */
export function extractFinalMessage(rawOutput: string): string {
  let preferred: string | undefined;
  let fallback: string | undefined;
  const plainLines: string[] = [];
  for (const line of rawOutput.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || isRuntimeLogLine(trimmed)) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      let obj: Record<string, unknown> | undefined;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        obj = undefined;
      }
      if (obj) {
        // Antigravity (`agy --output-format stream-json`) emits final answer inside `{ event: "result", result: { response } }`.
        if (
          obj.event === 'result' &&
          obj.result &&
          typeof obj.result === 'object'
        ) {
          const agyRes = obj.result as Record<string, unknown>;
          if (typeof agyRes.response === 'string' && agyRes.response.trim()) {
            preferred = agyRes.response.trim();
            continue;
          }
        }
        if (obj.event === 'step_update' || obj.event === 'init') {
          continue;
        }
        const item =
          obj.item && typeof obj.item === 'object'
            ? (obj.item as Record<string, unknown>)
            : undefined;
        const type = String(obj.type ?? '');
        if (
          item?.type === 'agent_message' &&
          typeof item.text === 'string' &&
          item.text.trim()
        ) {
          preferred = item.text.trim();
          continue;
        }
        if (
          type === 'completion' &&
          typeof obj.finalText === 'string' &&
          obj.finalText.trim()
        ) {
          preferred = obj.finalText.trim();
          continue;
        }
        if (
          (type === 'factory.result' || type === 'agy.result') &&
          typeof obj.text === 'string' &&
          obj.text.trim()
        ) {
          preferred = obj.text.trim();
          continue;
        }
        if (
          type === 'result' &&
          obj.subtype === 'success' &&
          typeof obj.result === 'string' &&
          obj.result.trim()
        ) {
          preferred = obj.result.trim();
          continue;
        }
        if (
          type === 'error' ||
          type === 'turn.failed' ||
          type === 'thread.started' ||
          type === 'turn.started' ||
          type === 'turn.completed' ||
          type === 'tool_call' ||
          type === 'tool_result' ||
          item?.type === 'reasoning' ||
          item?.type === 'command_execution' ||
          item?.type === 'mcp_tool_call' ||
          item?.type === 'file_change'
        ) {
          continue;
        }
        const candidate =
          (typeof obj.finalText === 'string' && obj.finalText) ||
          (typeof obj.text === 'string' && obj.text) ||
          (typeof obj.content === 'string' && obj.content) ||
          (typeof obj.message === 'string' && obj.message) ||
          (typeof obj.result === 'string' && obj.result) ||
          (typeof item?.text === 'string' && item.text);
        if (candidate && candidate.trim()) fallback = candidate.trim();
        continue;
      }
    }
    // Skip truncated NDJSON / tool-call JSON fragments that lost their outer braces on line split.
    if (
      /^[:,"{}[\]]*\s*"(?:Path|CommandLine|step_update|tool_info|conversation_id|event)"\s*:/.test(
        trimmed,
      )
    ) {
      continue;
    }
    plainLines.push(trimmed);
  }
  return stripHandoffNoise(
    preferred ?? fallback ?? plainLines.slice(-15).join('\n'),
  );
}

/** Returns the last `[交付报告]` section of a message, or undefined when the agent omitted it. */
export function extractDeliveryReport(message: string): string | undefined {
  const cleaned = stripHandoffNoise(message);
  let start = -1;
  for (const match of cleaned.matchAll(REPORT_MARKER)) start = match.index;
  if (start < 0) return undefined;
  const block = cleaned.slice(start).trim();
  return block.replace(REPORT_MARKER, '').trim() ? block : undefined;
}

/** Parses structured fields (`结论`, `改动`, `验证`, `遗留问题`) from a delivery report block. */
export function parseDeliveryReport(
  message?: string,
): ParsedDeliveryReport | undefined {
  if (!message?.trim()) return undefined;
  const block = extractDeliveryReport(message);
  if (!block) return undefined;
  // Strip trailing worktree-change trailer (`[变更文件 (N): ...]`) appended by buildStoredReport.
  const withoutTrailer = block
    .replace(/\n\[变更文件 \([\s\S]*\]\s*$/, '')
    .trim();
  const body = withoutTrailer.replace(REPORT_MARKER, '').trim();
  if (!body) return undefined;

  const parsed: ParsedDeliveryReport = { raw: withoutTrailer };
  let activeKey: keyof Omit<ParsedDeliveryReport, 'raw'> | undefined;

  for (const rawLine of body.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let matched = false;
    for (const { key, pattern } of REPORT_FIELD_MATCHERS) {
      const m = line.match(pattern);
      if (m) {
        activeKey = key;
        const val = cleanMarkdownFieldValue(m[1] ?? '');
        parsed[key] = parsed[key]
          ? `${parsed[key]}\n${val}`.trim()
          : val || undefined;
        matched = true;
        break;
      }
    }
    if (!matched && activeKey) {
      const cont = cleanMarkdownFieldValue(line);
      if (cont) {
        parsed[activeKey] = parsed[activeKey]
          ? `${parsed[activeKey]}\n${cont}`
          : cont;
      }
    }
  }
  return parsed;
}

/**
 * Report stored on the task: the delivery-report section, or the whole final message when it is
 * longer than the inline summary can show. Undefined when the summary already says everything.
 */
export function buildStoredReport(
  finalMessage: string,
  changes?: string,
): string | undefined {
  const message = stripHandoffNoise(finalMessage);
  const block =
    extractDeliveryReport(message) ??
    (message.length > SUMMARY_COVERS ? message : undefined);
  if (!block) return undefined;
  const body =
    block.length <= REPORT_MAX
      ? block
      : `${block.slice(0, REPORT_MAX - 20)}\n…(完整内容见任务日志)`;
  return changes ? `${body}\n[${changes}]` : body;
}

function normalizePathPattern(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function globPrefix(pattern: string): string {
  const starIdx = pattern.search(/[*?[]/);
  if (starIdx === -1) return pattern;
  return pattern.slice(0, starIdx).replace(/\/+$/, '');
}

function pathsMayOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizePathPattern(aRaw);
  const b = normalizePathPattern(bRaw);
  if (!a || !b) return false;
  if (a === b) return true;
  const aPref = globPrefix(a);
  const bPref = globPrefix(b);
  if (!aPref || !bPref) return true;
  if (a.includes('*') || a.includes('?') || a.endsWith('/')) {
    if (
      b === aPref ||
      b.startsWith(`${aPref}/`) ||
      bPref.startsWith(`${aPref}/`)
    )
      return true;
  }
  if (b.includes('*') || b.includes('?') || b.endsWith('/')) {
    if (
      a === bPref ||
      a.startsWith(`${bPref}/`) ||
      aPref.startsWith(`${bPref}/`)
    )
      return true;
  }
  // Treat a directory entry without glob (e.g. `apps/server/src`) as overlapping files inside it.
  if (b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) return true;
  return false;
}

function siblingOwnedFiles(task: TaskRecord): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const path of [
    ...(task.changedFiles?.map((f) => f.path) ?? []),
    ...(task.handoff?.expectedFiles ?? []),
  ]) {
    const clean = path.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/** Detects file-ownership overlaps between the current worker's expected files and sibling workers. */
export function findFileOwnershipOverlaps(
  expectedFiles: readonly string[] | undefined,
  siblings: readonly TaskRecord[],
): Array<{ siblingName: string; path: string; siblingPath: string }> {
  if (!expectedFiles?.length || !siblings.length) return [];
  const overlaps: Array<{
    siblingName: string;
    path: string;
    siblingPath: string;
  }> = [];
  for (const sibling of siblings) {
    const owned = siblingOwnedFiles(sibling);
    for (const mine of expectedFiles) {
      for (const theirs of owned) {
        if (pathsMayOverlap(mine, theirs)) {
          overlaps.push({
            siblingName: sibling.agentName,
            path: mine,
            siblingPath: theirs,
          });
          break;
        }
      }
      if (overlaps.length >= 8) return overlaps;
    }
  }
  return overlaps;
}

function describeReviewVerification(task: TaskRecord): string[] {
  const review = task.review;
  if (!review) return [];
  const lines: string[] = [];
  if (review.checks?.length) {
    const passed = review.checks.filter((c) => c.status === 'passed').length;
    const failed = review.checks.filter((c) => c.status === 'failed');
    const summary = failed.length
      ? `${passed}/${review.checks.length} 通过，失败：${failed
          .slice(0, 3)
          .map((c) => `${c.name}(${oneLine(c.evidence, 80)})`)
          .join('；')}`
      : `${passed}/${review.checks.length} 通过（${review.checks
          .slice(0, 4)
          .map((c) => c.name)
          .join('、')}）`;
    lines.push(`- 自动验证：${summary}`);
  }
  if (review.evidence?.length) {
    lines.push(
      `- 复查依据：${review.evidence
        .slice(0, 3)
        .map((e) => oneLine(e, 140))
        .join('；')}`,
    );
  }
  if (review.issues?.length) {
    lines.push(
      `- 未解决复查问题：${review.issues
        .slice(0, 4)
        .map((i) => oneLine(i, 160))
        .join('；')}`,
    );
  }
  return lines;
}

function describeUpstream(
  task: TaskRecord,
  diffStat?: string,
  integratedIntoCurrentWorktree = false,
): string {
  const review = task.review
    ? ` · ${REVIEW_LABELS[task.review.status] ?? task.review.status}`
    : '';
  const lines = [
    `### ${task.agentName}（任务 ${task.id}）· ${STATUS_LABELS[task.status]}${review}`,
  ];
  if (task.worktreeBranch) {
    lines.push(
      `- 分支：${task.worktreeBranch}${task.mergedAt ? '（已合并至主目录）' : ''}`,
    );
  }
  const filesSummary = formatChangedFilesBrief(task.changedFiles, 15);
  if (filesSummary) {
    lines.push(`- ${filesSummary}`);
  }
  if (diffStat?.trim()) {
    lines.push(
      `- 变更统计：\n${clip(stripHandoffNoise(diffStat), DIFF_STAT_MAX)}`,
    );
  }
  lines.push(...describeReviewVerification(task));

  const cleanedBody = stripHandoffNoise(task.report ?? task.summary);
  lines.push(clip(cleanedBody || '(没有输出)', UPSTREAM_REPORT_MAX));

  const parsed = parseDeliveryReport(cleanedBody);
  if (parsed && hasActionableRisk(parsed.risks)) {
    lines.push(`- ⚠ 上游遗留风险/待决策：${oneLine(parsed.risks, 300)}`);
  }
  if (integratedIntoCurrentWorktree) {
    lines.push(
      '✅ 该上游已通过复查的改动已自动合成到你当前隔离工作树的基线中，可直接原地读取、联调并执行验证命令（你的 diff、复查与合并仅包含你自己的新增修改）。',
    );
  } else if (task.worktreePath && !task.mergedAt) {
    lines.push(
      `上游改动在工作树 ${task.worktreePath}，尚未合并到你的工作目录。需要时只读参考，不要修改那里的文件。`,
    );
  } else if (task.mergedAt) {
    lines.push('上游改动已合并到主目录，可直接基于当前代码继续。');
  }
  if (task.logPath) {
    lines.push(
      `- 如需查阅上游完整输出，可调用 recall_task_log(taskId="${task.id}")。`,
    );
  }
  return lines.join('\n');
}

/** Keep complete paths only. A truncated path must never become an apparent grant to edit it. */
function ownedPaths(paths: string[], limit: number): string {
  const shown: string[] = [];
  let length = 0;
  for (const path of paths) {
    if (length + path.length + 2 > limit) break;
    shown.push(path);
    length += path.length + 2;
  }
  const omitted = paths.length - shown.length;
  return (
    shown.join(', ') +
    (omitted ? `（另有 ${omitted} 项未列出，超出所列边界前请先确认）` : '')
  );
}

/** Share the context window among dependencies, giving unused space from short replies to longer ones. */
function budgetUpstream(input: TeamBriefInput, budget: number): string {
  const integrated = new Set(input.currentTask?.integratedFrom ?? []);
  const entries = input.upstream.map((task, index) => ({
    task,
    index,
    isIntegrated: integrated.has(task.id),
    body: describeUpstream(
      task,
      input.upstreamDiffStats?.[task.id],
      integrated.has(task.id),
    ),
  }));
  const result: string[] = [];
  let remaining = budget - Math.max(0, entries.length - 1) * 2;
  entries.sort((a, b) => a.body.length - b.body.length);
  for (const [i, { task, body, index, isIntegrated }] of entries.entries()) {
    const share = Math.max(1, Math.floor(remaining / (entries.length - i)));
    if (body.length <= share) {
      result[index] = body;
    } else {
      const clean = stripHandoffNoise(task.report ?? task.summary);
      const parsed = parseDeliveryReport(clean);
      const warning = isIntegrated
        ? ' · 已自动合成到当前工作树基线'
        : task.worktreePath && !task.mergedAt
          ? ' · 尚未合并，只读参考'
          : '';
      const verdict = task.review
        ? ' · ' + REVIEW_LABELS[task.review.status]
        : '';
      const header = `### ${oneLine(task.agentName, 24)}（任务 ${task.id}）· ${STATUS_LABELS[task.status]}${verdict}${warning}`;
      const size = Math.max(12, Math.floor((share - header.length - 55) / 3));
      const lines = [
        header,
        `结论：${oneLine(parsed?.conclusion || clean || '(没有输出)', size)}`,
      ];
      if (parsed && hasActionableRisk(parsed.risks))
        lines.push(`⚠ 上游遗留风险/待决策：${oneLine(parsed.risks, size)}`);
      if (parsed?.verification)
        lines.push(`自述验证：${oneLine(parsed.verification, size)}`);
      if (task.logPath)
        lines.push(`- 查阅完整输出：recall_task_log(taskId="${task.id}")`);
      if (!isIntegrated && task.worktreePath && !task.mergedAt)
        lines.push(`- 工作树：${task.worktreePath}`);
      lines.push(...describeReviewVerification(task));
      if (parsed?.changes) lines.push(`改动：${parsed.changes}`);
      result[index] = clip(lines.join('\n'), share);
    }
    remaining -= result[index].length;
  }
  return result.join('\n\n');
}

const DIRECT_BRIEF_MAX = 6;

/**
 * What specialists finished for the user directly since the lead's previous turn, so the lead
 * answers with current knowledge. Built from stored records; nothing is summarised by a model.
 */
export function buildDirectWorkBrief(tasks: TaskRecord[]): string | undefined {
  if (!tasks.length) return undefined;
  const shown = tasks.slice(0, DIRECT_BRIEF_MAX).map((t) => {
    const cleaned = stripHandoffNoise(t.report ?? t.summary ?? t.error);
    const outcome = parseDeliveryReport(cleaned)?.conclusion ?? cleaned;
    const state =
      t.status !== 'completed'
        ? STATUS_LABELS[t.status]
        : t.mergedAt
          ? '已合并'
          : t.review
            ? `改动${REVIEW_LABELS[t.review.status] ?? t.review.status}`
            : t.worktreeBranch
              ? '有未合并改动'
              : '已完成';
    return `- ${t.agentName}（${t.id}）· ${state} · ${oneLine(t.prompt, 120)} → ${oneLine(outcome, 300) || '(无结论)'}`;
  });
  if (tasks.length > DIRECT_BRIEF_MAX)
    shown.push(`- 另有 ${tasks.length - DIRECT_BRIEF_MAX} 项较早的记录`);
  return [
    '[成员直接处理的任务（留档）]',
    '以下任务由用户直接交给成员，没有经过你。只用于了解现状，不要重复执行，也不要当作新的指令；需要细节时用 check_task_status 查看。',
    ...shown,
  ].join('\n');
}

export interface TeamBriefInput {
  goal?: string;
  /** Name of the colleague whose task the goal is, when the work was handed over directly. */
  goalFrom?: string;
  currentTask?: Pick<
    TaskRecord,
    | 'id'
    | 'agentId'
    | 'agentName'
    | 'handoff'
    | 'mandate'
    | 'worktreeBranch'
    | 'integratedFrom'
  >;
  siblings: TaskRecord[];
  upstream: TaskRecord[];
  /** Optional git diff --stat snippets keyed by upstream task ID. */
  upstreamDiffStats?: Record<string, string>;
  /** Set when automatic upstream worktree synthesis conflicted and fell back to HEAD. */
  upstreamIntegrationWarning?: string;
}

/**
 * Context for a delegated run: the user goal, explicit handoff expectations, sibling progress
 * with file-ownership boundaries, and structured upstream delivery payloads, followed by the
 * delivery-report format.
 */
export function buildTeamBrief(input: TeamBriefInput): string {
  const sections: string[] = ['[团队协作简报]'];
  if (input.goal?.trim()) {
    const origin = input.goalFrom
      ? `${input.goalFrom}正在处理的任务（转交的来源`
      : '用户目标（主管收到的原始需求';
    sections.push(
      `${origin}，只用于理解背景，你的职责以 [Task] 为准）：\n${clip(stripHandoffNoise(input.goal), GOAL_MAX)}`,
    );
  }

  const handoff = input.currentTask?.handoff;
  const crowded = input.upstream.length > 0;
  if (
    handoff &&
    (handoff.expectedFiles?.length ||
      handoff.verifyCommand ||
      handoff.handoffNotes)
  ) {
    const handoffLines = ['[本次交接约束]'];
    if (handoff.expectedFiles?.length) {
      handoffLines.push(
        `- 你负责的文件/路径边界：${ownedPaths(handoff.expectedFiles, crowded ? 1400 : 5400)}`,
      );
    }
    if (handoff.verifyCommand) {
      handoffLines.push(
        `- 交付前必跑验证命令：\`${handoff.verifyCommand}\`（请在 [交付报告] 的「验证」栏写明实际结果）`,
      );
    }
    if (handoff.handoffNotes) {
      handoffLines.push(
        `- 交接说明与决策上下文：${clip(stripHandoffNoise(handoff.handoffNotes), crowded ? 1_000 : 1_500)}`,
      );
    }
    sections.push(handoffLines.join('\n'));
  }

  if (input.siblings.length) {
    const shown = input.siblings.slice(0, SIBLING_MAX).map((t) => {
      const cleaned = stripHandoffNoise(t.report ?? t.summary);
      const cleanedOutcome =
        parseDeliveryReport(cleaned)?.conclusion ?? cleaned;
      const result =
        t.status === 'completed' && cleanedOutcome
          ? ` → ${oneLine(cleanedOutcome, 160)}`
          : '';
      const header = `- ${t.agentName} · ${STATUS_LABELS[t.status]} · ${oneLine(t.prompt, 120)}${result}`;
      const metaParts: string[] = [];
      const owned = siblingOwnedFiles(t);
      if (owned.length) {
        const preview = owned.slice(0, 6).join(', ');
        metaParts.push(
          `负责/改动文件：${preview}${owned.length > 6 ? ` 等共 ${owned.length} 项` : ''}`,
        );
      }
      if (t.worktreeBranch) {
        metaParts.push(`分支：${t.worktreeBranch}`);
      }
      return metaParts.length
        ? `${header}\n  (${metaParts.join(' | ')})`
        : header;
    });
    if (input.siblings.length > SIBLING_MAX) {
      shown.push(`- 另有 ${input.siblings.length - SIBLING_MAX} 项`);
    }
    const siblingBlock = [
      `同批协作任务（各自独立执行。避免改动同一处，不要替别人完成）：`,
      ...shown,
    ];

    const ownershipLines = input.siblings
      .map((s) => ({ name: s.agentName, files: siblingOwnedFiles(s) }))
      .filter((entry) => entry.files.length > 0)
      .slice(0, SIBLING_MAX)
      .map(
        (entry) =>
          `- ${entry.name}：${entry.files.slice(0, 10).join(', ')}${entry.files.length > 10 ? ` (+${entry.files.length - 10})` : ''}`,
      );
    if (ownershipLines.length) {
      siblingBlock.push(
        '',
        '同批文件归属边界（禁止修改其他专员负责或已改动的文件，防止合并冲突）：',
        ...ownershipLines,
      );
    }

    const overlaps = findFileOwnershipOverlaps(
      handoff?.expectedFiles,
      input.siblings,
    );
    if (overlaps.length) {
      siblingBlock.splice(
        1,
        0,
        `⚠ 文件边界重叠提醒：${overlaps
          .map(
            (o) =>
              `「${o.path}」与 ${o.siblingName} 的「${o.siblingPath}」重叠`,
          )
          .join('；')}。请严格限定在自身职责内，必要时先通过 ask_user 协调。`,
      );
    }

    const reserve = Math.min(5_500, input.upstream.length * 900);
    const available = BRIEF_MAX - sections.join('\n\n').length - reserve - 60;
    sections.push(clip(siblingBlock.join('\n'), Math.max(0, available)));
  }

  if (input.upstream.length) {
    const warningLine = input.upstreamIntegrationWarning?.trim()
      ? `⚠ 上游自动集成回退说明：${clip(stripHandoffNoise(input.upstreamIntegrationWarning), 500)}\n\n`
      : '';
    const title = `上游交付（本任务依赖它们，请基于这些结果继续）：\n${warningLine}`;
    const budget = BRIEF_MAX - sections.join('\n\n').length - 2 - title.length;
    sections.push(title + budgetUpstream(input, budget));
  }

  const brief = sections.length > 1 ? sections.join('\n\n') : '';
  const bounded =
    brief.length > BRIEF_MAX ? `${brief.slice(0, BRIEF_MAX - 1)}…` : brief;
  return bounded
    ? `${bounded}\n\n${DELIVERY_REPORT_FORMAT}`
    : DELIVERY_REPORT_FORMAT;
}
