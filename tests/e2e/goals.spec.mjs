import { once } from 'node:events';
import { createConnection } from 'node:net';
import { test, expect, button, openOffice } from './office.mjs';

const search = (page) =>
  page.getByRole('searchbox', { name: '筛选目标、成员或工作区' });
const sidebar = (page) => page.getByRole('region', { name: '目标列表' });
const goal = (page, title) =>
  sidebar(page).getByRole('button', { name: new RegExp(title) });
const transcript = (page) => page.getByLabel('目标对话', { exact: true });
const composer = (page) =>
  page.getByRole('textbox', { name: /给主管的任务|给 .* 的指令/ });
const openRoom = (page) => button(page, /示例项目 .*4F/).click();

test('a fresh goal keeps the old draft, opens on acceptance and can be reopened from the reply', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '前端专员',
    provider: 'codex',
    model: 'test',
  });
  await office.dispatch(room, '一条不相关的旧记录', room.leadAgentId, {
    async: false,
  });
  await openOffice(page, office);
  await openRoom(page);
  await composer(page).fill('普通对话中的草稿');
  await button(page, '新目标').click();
  await expect(
    page.getByRole('heading', { name: '这次要完成什么？' }),
  ).toBeVisible();
  await expect(page.getByLabel('最近对话', { exact: true })).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await composer(page).press('ArrowUp');
  await expect(composer(page)).toHaveValue('');
  await composer(page).fill('@前端专员 核对窄屏的目标标题');
  await button(page, '返回全部对话').click();
  await expect(composer(page)).toHaveValue('普通对话中的草稿');
  await button(page, '新目标').click();
  await expect(composer(page)).toHaveValue('@前端专员 核对窄屏的目标标题');
  const posted = page.waitForRequest((r) =>
    r.url().endsWith('/agents/' + worker.id + '/dispatch'),
  );
  await composer(page).press('Enter');
  expect((await posted).postDataJSON()).toMatchObject({
    newGoal: true,
    routeMode: 'pass_through',
  });
  await expect(transcript(page)).toContainText('测试回复 · codex');
  await expect(transcript(page)).not.toContainText('一条不相关的旧记录');
  await expect(goal(page, '核对窄屏的目标标题')).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(button(page, '发给：前端专员')).toBeVisible();
  await button(page, '返回全部对话').click();
  await button(page, '追问').first().click();
  await expect(composer(page)).toBeFocused();
  await expect(transcript(page)).toContainText('核对窄屏的目标标题');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(button(page, '返回全部对话')).toBeVisible();
  await expect(composer(page)).toBeInViewport();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await button(page, '返回全部对话').click();
  await expect(button(page, '追问').first()).toBeVisible();
});

test('a removed recipient cannot redirect a draft to another member', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  const path = '/rooms/' + room.id + '/agents';
  const worker = await office.api(path, {
    name: '临时成员',
    provider: 'codex',
    model: 'test',
  });
  await openOffice(page, office);
  await openRoom(page);
  await button(page, '新目标').click();
  await button(page, /^发给：/).click();
  await page.getByRole('menuitem', { name: /^临时成员/ }).click();
  await composer(page).fill('只发给原成员');
  const deleted = await page.request.delete(
    office.url + '/api' + path + '/' + worker.id,
    { headers: { 'X-Agent-Office-Token': office.token } },
  );
  expect(deleted.ok()).toBe(true);
  await expect(button(page, '发给：未选择成员')).toBeVisible();
  await composer(page).press('Enter');
  await expect(page.getByText(/原收件人已离开工作区/).first()).toBeVisible();
  await expect(composer(page)).toHaveValue('只发给原成员');
  expect(await office.tasks(room)).toEqual([]);
});

