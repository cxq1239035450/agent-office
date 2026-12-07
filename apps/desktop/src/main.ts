import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  shell,
  type IpcMainInvokeEvent,
} from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

let mainWindow: BrowserWindow | null = null;
let serverProcess: ChildProcess | null = null;
let trustedOrigin: string | null = null;
let isQuitting = false;

interface ServerReadyMessage {
  type?: string;
  port?: number;
  url?: string;
}

function resolveBundleDir(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'app-bundle');
  }
  return resolve(__dirname, '..', 'app-bundle');
}

function resolveIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [
        join(__dirname, '..', 'resources', 'icon.ico'),
        join(__dirname, '..', 'resources', 'icon.png'),
      ]
    : [
        resolve(__dirname, '..', 'resources', 'icon.ico'),
        resolve(__dirname, '..', 'resources', 'icon.png'),
      ];
  return candidates.find((p) => existsSync(p));
}

async function isHttpAlive(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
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
      const data = msg as ServerReadyMessage;
      if (data?.type === 'agent-office:listening' && data.url && !settled) {
        settled = true;
        clearTimeout(timeout);
        resolveUrl(data.url);
      }
    });

    child.on('exit', (code, signal) => {
      serverProcess = null;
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

async function ensureAppUrl(): Promise<string> {
  const devUrl = process.env.AGENT_OFFICE_DEV_URL?.trim();
  if (devUrl) {
    // In dev mode, Vite proxies /api -> 127.0.0.1:3001; start local server if not already running.
    const serverAlive = await isHttpAlive('http://127.0.0.1:3001/api/health?fast=1');
    if (!serverAlive) {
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

function stopEmbeddedServer(): Promise<void> {
  const proc = serverProcess;
  serverProcess = null;
  if (!proc || proc.killed) return Promise.resolve();

  return new Promise((done) => {
    const forceTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      done();
    }, 2200);

    proc.once('exit', () => {
      clearTimeout(forceTimer);
      done();
    });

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

function isTrustedIpcSender(event: IpcMainInvokeEvent): boolean {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    return false;
  }
  const frameUrl = event.senderFrame?.url;
  if (trustedOrigin && frameUrl) {
    try {
      return new URL(frameUrl).origin === trustedOrigin;
    } catch {
      return false;
    }
  }
  return true;
}

function registerIpcHandlers(): void {
  ipcMain.handle('desktop:meta', (event) => {
    if (!isTrustedIpcSender(event)) {
      throw new Error('Untrusted IPC sender');
    }
    return {
      isDesktop: true,
      platform: process.platform,
      version: app.getVersion(),
      userDataDir: app.getPath('userData'),
    };
  });

  ipcMain.handle('desktop:pick-directory', async (event) => {
    if (!isTrustedIpcSender(event)) return null;
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
          title: '选择工作区本地文件夹',
          buttonLabel: '选择文件夹',
          properties: ['openDirectory', 'createDirectory'],
        })
      : await dialog.showOpenDialog({
          title: '选择工作区本地文件夹',
          buttonLabel: '选择文件夹',
          properties: ['openDirectory', 'createDirectory'],
        });
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  });

  ipcMain.handle('desktop:open-path', async (event, targetPath: unknown) => {
    if (!isTrustedIpcSender(event)) return false;
    if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
    const resolvedPath = resolve(targetPath.trim());
    try {
      if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
    const errMsg = await shell.openPath(resolvedPath);
    return errMsg === '';
  });

  ipcMain.handle('desktop:open-external', async (event, rawUrl: unknown) => {
    if (!isTrustedIpcSender(event)) return false;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    const trimmed = rawUrl.trim();
    if (!/^https?:\/\//i.test(trimmed)) return false;
    await shell.openExternal(trimmed);
    return true;
  });
}

async function createMainWindow(): Promise<void> {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
  }

  mainWindow = new BrowserWindow({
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
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  // Open http/https links safely in the OS default browser; block arbitrary protocols
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    trustedOrigin = null;
  });

  const targetUrl = await ensureAppUrl();
  const allowedOrigin = new URL(targetUrl).origin;
  trustedOrigin = allowedOrigin;

  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      if (new URL(navigationUrl).origin !== allowedOrigin) {
        event.preventDefault();
        if (/^https?:\/\//i.test(navigationUrl)) {
          void shell.openExternal(navigationUrl);
        }
      }
    } catch {
      event.preventDefault();
    }
  });

  await mainWindow.loadURL(targetUrl);

  if (process.env.AGENT_OFFICE_OPEN_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

// Ensure single desktop instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.agentoffice.desktop');
    registerIpcHandlers();
    try {
      await createMainWindow();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      dialog.showErrorBox('Agent Office 启动失败', msg);
      await stopEmbeddedServer();
      app.quit();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });

  app.on('before-quit', (event) => {
    if (!isQuitting && serverProcess) {
      isQuitting = true;
      event.preventDefault();
      void stopEmbeddedServer().finally(() => {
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
