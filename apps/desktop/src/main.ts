import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
} from 'electron';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { DesktopAlerts } from './notifications';
import {
  desktopCollaborationPrefs,
  desktopAlertPreferences,
} from './collaboration-prefs';
import { isAbsolute, join, resolve } from 'node:path';

let mainWindow: BrowserWindow | null = null;
const alerts = new DesktopAlerts(() => mainWindow, restoreWindow);
let serverProcess: ChildProcess | null = null;
let isQuitting = false;
let stoppingServer = false;
let tray: Tray | null = null;
let terminalCount = 0;
let terminalToken: string | null = null;
/** Resolved once per embedded-server lifetime so re-created windows (macOS `activate`) reuse it. */
let appUrlPromise: Promise<string> | null = null;
let allowedAppOrigin: string | null = null;

const DEV_BACKEND_URL = 'http://127.0.0.1:3001';
const GRACEFUL_SHUTDOWN_MS = 6000;

interface ServerReadyMessage {
  terminalToken?: string;
  type?: string;
  port?: number;
  url?: string;
  count?: number;
}

function resolveBundleDir(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'app-bundle');
  }
  return resolve(__dirname, '..', 'app-bundle');
}

function resolveIconPath(): string | undefined {
  const icons =
    process.platform === 'win32' ? ['icon.ico', 'icon.png'] : ['icon.png'];
  return icons
    .map((file) => resolve(__dirname, '..', 'resources', file))
    .find(existsSync);
}

function destroyTray() {
  tray?.destroy();
  tray = null;
}

/** Only our embedded server reports counts. A separately started dev server has its own lifetime. */
function updateTerminalCount(count: number) {
  terminalCount = count;
  if (!count && !mainWindow?.isVisible()) {
    // Keep the restore action available if the last CLI exits while hidden.
    tray?.setToolTip(
      alerts.count
        ? 'Agent Office · ' + alerts.count + ' 项待处理'
        : 'Agent Office',
    );
    return;
  }
  if (!count) {
    destroyTray();
    return;
  }
  try {
    if (!tray) {
      const image = nativeImage.createFromPath(
        resolve(__dirname, '..', 'resources', 'icon.png'),
      );
      if (image.isEmpty()) throw new Error('Missing tray icon');
      tray = new Tray(image.resize({ width: 18, height: 18 }));
      tray.on('click', restoreWindow);
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: '打开 Agent Office', click: restoreWindow },
          { type: 'separator' },
          { label: '完全退出', click: () => app.quit() },
        ]),
      );
    }
    tray.setToolTip(
      `Agent Office · ${count} 个终端正在运行` +
        (alerts.count ? ' · ' + alerts.count + ' 项待处理' : ''),
    );
  } catch (error) {
    destroyTray();
    console.warn('[desktop] 系统托盘不可用', error);
  }
}

function restoreWindow() {
  if (isQuitting || !app.isReady()) return;
  if (!mainWindow) {
    void openWindowOrExit();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (terminalCount === 0) destroyTray();
  if (!allowedAppOrigin && !appUrlPromise) {
    void loadWorkspace(mainWindow).catch(reportStartupFailure);
  } else if (mainWindow.webContents.isCrashed()) {
    mainWindow.webContents.reload();
  }
}

function confirmQuit() {
  if (!terminalCount) return true;
  return (
    dialog.showMessageBoxSync({
      type: 'warning',
      title: '完全退出 Agent Office',
      message: `仍有 ${terminalCount} 个成员终端在运行，完全退出将关闭这些终端。`,
      detail: '终端内未保存的进度可能丢失。可取消退出，让终端继续运行。',
      buttons: ['取消', '完全退出'],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
    }) === 1
  );
}

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<Response | null> {
  try {
    return await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return null;
  }
}

async function isHttpAlive(url: string): Promise<boolean> {
  const res = await fetchWithTimeout(url, 1200);
  return Boolean(res?.ok);
}

type DevBackendState = 'agent-office' | 'foreign' | 'down';

/**
 * Port 3001 may be occupied by an unrelated local app, so a 2xx alone is not trusted:
 * the Agent Office health route answers `{ ok: true, providers: {...} }`.
 * `fast=1` returns cached provider state instead of launching model CLIs.
 */
async function probeDevBackend(): Promise<DevBackendState> {
  const res = await fetchWithTimeout(
    `${DEV_BACKEND_URL}/api/health?fast=1`,
    6000,
  );
  if (!res) return 'down';
  try {
    const body = (await res.json()) as { ok?: unknown; providers?: unknown };
    return res.ok &&
      body?.ok === true &&
      typeof body.providers === 'object' &&
      body.providers !== null
      ? 'agent-office'
      : 'foreign';
  } catch {
    return 'foreign';
  }
}

async function waitForUrl(url: string, timeoutMs = 25000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isHttpAlive(url)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`等待前端开发服务超时：${url}`);
}

