import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { test, expect, button, openOffice } from './office.mjs';

async function capture(page, name) {
  if (process.env.AGENT_OFFICE_SCREENSHOTS !== '1') return;
  const dir = resolve('docs/images');
  mkdirSync(dir, { recursive: true });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      Array.from(document.images, (img) => img.decode().catch(() => {})),
    );
  });
  await page.screenshot({
    path: join(dir, name + '.png'),
    animations: 'disabled',
  });
}

test('read-only preview switches views and leaves the database untouched', async ({
  page,
  office,
}) => {
  await openOffice(page, office);
  const rooms = await office.api('/rooms');
  await button(page, '预览').click();
  await expect(button(page, '退出预览').first()).toBeVisible();
  await expect(button(page, '新建工作区').first()).toBeDisabled();
  const views = page.getByRole('group', { name: '视图切换' });
  await button(views, '2D 办公室').click();
  await expect(page.getByPlaceholder(/只读预览/)).toBeDisabled();
  await expect(page.getByLabel(/2\.5D 办公区/)).toBeVisible();
  await capture(page, 'office');
  await button(views, '大楼总览').click();
  await expect(page.getByText(/进入办公区/).first()).toBeVisible();
  await capture(page, 'building');
  await button(views, '工作台').click();
  await capture(page, 'workbench');
  await button(page, '退出预览').first().click();
  await expect(button(page, '新建工作区').first()).toBeEnabled();
  expect(await office.api('/rooms')).toEqual(rooms);
});

test('create a Claude workspace in the UI and send a task from the composer', async ({
  page,
  office,
}) => {
  await openOffice(page, office);
  await button(page, '新建工作区').first().click();
  const dialog = page.getByRole('dialog', { name: '新建工作区' });
  await dialog.getByLabel('工作区名称').fill('交互测试');
  await dialog.getByLabel('文件夹绝对路径').fill(office.folderPath);
  await dialog.getByLabel('主管执行引擎').selectOption('claude');
  await dialog.getByLabel(/主管模型/).selectOption('sonnet');
  await button(dialog, '创建工作区').click();
  await expect(dialog).toBeHidden();
  const room = (await office.api('/rooms')).find((r) => r.name === '交互测试');
  expect(room.agents.find((a) => a.id === room.leadAgentId)).toMatchObject({
    provider: 'claude',
    model: 'sonnet',
  });
  const composer = page.getByRole('textbox', { name: '给主管的任务' });
  await composer.fill('请简短介绍一下自己');
  await composer.press('Enter');
  await expect(page.getByText('测试回复 · claude').first()).toBeVisible();
  await expect
    .poll(async () => (await office.tasks(room)).map((t) => t.status))
    .toEqual(['completed']);
});

test('a private background alert opens the right approval and clears the badge', async ({
  office,
  page,
}) => {
  const room = await office.createRoom();
  await page.addInitScript(() => {
    document.hasFocus = () => false;
    window.alerts = [];
    window.Notification = class {
      static permission = 'granted';
      constructor(title, options) {
        this.title = title;
        this.body = options.body;
        window.alerts.push(this);
      }
      close() {
        this.closed = true;
      }
    };
  });
  await openOffice(page, office);
  const task = await office.dispatch(room, '等待审批 · 私密任务');
  await expect(page).toHaveTitle(/^\(1\)/);
  await expect.poll(() => page.evaluate(() => window.alerts.length)).toBe(1);
  const body = await page.evaluate(() => window.alerts[0].body);
  expect(body).toMatch(/审批|确认/);
  expect(body).not.toMatch(/私密|演示操作/);
  await page.evaluate(() => window.alerts[0].onclick());
  const inbox = page.getByRole('dialog', { name: '待我处理' });
  await expect(inbox.getByText('确认演示操作？')).toBeVisible();
  await inbox.getByRole('textbox').fill('仅批准这一次');
  await button(inbox, '批准').click();
  await expect(inbox.getByText('暂无待处理事项')).toBeVisible();
  await expect(page).not.toHaveTitle(/^\(1\)/);
  await expect
    .poll(async () => (await office.task(task)).status)
    .toBe('completed');
  expect((await office.task(task)).summary).toContain('已收到批准');
});

test('server restart restores the queue but requires a click for started work', async ({
  office,
  page,
}) => {
  const room = await office.createRoom();
  const first = await office.dispatch(room, '等待审批 · 请核对进度');
  await expect
    .poll(async () => (await office.task(first)).status)
    .toBe('waiting_approval');
  const second = await office.dispatch(room, '第二项排队任务');
  expect(second.status).toBe('queued');
  await office.stop();
  await office.start();
  await openOffice(page, office);
  await expect
    .poll(async () => (await office.task(second)).status)
    .toBe('completed');
  const interrupted = await office.task(first);
  expect(interrupted).toMatchObject({
    status: 'interrupted',
    sessionId: 'local-' + first.id,
  });
  const approvals = await office.api('/rooms/' + room.id + '/approvals');
  expect(approvals.map((a) => a.status)).toEqual(['rejected']);
  await button(page, /待我处理.*1/).click();
  await button(
    page.getByRole('dialog', { name: '待我处理' }),
    /请核对进度/,
  ).click();
  await button(page, '继续执行').click();
  await expect(button(page, '继续执行')).toHaveCount(0);
  await expect
    .poll(async () => (await office.task(first)).status)
    .toBe('completed');
  expect(await office.task(first)).toMatchObject({
    sessionId: interrupted.sessionId,
    summary: '已核对原会话并续办',
  });
  expect(await office.tasks(room)).toHaveLength(2);
  await expect(page).not.toHaveTitle(/^\(1\)/);
});

