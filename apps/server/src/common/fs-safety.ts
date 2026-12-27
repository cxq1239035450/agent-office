import { CLI_ENGINES } from '@agent-office/shared';
import { BadRequestException } from '@nestjs/common';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'node:path';

const fileLocks = new Map<string, Promise<void>>();

function canonicalLockKey(filePath: string): string {
  const abs = normalize(resolve(filePath));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * Serializes async read-modify-write operations on the same file path within the server process.
 */
export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = canonicalLockKey(filePath);
  const prev = fileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.then(
    () => current,
    () => current,
  );
  fileLocks.set(key, chained);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(key) === chained) {
      fileLocks.delete(key);
    }
  }
}

/**
 * Writes content to a sibling temp file and atomically renames over the target path.
 */
export async function atomicWriteFile(
  filePath: string,
  content: string,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${randomUUID().slice(0, 8)}-${process.pid}.agent-office.tmp`,
  );
  await writeFile(tmpPath, content, 'utf-8');
  try {
    await rename(tmpPath, filePath);
  } catch {
    // Fallback for transient Windows file-indexer / AV rename locks
    try {
      await writeFile(filePath, content, 'utf-8');
    } finally {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
  }
}

async function resolveRealOrNearestExisting(
  targetPath: string,
): Promise<string> {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    return realpath(abs);
  }
  const parent = dirname(abs);
  if (parent === abs) {
    return abs;
  }
  const realParent = await resolveRealOrNearestExisting(parent);
  const tail = relative(parent, abs);
  return resolve(realParent, tail);
}

/**
 * Strictly verifies that `candidatePath` stays inside `rootDir` using `realpath` + `path.relative`,
 * preventing sibling-prefix bypasses (`demo` vs `demo-private`) and symlink/junction escapes.
 */
export async function assertPathInsideRoot(
  rootDir: string,
  candidatePath: string,
): Promise<string> {
  const realRoot = await resolveRealOrNearestExisting(rootDir);
  const joined = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : resolve(realRoot, candidatePath);
  const realTarget = await resolveRealOrNearestExisting(joined);

  const cmpRoot =
    process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const cmpTarget =
    process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;

  const rel = relative(cmpRoot, cmpTarget);
  if (
    rel.startsWith('..') ||
    isAbsolute(rel) ||
    (process.platform === 'win32' && /^[a-z]:/i.test(rel))
  ) {
    throw new BadRequestException('Invalid path outside workspace boundary');
  }
  return realTarget;
}

/**
 * Reads at most `maxBytes` from a file without loading multi-hundred-MB files into memory.
 */
export async function readBoundedTextFile(
  filePath: string,
  maxBytes = 48 * 1024,
): Promise<{ size: number; truncated: boolean; content: string }> {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat();
    if (st.isDirectory()) {
      throw new BadRequestException('Cannot preview a directory as text');
    }
    const toRead = Math.min(st.size, maxBytes);
    const buffer = Buffer.alloc(toRead);
    const { bytesRead } = await fh.read(buffer, 0, toRead, 0);
    const content = buffer.subarray(0, bytesRead).toString('utf-8');
    const truncated = st.size > maxBytes;
    return {
      size: st.size,
      truncated,
      content: truncated
        ? `${content}\n\n...(文件总大小 ${(st.size / 1024).toFixed(1)} KB，仅定长读取前 ${(maxBytes / 1024).toFixed(0)} KB)`
        : content,
    };
  } finally {
    await fh.close();
  }
}

/**
 * Saves a one-time backup of a pre-existing user configuration file before Agent Office
 * injects its managed section for the first time.
 */
export async function backupOriginalFileOnce(
  workspaceRoot: string,
  targetFilePath: string,
  markerCheck?: string,
): Promise<string | undefined> {
  if (!existsSync(targetFilePath)) return undefined;
  const raw = await readFile(targetFilePath, 'utf-8').catch(() => '');
  if (markerCheck && raw.includes(markerCheck)) {
    return undefined;
  }
  const rel = relative(resolve(workspaceRoot), resolve(targetFilePath)).replace(
    /[\\/]/g,
    '__',
  );
  const backupDir = join(
    resolve(workspaceRoot),
    '.agent-office',
    'backups',
    'original-configs',
  );
  await mkdir(backupDir, { recursive: true });
  const backupPath = join(backupDir, `${rel}.bak`);
  if (!existsSync(backupPath)) {
    await copyFile(targetFilePath, backupPath);
  }
  return backupPath;
}

export function upsertManagedMarkdownBlock(
  existingContent: string,
  blockBody: string,
  markerId = 'agent-office',
): string {
  const beginTag = `<!-- BEGIN:${markerId} -->`;
  const endTag = `<!-- END:${markerId} -->`;
  const managedSection = `${beginTag}\n${blockBody.trim()}\n${endTag}`;

  if (!existingContent.trim()) {
    return `${managedSection}\n`;
  }

  // Upgrade legacy whole-file Agent Office AGENTS.md if it was previously generated by us
  if (
    !existingContent.includes(beginTag) &&
    existingContent.includes('## Super-Agent Collaboration') &&
    existingContent.includes('## Worker Agents (Isolated Pool)')
  ) {
    return `${managedSection}\n`;
  }

  const beginIdx = existingContent.indexOf(beginTag);
  const endIdx = existingContent.indexOf(endTag);
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = existingContent.slice(0, beginIdx).replace(/\s*$/, '');
    const after = existingContent
      .slice(endIdx + endTag.length)
      .replace(/^\s*/, '');
    return [before, managedSection, after]
      .filter(Boolean)
      .join('\n\n')
      .concat('\n');
  }

  return `${existingContent.replace(/\s*$/, '')}\n\n${managedSection}\n`;
}

export function upsertManagedTomlBlock(
  existingToml: string,
  managedTomlBody: string,
  markerId = 'agent-office-mcp',
): string {
  const beginTag = `# BEGIN:${markerId}`;
  const endTag = `# END:${markerId}`;
  const managedSection = `${beginTag}\n${managedTomlBody.trim()}\n${endTag}`;

  if (
    !existingToml.trim() ||
    (!existingToml.includes(beginTag) &&
      existingToml
        .trimStart()
        .startsWith('# Auto-generated by Agent Office ConfigSyncService'))
  ) {
    return `${managedSection}\n`;
  }

  const beginIdx = existingToml.indexOf(beginTag);
  const endIdx = existingToml.indexOf(endTag);
  if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
    const before = existingToml.slice(0, beginIdx).replace(/\s*$/, '');
    const after = existingToml
      .slice(endIdx + endTag.length)
      .replace(/^\s*/, '');
    return [before, managedSection, after]
      .filter(Boolean)
      .join('\n\n')
      .concat('\n');
  }

  return `${existingToml.replace(/\s*$/, '')}\n\n${managedSection}\n`;
}