function spawnEmbeddedServer(
  entryScript: string,
  envOverrides: Record<string, string>,
): Promise<string> {
  return new Promise((resolveUrl, rejectUrl) => {
    let settled = false;
    let stderrTail = '';

    // AGENT_OFFICE_ELECTRON_HOST + the IPC channel let the server exit when this host disappears.
    const child = spawn(process.execPath, [entryScript], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGENT_OFFICE_ELECTRON_HOST: '1',
        ...envOverrides,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });

    serverProcess = child;

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        rejectUrl(
          new Error(
            `内置服务启动超时（20s）。\n${stderrTail.slice(-600)}`.trim(),
          ),
        );
      }
    }, 20000);

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      process.stdout.write(`[server] ${text}`);
      // Fallback detection if stdout prints before IPC
      const match = text.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/i);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolveUrl(match[1]);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrTail += text;
      process.stderr.write(`[server:err] ${text}`);
    });

    child.on('message', (msg: unknown) => {
      if (serverProcess !== child) return;
      const data = msg as ServerReadyMessage;
      // stdout can announce readiness before the private IPC message arrives.
      if (
        data?.type === 'agent-office:listening' &&
        typeof data.terminalToken === 'string'
      ) {
        terminalToken = data.terminalToken;
      }
      if (
        data?.type === 'agent-office:terminal-count' &&
        typeof data.count === 'number' &&
        Number.isSafeInteger(data.count) &&
        data.count >= 0
      ) {
        updateTerminalCount(data.count);
        return;
      }
      if (data?.type === 'agent-office:listening' && data.url && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolveUrl(data.url);
      }
    });

    child.on('exit', (code, signal) => {
      if (serverProcess === child) {
        serverProcess = null;
        terminalToken = null;
        // A dead server must not be reused by the next window; force a fresh start.
        appUrlPromise = null;
        const wasRunning = Boolean(allowedAppOrigin);
        allowedAppOrigin = null;
        updateTerminalCount(0);
        if (wasRunning && mainWindow?.isVisible() && !isQuitting) {
          const action = dialog.showMessageBoxSync(mainWindow, {
            type: 'warning',
            message: '内置服务意外退出，原有终端已断开。',
            detail: '重新连接会重新加载工作台，未发送的草稿将丢失。',
            buttons: ['重新连接', '稍后'],
            cancelId: 1,
          });
          if (action === 0) restoreWindow();
        }
      }
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        rejectUrl(
          new Error(
            `内置服务异常退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）\n${stderrTail.slice(-600)}`.trim(),
          ),
        );
      }
    });
  });
}

async function startAppServer(): Promise<string> {
  const devUrl = process.env.AGENT_OFFICE_DEV_URL?.trim();
  if (devUrl) {
    // In dev mode, Vite proxies /api -> 127.0.0.1:3001; start local server if not already running.
    const backend = await probeDevBackend();
    if (backend === 'foreign') {
      throw new Error(
        `${DEV_BACKEND_URL} 已被其他程序占用（/api/health 不是 Agent Office 后端响应），请释放 3001 端口后重试。`,
      );
    }
    if (backend === 'down') {
      const devServerEntry = resolve(
        __dirname,
        '..',
        '..',
        'server',
        'dist',
        'main.js',
      );
      if (existsSync(devServerEntry)) {
        await spawnEmbeddedServer(devServerEntry, {
          PORT: '3001',
        });
      } else {
        console.warn(
          `[desktop] 未找到后端构建产物 ${devServerEntry}，开发窗口将无法访问 /api。请先执行 pnpm --filter @agent-office/server build`,
        );
      }
    }
    await waitForUrl(devUrl);
    return devUrl;
  }

  const bundleDir = resolveBundleDir();
  const serverEntry = join(bundleDir, 'server', 'main.cjs');
  const webDist = join(bundleDir, 'web');
  const orchestratorEntry = join(bundleDir, 'orchestrator-mcp', 'index.cjs');
  const dataDir = join(app.getPath('userData'), 'data');

  if (!existsSync(serverEntry) || !existsSync(webDist)) {
    throw new Error(
      `未找到桌面端运行资源包（${bundleDir}），请先执行 pnpm --filter @agent-office/desktop bundle`,
    );
  }

  return spawnEmbeddedServer(serverEntry, {
    PORT: '0',
    AGENT_OFFICE_WEB_DIST: webDist,
    AGENT_OFFICE_ORCHESTRATOR_SCRIPT: orchestratorEntry,
    AGENT_OFFICE_DATA_DIR: dataDir,
  });
}