test('filter, continue with another recipient and revisit a goal after restart', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '前端专员',
    provider: 'codex',
    model: 'test',
  });
  const first = await office.dispatch(
    room,
    '梳理新成员邀请流程',
    room.leadAgentId,
    { async: false },
  );
  await office.dispatch(room, '独立的登录问题', room.leadAgentId, {
    async: false,
  });
  await openOffice(page, office);
  await search(page).fill('邀请');
  await goal(page, '梳理新成员邀请流程').click();
  await expect(button(page, '返回全部对话')).toBeVisible();
  await expect(transcript(page)).toContainText('梳理新成员邀请流程');
  await expect(transcript(page)).not.toContainText('独立的登录问题');
  await expect(transcript(page)).not.toContainText('undefined{');
  await search(page).fill('');
  await composer(page).fill('@前端专员 再核对一次表单文案');
  await composer(page).press('Enter');
  await expect(transcript(page)).toContainText('再核对一次表单文案');
  await expect(transcript(page)).toContainText('测试回复 · codex');
  await expect(goal(page, '梳理新成员邀请流程')).toContainText('2 轮');
  await expect(goal(page, '再核对一次表单文案')).toHaveCount(0);
  await composer(page).press('ArrowUp');
  await expect(composer(page)).toHaveValue('再核对一次表单文案');
  await composer(page).press('ArrowUp');
  await expect(composer(page)).toHaveValue('梳理新成员邀请流程');
  await composer(page).press('ArrowUp');
  await expect(composer(page)).toHaveValue('梳理新成员邀请流程');
  await composer(page).fill('');
  const [reply] = await office.tasks(room);
  expect(reply).toMatchObject({
    goalId: first.id,
    agentId: worker.id,
    routeMode: 'pass_through',
    prompt: '再核对一次表单文案',
  });
  expect(reply.parentTaskId).toBeUndefined();
  await expect
    .poll(async () => (await office.task(reply)).status)
    .toBe('completed');
  await button(page, '返回全部对话').click();
  await expect(page.getByLabel('最近对话', { exact: true })).toContainText(
    '独立的登录问题',
  );
  // Chromium may leave a speculative connection with no HTTP request when
  // the desktop restarts. Its presence must not block graceful shutdown.
  const idle = createConnection(Number(new URL(office.url).port), '127.0.0.1');
  try {
    await once(idle, 'connect');
    await office.api('/health?fast=1');
    await office.stop();
    expect(await office.done).toEqual([0, null]);
  } finally {
    idle.destroy();
  }
  await office.start();
  await openOffice(page, office);
  await search(page).fill('表单文案');
  await goal(page, '梳理新成员邀请流程').click();
  await expect(transcript(page)).toContainText('测试回复 · codex');
  await expect(transcript(page)).not.toContainText('独立的登录问题');
  await expect(goal(page, '梳理新成员邀请流程')).toContainText('2 轮');
});

test('reading one goal acknowledges its own participants but leaves unrelated results unread', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  const worker = await office.api('/rooms/' + room.id + '/agents', {
    name: '前端专员',
    provider: 'codex',
    model: 'test',
  });
  const first = await office.dispatch(room, '邀请目标', room.leadAgentId, {
    async: false,
  });
  await openOffice(page, office);
  await goal(page, '邀请目标').click();
  await office.dispatch(room, '核对邀请页', worker.id, {
    goalId: first.id,
    async: false,
  });
  await expect(transcript(page)).toContainText('测试回复 · codex');
  const dot = page.getByRole('img', { name: '有新完成的任务' });
  await expect(dot).toHaveCount(0);
  await office.dispatch(room, '另一个页面', worker.id, { async: false });
  await expect(goal(page, '另一个页面')).toHaveAccessibleName(/有新完成的任务/);
  await expect(goal(page, '邀请目标')).not.toHaveAccessibleName(
    /有新完成的任务/,
  );
  await button(page, '新目标').click();
  await expect(goal(page, '另一个页面')).toHaveAccessibleName(/有新完成的任务/);
  await goal(page, '另一个页面').click();
  await expect(transcript(page)).toContainText('另一个页面');
  await expect(dot).toHaveCount(0);
  await button(page, '新目标').click();
  await expect(dot).toHaveCount(0);
});

async function holdDispatch(page) {
  const ready = Promise.withResolvers();
  const gate = Promise.withResolvers();
  await page.route(
    '**/agents/*/dispatch',
    async (route) => {
      ready.resolve();
      await gate.promise;
      await route.continue();
    },
    { times: 1 },
  );
  return { request: ready.promise, release: gate.resolve };
}