export function mergeManagedMcpConfigJson(
  existingRaw: string,
  managedServers: Record<string, unknown>,
): string {
  let parsed: Record<string, unknown> = {};
  if (existingRaw.trim()) {
    try {
      const candidate = JSON.parse(existingRaw);
      if (
        candidate &&
        typeof candidate === 'object' &&
        !Array.isArray(candidate)
      ) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = {};
    }
  }

  const existingServers =
    parsed.mcpServers &&
    typeof parsed.mcpServers === 'object' &&
    !Array.isArray(parsed.mcpServers)
      ? { ...(parsed.mcpServers as Record<string, unknown>) }
      : {};

  const prevManaged = Array.isArray(parsed._agentOfficeManaged)
    ? (parsed._agentOfficeManaged as unknown[]).filter(
        (x): x is string => typeof x === 'string',
      )
    : [];

  // Remove only servers previously managed by Agent Office that are no longer enabled
  for (const oldKey of prevManaged) {
    if (!(oldKey in managedServers)) {
      delete existingServers[oldKey];
    }
  }

  for (const [k, v] of Object.entries(managedServers)) {
    existingServers[k] = v;
  }

  const nextObj: Record<string, unknown> = {
    ...parsed,
    mcpServers: existingServers,
    _agentOfficeManaged: Object.keys(managedServers),
  };

  return `${JSON.stringify(nextObj, null, 2)}\n`;
}

