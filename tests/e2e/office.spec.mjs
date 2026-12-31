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
  await button(page, '2D 办公室').click();
  await expect(page.getByPlaceholder(/只读预览/)).toBeDisabled();
  await expect(page.getByLabel(/2\.5D 办公区/)).toBeVisible();
  await capture(page, 'office');
  await button(page, 'Agent Office · 大楼总览').click();
  await expect(page.getByText(/进入办公区/).first()).toBeVisible();
  await capture(page, 'building');
  await button(page, '2D 办公室').click();
  await button(page, '返回工作台').click();
  await button(page, /优化首页工作台布局/)
    .first()
    .click();
  const thread = page.getByLabel('目标对话', { exact: true });
  await expect(thread).toContainText('蜂巢协作');
  await expect(thread).toContainText('校验接口契约与构建资源同步');
  await expect(button(page, '新目标').first()).toBeDisabled();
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

test('the composer sends directly to a specialist and keeps the goal in the sidebar', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '开发专员',
    title: '工程师',
    provider: 'codex',
    model: 'test',
  });
  await openOffice(page, office);
  await button(page, /示例项目 .*4F/).click();
  await page.getByRole('button', { name: /^发给：/ }).click();
  await page.getByRole('menuitem', { name: /^开发专员/ }).click();
  const composer = page.getByRole('textbox', { name: '给 开发专员 的指令' });
  await composer.fill('直接完成这个小目标');
  await composer.press('Enter');
  await expect(page.getByText('测试回复 · codex').first()).toBeVisible();
  await expect
    .poll(async () => (await office.task((await office.tasks(room))[0])).status)
    .toBe('completed');
  const [task] = await office.tasks(room);
  expect(task).toMatchObject({
    agentId: worker.id,
    routeMode: 'pass_through',
    prompt: '直接完成这个小目标',
  });
  expect(task.isolateWorktree).not.toBe(false);
  await expect(
    page.getByRole('region', { name: '目标列表' }).getByText('@开发专员'),
  ).toBeVisible();
  await button(page, '让主管汇总').click();
  await expect
    .poll(async () =>
      (await office.tasks(room)).some(
        (item) =>
          item.agentId === room.leadAgentId && item.parentTaskId === task.id,
      ),
    )
    .toBe(true);
});

test('everyone previews the whole team and dispatches a hive goal to the lead', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  for (const [name, provider] of [
    ['开发专员', 'codex'],
    ['备用专员', 'factory'],
  ]) {
    await office.api('/rooms/' + room.id + '/agents', {
      name,
      provider,
      model: 'test',
    });
  }
  await openOffice(page, office);
  await button(page, /示例项目 .*4F/).click();
  await page.getByRole('button', { name: /^发给：/ }).click();
  await page.getByRole('menuitem', { name: /^全员 / }).click();
  const composer = page.getByRole('textbox', { name: '给主管的任务' });
  await composer.fill('全员一起评估这个方案');
  await expect(page.getByText('开发专员、备用专员').first()).toBeVisible();
  await expect(
    page.getByText(/Codex CLI 1 位、Factory CLI 1 位/),
  ).toBeVisible();
  await composer.press('Enter');
  await expect
    .poll(
      async () =>
        (await office.tasks(room)).find(
          (item) => item.prompt === '全员一起评估这个方案',
        )?.status,
    )
    .toBe('completed');
  const task = (await office.tasks(room)).find(
    (item) => item.prompt === '全员一起评估这个方案',
  );
  expect(task).toMatchObject({
    agentId: room.leadAgentId,
    routeMode: 'router',
    prompt: '全员一起评估这个方案',
  });
  expect(task.collaboration).toMatchObject({ mode: 'hive' });
  expect(task.collaboration.memberIds).toHaveLength(2);
});

test('an @member prefix overrides the selected recipient for one message', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '开发专员',
    provider: 'codex',
    model: 'test',
  });
  await openOffice(page, office);
  await button(page, /示例项目 .*4F/).click();
  const composer = page.getByRole('textbox', { name: '给主管的任务' });
  await composer.fill('@开发专员 请直接回复');
  await composer.press('Enter');
  await expect(page.getByText('测试回复 · codex').first()).toBeVisible();
  const [task] = await office.tasks(room);
  expect(task).toMatchObject({
    agentId: worker.id,
    routeMode: 'pass_through',
    prompt: '请直接回复',
  });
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

test('line and file comments return a reviewed diff to the original worker', async ({
  page,
  office,
}) => {
  office.git();
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '开发',
    title: '工程师',
    provider: 'codex',
    model: 'test',
  });
  await office.api('/rooms/' + room.id + '/agents', {
    name: '独立复查',
    title: '质量复查员',
    provider: 'claude',
    model: 'sonnet',
  });
  const task = await office.dispatch(room, '修改示例文件', worker.id, {
    isolateWorktree: true,
  });
  await expect
    .poll(async () => (await office.task(task)).review?.status, {
      timeout: 18000,
    })
    .toBe('passed');
  await openOffice(page, office);
  await button(page, /修改示例文件/)
    .first()
    .click();
  await button(page, '查看改动').click();
  const diff = page.getByRole('dialog', { name: /隔离分支变更预览/ });
  await button(diff, '批注 example.txt 第 1 行').last().click();
  await diff.getByRole('textbox', { name: '批注内容' }).fill('请补充第二行');
  await button(diff, '保存批注').click();
  await button(diff, '文件批注').click();
  await diff.getByRole('textbox', { name: '批注内容' }).fill('保持文件名不变');
  await button(diff, '保存批注').click();
  await button(diff, '发回修改（2 条批注）').click();
  await expect
    .poll(async () => {
      const tasks = await office.tasks(room);
      return tasks.find((item) => item.reworkOf === task.id)?.prompt;
    })
    .toContain('用户批注（example.txt 第 1 行）：请补充第二行');
  const rework = (await office.tasks(room)).find(
    (item) => item.reworkOf === task.id,
  );
  expect(rework.prompt).toContain('用户批注（example.txt）：保持文件名不变');
  expect(rework.agentId).toBe(worker.id);
  await expect(diff.getByText(/已把批注发回 开发 返工/)).toBeVisible();
});

test('a network failure can be reassigned to a different engine from the goal', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '开发专员',
    provider: 'codex',
    model: 'test',
  });
  const backup = await office.api('/rooms/' + room.id + '/agents', {
    name: '备用专员',
    provider: 'factory',
    model: 'test',
  });
  const task = await office.dispatch(room, '模拟网络错误', worker.id);
  await expect
    .poll(async () => (await office.task(task)).engineFailure?.kind)
    .toBe('network');
  await openOffice(page, office);
  await button(page, /模拟网络错误/)
    .first()
    .click();
  await button(page, '改派给 备用专员（Factory CLI）').click();
  await expect
    .poll(async () => {
      const tasks = await office.tasks(room);
      const original = tasks.find((item) => item.id === task.id);
      return tasks.find(
        (item) => item.id === original?.engineFailure?.reassignedTo,
      )?.agentId;
    })
    .toBe(backup.id);
  await expect
    .poll(async () => {
      const tasks = await office.tasks(room);
      const original = tasks.find((item) => item.id === task.id);
      return tasks.find(
        (item) => item.id === original?.engineFailure?.reassignedTo,
      )?.status;
    })
    .toBe('completed');
  await expect(page.getByText('已改派').first()).toBeVisible();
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