test('failure acknowledgements and notification preferences survive a reload', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  await openOffice(page, office);
  await office.dispatch(room, '模拟错误 · 仅测试');
  await button(page, /待我处理.*1/).click();
  const inbox = page.getByRole('dialog');
  await button(inbox, '标为已读').click();
  await button(inbox, '通知设置').click();
  await inbox.getByLabel('定时免打扰').check();
  await inbox.getByLabel('免打扰开始时间').fill('22:15');
  await page.reload();
  await button(page, '待我处理').click();
  await expect(inbox.getByText('暂无待处理事项')).toBeVisible();
  await button(inbox, '通知设置').click();
  await expect(inbox.getByLabel('免打扰开始时间')).toHaveValue('22:15');
});

test('reviewed worktree changes reach the project only through an explicit merge', async ({
  page,
  office,
}) => {
  office.git();
  const room = await office.createRoom();
  const agents = '/rooms/' + room.id + '/agents';
  const worker = await office.api(agents, {
    name: '开发',
    title: '工程师',
    provider: 'codex',
    model: 'gpt-6.2-astra',
  });
  await office.api(agents, {
    name: '独立复查',
    title: '质量复查员',
    provider: 'codex',
    model: 'gpt-6.2-sol',
  });
  const task = await office.dispatch(room, '修改示例文件', worker.id, {
    isolateWorktree: true,
  });
  await expect
    .poll(async () => (await office.task(task)).review?.status, {
      timeout: 18000,
    })
    .toBe('passed');
  const original = () =>
    readFileSync(join(office.folderPath, 'example.txt'), 'utf8').trim();
  expect(original()).toBe('before');
  await openOffice(page, office);
  await button(page, /修改示例文件/)
    .first()
    .click();
  page.on('dialog', async (d) => {
    await d.accept();
  });
  await button(page, /合并到主目录/)
    .first()
    .click();
  await expect.poll(original).toBe('after');
  await expect
    .poll(async () => !!(await office.task(task)).mergedAt)
    .toBe(true);
});

test('changing a worktree branch prevents resumption until the original branch is restored', async ({
  page,
  office,
}) => {
  office.git();
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '开发专员',
    provider: 'codex',
    model: 'test',
  });
  const task = await office.dispatch(
    room,
    '等待审批 · 保留隔离修改',
    worker.id,
    { isolateWorktree: true },
  );
  await expect
    .poll(async () => (await office.task(task)).status)
    .toBe('waiting_approval');
  const before = await office.task(task);
  const folder = realpathSync(before.worktreePath);
  expect(
    folder.startsWith(
      realpathSync(join(office.folderPath, '.agent-office', 'worktrees')),
    ),
  ).toBe(true);
  writeFileSync(join(folder, 'example.txt'), 'uncommitted\n');
  await office.stop();
  const git = (...args) =>
    execFileSync('git', args, { cwd: folder, windowsHide: true });
  git('switch', '-q', '-c', 'other-test-branch');
  await office.start();
  await openOffice(page, office);
  await button(page, /待我处理.*1/).click();
  await button(
    page.getByRole('dialog', { name: '待我处理' }),
    /保留隔离修改/,
  ).click();
  await button(page, '继续执行').click();
  await expect(
    page.getByRole('alert').filter({ hasText: /已切换分支/ }),
  ).toBeVisible();
  expect((await office.task(task)).status).toBe('interrupted');
  git('switch', '-q', before.worktreeBranch);
  await button(page, '继续执行').click();
  await expect
    .poll(async () => (await office.task(task)).status)
    .toBe('completed');
  const after = await office.task(task);
  expect(after.sessionId).toBe(before.sessionId);
  expect(realpathSync(after.worktreePath)).toBe(folder);
  expect(readFileSync(join(folder, 'example.txt'), 'utf8').trim()).toBe(
    'uncommitted',
  );
  expect(
    readFileSync(join(office.folderPath, 'example.txt'), 'utf8').trim(),
  ).toBe('before');
});

test('collaboration defaults to auto and persists an explicit choice for the active workspace', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  for (const name of ['文案', '设计'])
    await office.api('/rooms/' + room.id + '/agents', {
      name,
      provider: 'codex',
    });
  await openOffice(page, office);
  await button(page, '协作方式：自动模式').click();
  const options = page.getByRole('menuitemradio');
  await expect(options).toHaveCount(8);
  await options.filter({ hasText: '蜂巢协作' }).click();
  await expect(button(page, '协作方式：蜂巢协作')).toBeVisible();
  await page.reload();
  await button(page, '协作方式：蜂巢协作').click();
  await options.filter({ hasText: '自动模式' }).click();
  await expect(button(page, '协作方式：自动模式')).toBeVisible();
});