/**
 * Validates CLI identifier parameters (model slug, sessionId) to block both shell metacharacters
 * and leading-dash CLI flag injection (`--flag`).
 */
export function sanitizeCliIdentifier(
  raw: string | undefined,
  fieldName: string,
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,127}$/.test(trimmed)) {
    throw new BadRequestException(
      `Invalid ${fieldName} format: disallowed characters or leading dash`,
    );
  }
  return trimmed;
}

function resolveCodexNativeFromPrefix(prefixDir: string): string | undefined {
  const isArm = process.arch === 'arm64';
  const pkgSuffix = isArm ? 'codex-win32-arm64' : 'codex-win32-x64';
  const triple = isArm ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const candidates = [
    join(prefixDir, 'codex.exe'),
    join(
      prefixDir,
      'node_modules',
      '@openai',
      'codex',
      'node_modules',
      '@openai',
      pkgSuffix,
      'vendor',
      triple,
      'bin',
      'codex.exe',
    ),
    join(
      prefixDir,
      'node_modules',
      '@openai',
      pkgSuffix,
      'vendor',
      triple,
      'bin',
      'codex.exe',
    ),
  ];
  return candidates.find((c) => existsSync(c));
}

/** Resolved CLI launch target; `useShell` marks a Windows `.cmd`/`.bat` wrapper that needs cmd.exe. */
export interface ResolvedCliBinary {
  command: string;
  useShell: boolean;
}

const cliBinaries = Object.values(CLI_ENGINES);
type CliBinName = (typeof cliBinaries)[number]['binary'];

/**
 * Results (including "not found") are cached. The TTL keeps a CLI installed while the server is
 * running discoverable without a restart; expired entries are served stale while an async
 * `where.exe` refresh runs, so only a never-resolved binary blocks the event loop.
 */
const CLI_BINARY_CACHE_TTL_MS = 60_000;
const WHERE_TIMEOUT_MS = 3000;
const resolvedBinCache = new Map<
  string,
  { envOverride: string; value: ResolvedCliBinary; expiresAtMs: number }
>();
const pendingBinRefreshes = new Map<string, Promise<ResolvedCliBinary>>();
/** Bumped by `clearCliBinaryCache` so refreshes started before a clear cannot repopulate it. */
let cliBinaryCacheGeneration = 0;
let cliBinaryResolutionCount = 0;

/** Number of uncached CLI binary resolutions performed by this process (diagnostics and tests). */
export function getCliBinaryResolutionCount(): number {
  return cliBinaryResolutionCount;
}

/** Drops cached CLI binary lookups so the next spawn re-resolves immediately. */
export function clearCliBinaryCache(): void {
  cliBinaryCacheGeneration += 1;
  resolvedBinCache.clear();
  pendingBinRefreshes.clear();
}

function cliEnvOverride(binName: CliBinName): string {
  const engine = cliBinaries.find((e) => e.binary === binName);
  return engine ? (process.env[engine.env]?.trim() ?? '') : '';
}