test('accepting a new goal after navigation does not pull the user away from an existing goal', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  await office.dispatch(room, '当前迭代计划', room.leadAgentId, {
    async: false,
  });
  await openOffice(page, office);
  await openRoom(page);
  await button(page, '新目标').click();
  await composer(page).fill('并行整理测试清单');
  const { request, release } = await holdDispatch(page);
  try {
    await composer(page).press('Enter');
    await request;
    await goal(page, '当前迭代计划').click();
    await composer(page).fill('稍后确认迭代日期');
  } finally {
    release();
  }
  await expect(goal(page, '并行整理测试清单')).toBeVisible();
  await expect(goal(page, '当前迭代计划')).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(composer(page)).toHaveValue('稍后确认迭代日期');
  await expect(transcript(page)).not.toContainText('并行整理测试清单');
  await button(page, '新目标').click();
  await expect(composer(page)).toHaveValue('');
});

test('member, goal and recipient drafts are separate, including after a late dispatch response', async ({
  page,
  office,
}) => {
  const room = await office.createRoom();
  await office.api('/rooms/' + room.id + '/agents', {
    name: '前端专员',
    provider: 'codex',
    model: 'test',
  });
  await office.dispatch(room, '整理需求', room.leadAgentId, { async: false });
  await office.dispatch(room, '核对排期', room.leadAgentId, { async: false });
  await openOffice(page, office);
  await openRoom(page);
  await composer(page).fill('普通草稿');
  await goal(page, '整理需求').click();
  await expect(composer(page)).toHaveValue('');
  await button(page, /^发给：/).click();
  await page.getByRole('menuitem', { name: /^前端专员/ }).click();
  await composer(page).fill('需求的草稿');
  await goal(page, '核对排期').click();
  await expect(composer(page)).toHaveValue('');
  await expect(button(page, '发给：主管')).toBeVisible();
  await composer(page).fill('排期的草稿');
  await goal(page, '整理需求').click();
  await expect(composer(page)).toHaveValue('需求的草稿');
  await expect(button(page, '发给：前端专员')).toBeVisible();

  const { request, release } = await holdDispatch(page);
  try {
    await composer(page).press('Enter');
    await request;
    await goal(page, '核对排期').click();
    await expect(composer(page)).toHaveValue('排期的草稿');
  } finally {
    release();
  }
  await expect.poll(async () => (await office.tasks(room)).length).toBe(3);
  await expect(composer(page)).toHaveValue('排期的草稿');
  await goal(page, '整理需求').click();
  await expect(composer(page)).toHaveValue('');
  await button(page, '返回全部对话').click();
  await expect(composer(page)).toHaveValue('普通草稿');
});

test('goal search reaches beyond the snapshot without mixing older results or preview data', async ({
  page,
  office,
}) => {
  test.setTimeout(90000);
  const room = await office.createRoom();
  const first = await office.dispatch(room, '早期文档设计', room.leadAgentId, {
    async: false,
  });
  for (let i = 0; i < 52; i++)
    await office.dispatch(room, '后续条目 ' + i, room.leadAgentId, {
      async: false,
    });
  expect(
    (await office.api('/snapshot')).tasks.some((t) => t.id === first.id),
  ).toBe(false);
  await openOffice(page, office);
  await openRoom(page);
  await button(page, '加载更早的目标').click();
  await button(page, /更多目标/).click();
  await expect(goal(page, '早期文档设计')).toBeVisible();
  await search(page).fill('后续条目');
  await search(page).fill('早期文档');
  await goal(page, '早期文档设计').click();
  await expect(transcript(page)).toContainText('早期文档设计');
  await expect(transcript(page)).not.toContainText('后续条目');
  await expect(transcript(page)).toContainText('测试回复 · claude');
  // Finish the live query before measuring the preview. Clearing the search
  // intentionally restores the first page of real goals.
  const cleared = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/goals' && url.searchParams.get('q') === '';
  });
  await search(page).fill('');
  await cleared;
  await expect(goal(page, '早期文档设计')).toHaveAttribute(
    'aria-current',
    'page',
  );
  const reads = [];
  page.on('request', (r) => {
    if (/\/api\/goals\?|\/api\/rooms\/[^/]+\/goals\//.test(r.url()))
      reads.push(r.url());
  });
  await button(page, '预览').first().click();
  await expect(button(page, '退出预览').first()).toBeVisible();
  await search(page).fill('早期文档');
  await expect(goal(page, '早期文档设计')).toHaveCount(0);
  await search(page).fill('');
  await sidebar(page).first().getByRole('button').first().click();
  await expect(transcript(page)).toBeVisible();
  await expect(page.getByPlaceholder(/只读预览/)).toBeDisabled();
  expect(reads).toEqual([]);
});