function ensureAppUrl(): Promise<string> {
  if (!appUrlPromise) {
    const pending = startAppServer();
    appUrlPromise = pending;
    pending.catch(() => {
      if (appUrlPromise === pending) appUrlPromise = null;
    });
  }
  return appUrlPromise;
}

/** `/T` also terminates the CLI agents the server spawned, which SIGKILL alone would orphan on Windows. */
function forceKillProcessTree(proc: ChildProcess): void {
  if (process.platform === 'win32' && proc.pid) {
    execFile(
      'taskkill',
      ['/pid', String(proc.pid), '/T', '/F'],
      { windowsHide: true },
      () => {},
    );
    return;
  }
  try {
    proc.kill('SIGKILL');
  } catch {
    // already gone
  }
}

function stopEmbeddedServer(): Promise<void> {
  terminalToken = null;
  const proc = serverProcess;
  serverProcess = null;
  appUrlPromise = null;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((done) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(forceTimer);
      clearTimeout(giveUpTimer);
      done();
    };

    const forceTimer = setTimeout(
      () => forceKillProcessTree(proc),
      GRACEFUL_SHUTDOWN_MS,
    );
    const giveUpTimer = setTimeout(finish, GRACEFUL_SHUTDOWN_MS + 3000);

    proc.once('exit', finish);

    try {
      if (proc.connected) {
        proc.send({ type: 'agent-office:shutdown' });
      } else {
        proc.kill('SIGTERM');
      }
    } catch {
      proc.kill();
    }
  });
}

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  if (!mainWindow || event.sender !== mainWindow.webContents) return false;
  const frameUrl = event.senderFrame?.url;
  if (!frameUrl || !allowedAppOrigin) return false;
  try {
    return new URL(frameUrl).origin === allowedAppOrigin;
  } catch {
    return false;
  }
}

function isExistingDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function registerIpcHandlers(): void {
  const trustedMain = (event: IpcMainInvokeEvent) =>
    isTrustedSender(event) && event.senderFrame === event.sender.mainFrame;
  const notificationPrefs = desktopAlertPreferences(app.getPath('userData'));
  ipcMain.handle('desktop:read-notifications', (event) =>
    trustedMain(event) ? notificationPrefs.read() : null,
  );
  ipcMain.handle(
    'desktop:save-notifications',
    (event, prefs: unknown) =>
      trustedMain(event) && notificationPrefs.save(prefs),
  );
  ipcMain.handle('desktop:attention', (event, count: unknown) => {
    if (!trustedMain(event)) return;
    alerts.update(count);
    if (tray) updateTerminalCount(terminalCount);
  });
  ipcMain.handle('desktop:notify', (event, value: unknown) => {
    if (!trustedMain(event)) return false;
    return alerts.show(value, resolveIconPath());
  });
  const preferences = desktopCollaborationPrefs(app.getPath('userData'));
  ipcMain.handle('desktop:read-collaboration', (event) => {
    if (!isTrustedSender(event) || event.senderFrame !== event.sender.mainFrame)
      return null;
    return preferences.read();
  });
  ipcMain.handle('desktop:save-collaboration', (event, prefs: unknown) => {
    if (!isTrustedSender(event) || event.senderFrame !== event.sender.mainFrame)
      return false;
    return preferences.save(prefs);
  });

  ipcMain.handle('desktop:terminal-token', (event) => {
    if (!isTrustedSender(event) || event.senderFrame !== event.sender.mainFrame)
      return null;
    return terminalToken;
  });

  ipcMain.handle('desktop:meta', (event) => {
    if (!isTrustedSender(event)) return null;
    return {
      isDesktop: true,
      platform: process.platform,
      version: app.getVersion(),
      userDataDir: app.getPath('userData'),
    };
  });

  ipcMain.handle('desktop:pick-directory', async (event) => {
    if (!isTrustedSender(event)) return null;
    const options: Electron.OpenDialogOptions = {
      title: '选择工作区本地文件夹',
      buttonLabel: '选择文件夹',
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  // shell.openPath launches files with their default handler (.exe/.bat/.lnk would execute),
  // so only existing directories are accepted.
  ipcMain.handle('desktop:open-path', async (event, targetPath: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (typeof targetPath !== 'string') return false;
    const trimmed = targetPath.trim();
    if (!trimmed || !isAbsolute(trimmed) || !isExistingDirectory(trimmed)) {
      return false;
    }
    const errMsg = await shell.openPath(trimmed);
    return errMsg === '';
  });

  ipcMain.handle('desktop:open-external', async (event, rawUrl: unknown) => {
    if (!isTrustedSender(event)) return false;
    if (typeof rawUrl !== 'string') return false;
    const trimmed = rawUrl.trim();
    if (!isHttpUrl(trimmed)) return false;
    await shell.openExternal(trimmed);
    return true;
  });
}

function isAllowedAppUrl(url: string): boolean {
  try {
    return new URL(url).origin === allowedAppOrigin;
  } catch {
    return false;
  }
}

function guardNavigation(
  event: { preventDefault: () => void },
  navigationUrl: string,
): void {
  if (isAllowedAppUrl(navigationUrl)) return;
  event.preventDefault();
  if (isHttpUrl(navigationUrl)) {
    void shell.openExternal(navigationUrl);
  }
}

function registerSecurityPolicies(): void {
  // Only clipboard writes (copy buttons in the task/log panels) are needed; everything else is denied.
  const isAllowedPermission = (permission: string, requestingUrl: string) =>
    permission === 'clipboard-sanitized-write' &&
    isAllowedAppUrl(requestingUrl);

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      callback(
        isAllowedPermission(
          permission,
          details.requestingUrl ?? webContents.getURL(),
        ),
      );
    },
  );
  session.defaultSession.setPermissionCheckHandler(
    (_webContents, permission, requestingOrigin) =>
      isAllowedPermission(permission, requestingOrigin),
  );

  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (attachEvent) => {
      attachEvent.preventDefault();
    });
  });
}