function whereSync(binName: string, timeout: number): string | undefined {
  try {
    return execFileSync('where.exe', [binName], {
      encoding: 'utf-8',
      timeout,
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
}

function whereAsync(
  binName: string,
  timeout: number,
): Promise<string | undefined> {
  return new Promise((resolveWhere) => {
    execFile(
      'where.exe',
      [binName],
      { encoding: 'utf-8', timeout, windowsHide: true },
      (err, stdout) => resolveWhere(err ? undefined : stdout),
    );
  });
}

function needsWhereLookup(envOverride: string): boolean {
  return (
    process.platform === 'win32' && !(envOverride && existsSync(envOverride))
  );
}

function storeResolvedBinary(
  binName: CliBinName,
  envOverride: string,
  value: ResolvedCliBinary,
  nowMs: number,
): void {
  resolvedBinCache.set(binName, {
    envOverride,
    value,
    expiresAtMs: nowMs + CLI_BINARY_CACHE_TTL_MS,
  });
}

function refreshCliBinary(
  binName: CliBinName,
  envOverride: string,
): Promise<ResolvedCliBinary> {
  const key = `${binName}\0${envOverride}`;
  const pending = pendingBinRefreshes.get(key);
  if (pending) return pending;
  cliBinaryResolutionCount += 1;
  const generation = cliBinaryCacheGeneration;
  const refresh = (async () => {
    const whereOutput = needsWhereLookup(envOverride)
      ? await whereAsync(binName, WHERE_TIMEOUT_MS)
      : undefined;
    const value = lookupCliBinary(binName, envOverride, whereOutput);
    if (generation === cliBinaryCacheGeneration) {
      storeResolvedBinary(binName, envOverride, value, Date.now());
      pendingBinRefreshes.delete(key);
    }
    return value;
  })();
  pendingBinRefreshes.set(key, refresh);
  return refresh;
}

/**
 * Resolves a CLI binary on Windows/POSIX so native `.exe` binaries run with `shell: false`
 * (zero cmd.exe argument parsing / command injection surface). Results are cached per binary
 * and env override for `CLI_BINARY_CACHE_TTL_MS`.
 */
export function resolveSafeCliBinary(
  binName: CliBinName,
  nowMs = Date.now(),
): ResolvedCliBinary {
  const envOverride = cliEnvOverride(binName);
  const cached = resolvedBinCache.get(binName);
  if (cached && cached.envOverride === envOverride) {
    if (cached.expiresAtMs <= nowMs)
      void refreshCliBinary(binName, envOverride);
    return cached.value;
  }
  cliBinaryResolutionCount += 1;
  const whereOutput = needsWhereLookup(envOverride)
    ? whereSync(binName, WHERE_TIMEOUT_MS)
    : undefined;
  const value = lookupCliBinary(binName, envOverride, whereOutput);
  storeResolvedBinary(binName, envOverride, value, nowMs);
  return value;
}

/**
 * Resolves `agy`, `codex`, `droid`, `claude` and `git` with async `where.exe` calls so later spawns hit a
 * warm cache instead of blocking the event loop. Safe to call more than once.
 */
export async function warmCliBinaryCache(): Promise<void> {
  await Promise.all([
    ...cliBinaries.map(({ binary }) =>
      refreshCliBinary(binary, cliEnvOverride(binary)),
    ),
    warmGitBinary(),
  ]);
}

function lookupCliBinary(
  binName: CliBinName,
  envOverride: string,
  whereOutput: string | undefined,
): ResolvedCliBinary {
  if (envOverride && existsSync(envOverride)) {
    const lower = envOverride.toLowerCase();
    if (
      binName === 'codex' &&
      (lower.endsWith('.cmd') || lower.endsWith('.bat'))
    ) {
      const nativeExe = resolveCodexNativeFromPrefix(dirname(envOverride));
      if (nativeExe) return { command: nativeExe, useShell: false };
    }
    const useShell =
      process.platform === 'win32' &&
      (lower.endsWith('.cmd') || lower.endsWith('.bat'));
    return { command: envOverride, useShell };
  }

  if (process.platform !== 'win32') {
    if (binName === 'claude') {
      const installed = join(homedir(), '.local', 'bin', 'claude');
      if (
        existsSync(installed) &&
        !(process.env.PATH ?? '')
          .split(':')
          .some((dir) => dir && existsSync(join(dir, binName)))
      )
        return { command: installed, useShell: false };
    }
    return { command: binName, useShell: false };
  }

  if (whereOutput !== undefined) {
    const candidates = whereOutput
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const exeHit = candidates.find((c) => c.toLowerCase().endsWith('.exe'));
    if (exeHit) return { command: exeHit, useShell: false };

    const cmdHit = candidates.find(
      (c) =>
        c.toLowerCase().endsWith('.cmd') || c.toLowerCase().endsWith('.bat'),
    );
    if (cmdHit && binName !== 'droid' && binName !== 'claude') {
      if (binName === 'codex') {
        const nativeExe = resolveCodexNativeFromPrefix(dirname(cmdHit));
        if (nativeExe) return { command: nativeExe, useShell: false };
      }
      // Only .cmd/.bat wrappers require cmd.exe on Node 22 Windows (CVE-2024-27980)
      return { command: cmdHit, useShell: true };
    }
  }

  // Not on PATH: probe the configured CLI root and the standard per-user install directories.
  const cliRoots = [
    process.env.AGENT_OFFICE_CLI_ROOT?.trim(),
    process.env.APPDATA ? join(process.env.APPDATA, 'npm') : undefined,
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, 'Programs')
      : undefined,
  ].filter((x): x is string => Boolean(x));

  if (binName === 'agy') {
    for (const root of cliRoots) {
      const agyCandidates = [
        join(root, 'antigravity', 'agy.exe'),
        join(root, 'agy', 'agy.exe'),
        join(root, 'agy.exe'),
        join(root, 'Antigravity', 'bin', 'agy.exe'),
      ];
      const hit = agyCandidates.find((c) => existsSync(c));
      if (hit) return { command: hit, useShell: false };
    }
  } else if (binName === 'claude') {
    const hit = [
      join(process.env.USERPROFILE || homedir(), '.local', 'bin', 'claude.exe'),
      ...cliRoots.map((dir) => join(dir, 'claude.exe')),
    ].find((path) => existsSync(path));
    if (hit) return { command: hit, useShell: false };
  } else if (binName === 'droid') {
    // The official Windows installer uses %USERPROFILE%/bin. Factory Desktop
    // also ships a native binary; prefer it over shell wrappers from npm.
    const userHome = process.env.USERPROFILE || homedir();
    // Packaged hosts can virtualize LOCALAPPDATA while the existing Desktop
    // installation remains under the real user profile.
    const factoryRoots = [
      ...new Set([
        ...(process.env.LOCALAPPDATA
          ? [join(process.env.LOCALAPPDATA, 'Factory')]
          : []),
        join(userHome, 'AppData', 'Local', 'Factory'),
      ]),
    ];
    const desktopBins: string[] = [];
    for (const factoryRoot of factoryRoots) {
      try {
        desktopBins.push(
          ...readdirSync(factoryRoot)
            .filter((name) => /^app-\d+(\.\d+)*$/.test(name))
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
            .map((name) =>
              join(factoryRoot, name, 'resources', 'bin', 'droid.exe'),
            ),
        );
      } catch {
        /* Desktop installation is optional. */
      }
    }
    const candidates = [
      join(userHome, 'bin', 'droid.exe'),
      join(userHome, '.local', 'bin', 'droid.exe'),
      ...cliRoots.flatMap((root) => [
        join(root, 'droid.exe'),
        join(root, 'factory', 'droid.exe'),
      ]),
      ...desktopBins,
    ];
    const hit = candidates.find((candidate) => existsSync(candidate));
    if (hit) return { command: hit, useShell: false };
  } else {
    for (const root of cliRoots) {
      for (const dir of [join(root, 'codex'), root]) {
        const nativeHit = resolveCodexNativeFromPrefix(dir);
        if (nativeHit) return { command: nativeHit, useShell: false };
        for (const ext of ['codex.cmd', 'codex.bat']) {
          const cmdCandidate = join(dir, ext);
          if (existsSync(cmdCandidate)) {
            return { command: cmdCandidate, useShell: true };
          }
        }
      }
    }
  }

  return { command: binName, useShell: false };
}

/** cmd.exe metacharacters, matching cross-spawn's escaping set. */
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

/** Caret-escapes a command path for a cmd.exe `/c` line (cross-spawn `escapeCommand`). */
export function escapeCmdCommand(command: string): string {
  return command.replace(CMD_META_CHARS, '^$1');
}

/**
 * Escapes one argument for a cmd.exe `/d /s /c "..."` line so it reaches the target as a single
 * literal argv entry (cross-spawn `escapeArgument`):
 * 1) MSVCRT quoting: backslashes before a quote or the closing quote are doubled, quotes become `\"`.
 * 2) Every cmd metacharacter, including the quotes themselves, is caret-escaped so cmd never
 *    toggles its quote state and cannot interpret `&`, `|`, `%VAR%`, parentheses, etc.
 * 3) `.cmd`/`.bat` shims re-parse forwarded `%*` arguments, so they need a second caret pass.
 * Line breaks and NUL cannot be represented on a cmd line at all and are rejected.
 */
export function escapeCmdArgument(
  arg: string,
  doubleEscapeMetaChars = false,
): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new BadRequestException(
      'CLI argument contains a line break or NUL that cannot pass through cmd.exe',
    );
  }
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  escaped = escaped.replace(/(\\*)$/, '$1$1');
  escaped = `"${escaped}"`;
  escaped = escaped.replace(CMD_META_CHARS, '^$1');
  if (doubleEscapeMetaChars) {
    escaped = escaped.replace(CMD_META_CHARS, '^$1');
  }
  return escaped;
}

