import { BadRequestException } from '@nestjs/common';
import { execFileSync } from 'node:child_process';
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
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';

const fileLocks = new Map<string, Promise<void>>();
const resolvedBinCache = new Map<string, { command: string; useShell: boolean }>();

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
  const chained = prev.then(() => current, () => current);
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

async function resolveRealOrNearestExisting(targetPath: string): Promise<string> {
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
    return [before, managedSection, after].filter(Boolean).join('\n\n').concat('\n');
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
      existingToml.trimStart().startsWith('# Auto-generated by Agent Office ConfigSyncService'))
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
    return [before, managedSection, after].filter(Boolean).join('\n\n').concat('\n');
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
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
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

/**
 * Resolves a CLI binary on Windows/POSIX so native `.exe` binaries run with `shell: false`
 * (zero cmd.exe argument parsing / command injection surface).
 */
export function resolveSafeCliBinary(binName: 'agy' | 'codex' | 'droid'): {
  command: string;
  useShell: boolean;
} {
  const cached = resolvedBinCache.get(binName);
  if (cached) return cached;

  const envOverride = (
    binName === 'agy'
      ? process.env.AGENT_OFFICE_AGY_BIN
      : binName === 'droid'
        ? process.env.AGENT_OFFICE_FACTORY_BIN
        : process.env.AGENT_OFFICE_CODEX_BIN
  )?.trim();
  if (envOverride && existsSync(envOverride)) {
    const lower = envOverride.toLowerCase();
    if (
      binName === 'codex' &&
      (lower.endsWith('.cmd') || lower.endsWith('.bat'))
    ) {
      const nativeExe = resolveCodexNativeFromPrefix(dirname(envOverride));
      if (nativeExe) {
        const res = { command: nativeExe, useShell: false };
        resolvedBinCache.set(binName, res);
        return res;
      }
    }
    const useShell =
      process.platform === 'win32' &&
      (lower.endsWith('.cmd') || lower.endsWith('.bat'));
    const res = { command: envOverride, useShell };
    resolvedBinCache.set(binName, res);
    return res;
  }

  if (process.platform !== 'win32') {
    const res = { command: binName, useShell: false };
    resolvedBinCache.set(binName, res);
    return res;
  }

  try {
    const out = execFileSync('where.exe', [binName], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    const candidates = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const exeHit = candidates.find((c) => c.toLowerCase().endsWith('.exe'));
    if (exeHit) {
      const res = { command: exeHit, useShell: false };
      resolvedBinCache.set(binName, res);
      return res;
    }

    const cmdHit = candidates.find(
      (c) =>
        c.toLowerCase().endsWith('.cmd') || c.toLowerCase().endsWith('.bat'),
    );
    if (cmdHit && binName !== 'droid') {
      if (binName === 'codex') {
        const nativeExe = resolveCodexNativeFromPrefix(dirname(cmdHit));
        if (nativeExe) {
          const res = { command: nativeExe, useShell: false };
          resolvedBinCache.set(binName, res);
          return res;
        }
      }
      // Only .cmd/.bat wrappers require cmd.exe on Node 22 Windows (CVE-2024-27980)
      const res = { command: cmdHit, useShell: true };
      resolvedBinCache.set(binName, res);
      return res;
    }
  } catch {
    // Fallback to common local CLI directories below
  }

  const cliRoots = [
    process.env.AGENT_OFFICE_CLI_ROOT?.trim(),
    'E:\\CLI',
    'D:\\CLI',
    'C:\\CLI',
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
      if (hit) {
        const res = { command: hit, useShell: false };
        resolvedBinCache.set(binName, res);
        return res;
      }
    }
  } else if (binName === 'droid') {
    // The official Windows installer uses %USERPROFILE%/bin. Factory Desktop
    // also ships a native binary; prefer it over shell wrappers from npm.
    const userHome = process.env.USERPROFILE || homedir();
    // Packaged hosts can virtualize LOCALAPPDATA while the existing Desktop
    // installation remains under the real user profile.
    const factoryRoots = [...new Set([
      ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Factory')] : []),
      join(userHome, 'AppData', 'Local', 'Factory'),
    ])];
    let desktopBins: string[] = [];
    for (const factoryRoot of factoryRoots) {
      try {
        desktopBins.push(...readdirSync(factoryRoot)
          .filter(name => /^app-\d+(\.\d+)*$/.test(name))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
          .map(name => join(factoryRoot, name, 'resources', 'bin', 'droid.exe')));
      } catch { /* Desktop installation is optional. */ }
    }
    const candidates = [
      join(userHome, 'bin', 'droid.exe'),
      join(userHome, '.local', 'bin', 'droid.exe'),
      ...cliRoots.flatMap(root => [join(root, 'droid.exe'), join(root, 'factory', 'droid.exe')]),
      ...desktopBins,
    ];
    const hit = candidates.find(candidate => existsSync(candidate));
    if (hit) {
      const res = { command: hit, useShell: false };
      resolvedBinCache.set(binName, res);
      return res;
    }
  } else {
    for (const root of cliRoots) {
      for (const dir of [join(root, 'codex'), root]) {
        const nativeHit = resolveCodexNativeFromPrefix(dir);
        if (nativeHit) {
          const res = { command: nativeHit, useShell: false };
          resolvedBinCache.set(binName, res);
          return res;
        }
        for (const ext of ['codex.cmd', 'codex.bat']) {
          const cmdCandidate = join(dir, ext);
          if (existsSync(cmdCandidate)) {
            const res = { command: cmdCandidate, useShell: true };
            resolvedBinCache.set(binName, res);
            return res;
          }
        }
      }
    }
  }

  return { command: binName, useShell: false };
}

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

  try {
    const out = execFileSync('where.exe', ['git'], {
      encoding: 'utf-8',
      timeout: 2500,
      windowsHide: true,
    });
    const first = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.toLowerCase().endsWith('.exe'));
    if (first) {
      cachedGitBin = first;
      return cachedGitBin;
    }
  } catch {
    // Probe common Windows Git install paths below
  }

  const localAppData = process.env.LOCALAPPDATA ?? '';
  const winCandidates = [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    'D:\\Git\\cmd\\git.exe',
    'D:\\Program Files\\Git\\cmd\\git.exe',
    ...(localAppData ? [join(localAppData, 'Programs', 'Git', 'cmd', 'git.exe')] : []),
  ];
  for (const candidate of winCandidates) {
    if (existsSync(candidate)) {
      cachedGitBin = candidate;
      return cachedGitBin;
    }
  }

  cachedGitBin = 'git';
  return cachedGitBin;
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
    for (const cliName of ['agy', 'codex', 'droid'] as const) {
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