async function createMainWindow(): Promise<void> {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
  }

  const window = new BrowserWindow({
    title: 'Agent Office',
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: '#f8fafc',
    autoHideMenuBar: true,
    icon: resolveIconPath(),
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });
  mainWindow = window;

  window.once('ready-to-show', () => {
    window.show();
  });

  window.on('focus', () => window.flashFrame(false));

  window.on('close', (event) => {
    if (isQuitting || !terminalCount) return;
    event.preventDefault();
    if (tray) window.hide();
    else app.quit(); // No tray to restore from. The quit handler asks for confirmation.
  });
  window.webContents.on('render-process-gone', () => {
    if (isQuitting || window.isDestroyed() || !window.isVisible()) return;
    if (
      dialog.showMessageBoxSync(window, {
        type: 'warning',
        message: '工作台界面意外关闭，是否重新加载？',
        buttons: ['重新加载', '稍后'],
        cancelId: 1,
      }) === 0
    )
      window.webContents.reload();
  });

  // Open http/https links safely in the OS default browser; block arbitrary protocols
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  window.on('closed', () => {
    if (mainWindow === window) {
      mainWindow = null;
      alerts.clear();
    }
  });

  window.webContents.on('will-navigate', guardNavigation);
  window.webContents.on('will-redirect', guardNavigation);

  await loadWorkspace(window);
}

async function loadWorkspace(window: BrowserWindow) {
  const targetUrl = await ensureAppUrl();
  if (window.isDestroyed() || isQuitting) return;
  allowedAppOrigin = new URL(targetUrl).origin;
  await window.loadURL(targetUrl);

  if (process.env.AGENT_OFFICE_OPEN_DEVTOOLS === '1') {
    window.webContents.openDevTools({ mode: 'detach' });
  }
}

function reportStartupFailure(err: unknown) {
  if (isQuitting) return;
  const msg = err instanceof Error ? err.message : String(err);
  dialog.showErrorBox('Agent Office 启动失败', msg);
  app.quit();
}

async function openWindowOrExit() {
  if (!mainWindow && !isQuitting) {
    await createMainWindow().catch(reportStartupFailure);
  }
}

// Ensure single desktop instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', restoreWindow);

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.agentoffice.desktop');
    registerSecurityPolicies();
    registerIpcHandlers();
    await openWindowOrExit();
  });

  app.on('activate', restoreWindow);

  app.on('before-quit', (event) => {
    if (stoppingServer || (!isQuitting && !confirmQuit())) {
      event.preventDefault();
      return;
    }
    isQuitting = true;
    alerts.clear();
    destroyTray();
    if (serverProcess) {
      event.preventDefault();
      stoppingServer = true;
      void stopEmbeddedServer().finally(() => {
        stoppingServer = false;
        app.quit();
      });
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