/** Concrete `spawn()` target for a resolved CLI; always used with `shell: false`. */
export interface CliSpawnPlan {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/**
 * Builds the spawn target for a resolved CLI. Native binaries are spawned directly. Windows
 * `.cmd`/`.bat` wrappers are run through `cmd.exe /d /s /c` with every argument escaped by
 * `escapeCmdArgument`, instead of Node's `shell: true`, which joins arguments unescaped.
 */
export function prepareCliSpawn(
  bin: ResolvedCliBinary,
  args: readonly string[],
): CliSpawnPlan {
  if (!bin.useShell || process.platform !== 'win32') {
    return {
      command: bin.command,
      args: [...args],
      windowsVerbatimArguments: false,
    };
  }
  const isBatchShim = /\.(cmd|bat)$/i.test(bin.command);
  const line = [
    escapeCmdCommand(normalize(bin.command)),
    ...args.map((a) => escapeCmdArgument(a, isBatchShim)),
  ].join(' ');
  return {
    command: process.env.comspec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}
const GIT_WHERE_TIMEOUT_MS = 2500;
let cachedGitBin: string | null = null;

/**
 * Resolves `git` binary even when Electron / service host on Windows launches
 * with a stripped PATH lacking `C:\Program Files\Git\cmd`.
 */
export function resolveGitBinary(): string {
  if (cachedGitBin) return cachedGitBin;
  if (process.platform !== 'win32') {
    cachedGitBin = 'git';
    return cachedGitBin;
  }

  cachedGitBin = pickGitBinary(whereSync('git', GIT_WHERE_TIMEOUT_MS));
  return cachedGitBin;
}

async function warmGitBinary(): Promise<void> {
  if (cachedGitBin) return;
  if (process.platform !== 'win32') {
    cachedGitBin = 'git';
    return;
  }
  const picked = pickGitBinary(await whereAsync('git', GIT_WHERE_TIMEOUT_MS));
  cachedGitBin ??= picked;
}

function pickGitBinary(whereOutput: string | undefined): string {
  const first = whereOutput
    ?.split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.toLowerCase().endsWith('.exe'));
  if (first) return first;

  const localAppData = process.env.LOCALAPPDATA ?? '';
  const winCandidates = [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    'D:\\Git\\cmd\\git.exe',
    'D:\\Program Files\\Git\\cmd\\git.exe',
    ...(localAppData
      ? [join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe')]
      : []),
  ];
  return winCandidates.find((candidate) => existsSync(candidate)) ?? 'git';
}

/**
 * Ensures child CLI processes also have Git and installed agent binaries in PATH on Windows.
 */
export function buildEnvWithGit(
  extra: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  if (process.platform === 'win32') {
    const extraDirs: string[] = [];
    const gitBin = resolveGitBinary();
    if (gitBin.includes('\\')) {
      extraDirs.push(dirname(gitBin));
    }
    for (const { binary: cliName } of cliBinaries) {
      const resolved = resolveSafeCliBinary(cliName);
      if (resolved.command.includes('\\')) {
        extraDirs.push(dirname(resolved.command));
      }
    }
    if (extraDirs.length > 0) {
      const pathKey =
        Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
      let currentPath = env[pathKey] ?? '';
      for (const dir of extraDirs) {
        if (!currentPath.toLowerCase().includes(dir.toLowerCase())) {
          currentPath = currentPath ? `${dir};${currentPath}` : dir;
        }
      }
      env[pathKey] = currentPath;
    }
  }
  return env;
}
