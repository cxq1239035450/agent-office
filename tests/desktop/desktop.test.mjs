import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';

const require = createRequire(import.meta.url);
const packaged = process.env.AGENT_OFFICE_TEST_EXECUTABLE;
const executablePath =
  packaged || require('../../apps/desktop/node_modules/electron');

test(
  'embedded desktop, isolated profile, notifications, badges and click-through',
  { timeout: 65000 },
  async (t) => {
    const profile = mkdtempSync(join(tmpdir(), 'agent-office-desktop-test-'));
    let application;
    t.after(async () => {
      try {
        await application?.close();
      } finally {
        rmSync(profile, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 300,
        });
      }
    });
    const env = { ...process.env, AGENT_OFFICE_LAN: '0' };
    for (const name of [
      'ELECTRON_RUN_AS_NODE',
      'AGENT_OFFICE_DEV_URL',
      'AGENT_OFFICE_SERVER_URL',
      'AGENT_OFFICE_OPEN_DEVTOOLS',
      'AGENT_OFFICE_SESSION_TOKEN',
      'AGENT_OFFICE_DATA_DIR',
    ])
      delete env[name];
    application = await electron.launch({
      executablePath,
      env,
      args: [
        '--user-data-dir=' + profile,
        // The unpacked runner copy has no setuid Chromium helper. This flag
        // belongs to the isolated Xvfb test process only, never to the app.
        ...(process.platform === 'linux' && process.env.GITHUB_ACTIONS
          ? ['--no-sandbox']
          : []),
        ...(packaged ? [] : [resolve('apps/desktop')]),
      ],
      timeout: 30000,
    });
    const page = await application.firstWindow();
    await expect(
      page.getByRole('button', { name: '新建工作区', exact: true }).first(),
    ).toBeVisible({ timeout: 20000 });
    const meta = await page.evaluate(() => window.agentOfficeDesktop.getMeta());
    assert.ok(meta?.isDesktop);
    // macOS resolves /var through /private/var. Compare the actual profile directories.
    assert.equal(
      realpathSync.native(meta.userDataDir),
      realpathSync.native(profile),
    );
    assert.match(page.url(), /^http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');

    // Use the embedded UI without contacting any model or submitting a task.
    const button = (name) =>
      page.getByRole('button', { name, exact: true }).first();
    const composer = page.getByRole('textbox', { name: '给主管的任务' });
    await composer.fill('普通成员草稿');
    await button('新目标').click();
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue('');
    await composer.fill('桌面版的独立目标');
    await button('返回全部对话').click();
    await expect(composer).toHaveValue('普通成员草稿');
    await button('新目标').click();
    await expect(composer).toHaveValue('桌面版的独立目标');
    await button('返回全部对话').click();

    // Stub the OS delivery boundary only. Exercise Electron's actual preload,
    // structured clone, IPC origin checks, notification construction and click.
    await application.evaluate(({ app, BrowserWindow, Notification }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const state = (globalThis.__officeTest = {
        focused: true,
        delivered: [],
        badges: [],
      });
      win.isFocused = () => state.focused;
      win.flashFrame = (flag) => {
        state.flashing = flag;
      };
      win.setOverlayIcon = (icon, description) =>
        state.badges.push(icon ? { size: icon.getSize(), description } : null);
      app.setBadgeCount = (count) => {
        state.badges.push(count);
        return true;
      };
      Notification.isSupported = () => true;
      Notification.prototype.show = function () {
        state.delivered.push(this);
      };
    });
    const signal = {
      kind: 'approval',
      roomId: 'demo',
      approvalId: 'demo-approval',
    };
    const notify = (entry) =>
      page.evaluate((value) => window.agentOfficeDesktop.notify(value), entry);
    assert.equal(await notify(signal), false);
    await application.evaluate(() => {
      globalThis.__officeTest.focused = false;
    });
    assert.equal(
      await notify({ ...signal, body: 'must never reach the OS' }),
      false,
    );
    assert.equal(await notify({ ...signal, roomId: '../bad' }), false);
    await page.evaluate(async () => {
      const bridge = window.agentOfficeDesktop;
      await bridge.setAttentionCount(14);
      await bridge.setAttentionCount(-1);
      window.__unsubscribe = bridge.onAlertClick((alert) => {
        window.__received = alert;
      });
    });
    assert.equal(await notify(signal), true);
    const delivery = await application.evaluate(() => {
      const { badges, delivered, flashing } = globalThis.__officeTest;
      const [notice] = delivered;
      notice.emit('click');
      return {
        count: delivered.length,
        title: notice.title,
        body: notice.body,
        badge: badges.at(-1),
        flashing,
      };
    });
    assert.equal(delivery.count, 1);
    assert.equal(delivery.title, 'Agent Office');
    assert.match(delivery.body, /审批|确认/);
    assert.equal(delivery.flashing, true);
    if (process.platform === 'win32')
      assert.deepEqual(delivery.badge, {
        size: { width: 16, height: 16 },
        description: '14 项待处理',
      });
    else assert.equal(delivery.badge, 14);
    await expect
      .poll(() => page.evaluate(() => window.__received))
      .toEqual(signal);
    const prefs = await page.evaluate(async () => {
      window.__unsubscribe();
      const bridge = window.agentOfficeDesktop;
      await bridge.setAttentionCount(0);
      const prefs = await bridge.getAlertPreferences();
      await bridge.saveAlertPreferences({
        ...prefs,
        enabled: false,
        quiet: true,
        from: '21:30',
      });
      return bridge.getAlertPreferences();
    });
    assert.equal(prefs.enabled, false);
    assert.equal(prefs.from, '21:30');
    assert.equal(
      await application.evaluate(() => globalThis.__officeTest.badges.at(-1)),
      process.platform === 'win32' ? null : 0,
    );
  },
);
