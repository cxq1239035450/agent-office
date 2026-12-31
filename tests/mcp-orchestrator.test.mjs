import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mcpRoot = new URL('../packages/orchestrator-mcp/', import.meta.url);
const entry = fileURLToPath(new URL('dist/index.js', mcpRoot));
const sdkRoot = new URL(
  'node_modules/@modelcontextprotocol/sdk/dist/esm/',
  mcpRoot,
);
const { createApiClient, dispatchAndWait, waitForTasksChunked } = await import(
  new URL('dist/api.js', mcpRoot).href
);
const { readOrchestratorEnv } = await import(
  new URL('dist/env.js', mcpRoot).href
);
const { ORCHESTRATOR_MCP_VERSION } = await import(
  new URL('dist/version.js', mcpRoot).href
);

async function startMockBackend(handler) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, url: req.url, body });
      handler(req, res, body, requests.length);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(r)),
  };
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}

async function unusedUrl() {
  const backend = await startMockBackend(() => {});
  await backend.close();
  return backend.url;
}

const baseEnv = () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('AGENT_OFFICE_')) delete env[key];
  }
  return env;
};

test('MCP server version stays in sync with package.json', () => {
  const pkg = JSON.parse(
    readFileSync(new URL('package.json', mcpRoot), 'utf8'),
  );
  assert.equal(ORCHESTRATOR_MCP_VERSION, pkg.version);
});

test('hive checks the whole roster and ownership, returns accepted IDs on partial failure, and never retries a sibling', async (t) => {
  const { Client } = await import(new URL('client/index.js', sdkRoot).href);
  const { StdioClientTransport } = await import(
    new URL('client/stdio.js', sdkRoot).href
  );
  let leadAgentId = 'lead';
  const backend = await startMockBackend((req, res) => {
    if (
      req.method === 'GET' &&
      req.url === '/api/rooms/r1/tasks/parent/delivery'
    ) {
      return sendJson(res, 200, {
        taskId: 'parent',
        settled: 1,
        total: 2,
        assignments: [{ id: 'task-a', effectiveTaskId: 'fixed' }],
      });
    }
    if (req.method === 'GET' && req.url === '/api/rooms/r1') {
      return sendJson(res, 200, {
        id: 'r1',
        leadAgentId,
        agents: ['a', 'b', 'c', 'd'].map((id) => ({ id, roleType: 'worker' })),
      });
    }
    if (req.url === '/api/rooms/r1/agents/a/dispatch')
      return sendJson(res, 201, { task: { id: 'task-a', status: 'running' } });
    if (req.url === '/api/rooms/r1/agents/b/dispatch')
      return sendJson(res, 201, {
        task: { id: 'task-b', status: 'queued' },
        queue: { message: 'busy' },
      });
    if (req.url === '/api/rooms/r1/agents/c/dispatch')
      return sendJson(res, 409, { message: 'conflict' });
    return sendJson(res, 200, {});
  });
  t.after(() => backend.close());
  const client = new Client({ name: 'hive-test', version: '0.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    stderr: 'pipe',
    env: {
      ...baseEnv(),
      AGENT_OFFICE_SERVER_URL: backend.url,
      AGENT_OFFICE_ROOM_ID: 'r1',
      AGENT_OFFICE_AGENT_ID: 'lead',
      AGENT_OFFICE_ROLE: 'lead',
      AGENT_OFFICE_TASK_ID: 'parent',
    },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === 'delegate_batch'));
  const missing = await client.callTool({
    name: 'check_task_status',
    arguments: { view: 'delivery' },
  });
  assert.equal(missing.isError, true);
  assert.equal(backend.requests.length, 0);
  const restored = await client.callTool({
    name: 'check_task_status',
    arguments: { view: 'delivery', taskId: 'parent' },
  });
  assert.deepEqual(JSON.parse(restored.content[0].text), {
    taskId: 'parent',
    settled: 1,
    total: 2,
    assignments: [{ id: 'task-a', effectiveTaskId: 'fixed' }],
  });
  assert.equal(backend.requests[0].method, 'GET');
  const call = (assignments) =>
    client.callTool({
      name: 'delegate_batch',
      arguments: { assignments },
    });
  const first = {
    agentId: 'a',
    instruction: 'design',
    expectedFiles: ['src/a.ts'],
    handoffNotes: 'keep old exports',
    verifyCommand: 'pnpm typecheck',
  };
  const second = {
    agentId: 'b',
    instruction: 'build',
    expectedFiles: ['src/b.ts'],
  };
  const posts = () => backend.requests.filter((r) => r.method === 'POST');
  for (const bad of [
    { ...second, agentId: 'a' },
    { ...second, agentId: 'missing' },
    { ...second, expectedFiles: ['.\\src\\sub\\..\\A.ts'] },
  ]) {
    const result = await call([first, bad]);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /本批未派发/);
  }
  leadAgentId = 'new-lead';
  assert.equal((await call([first, second])).isError, true);
  assert.equal(posts().length, 0);
  leadAgentId = 'lead';
  const partial = await call([
    first,
    second,
    { agentId: 'c', instruction: 'review' },
    { agentId: 'd', instruction: 'docs' },
  ]);
  assert.ok(!partial.isError, partial.content[0].text);
  const receipt = JSON.parse(partial.content[0].text);
  assert.deepEqual(receipt.taskIds, ['task-a', 'task-b']);
  assert.equal(receipt.results[1].queueNotice, 'busy');
  assert.match(receipt.results[2].error, /conflict/);
  assert.match(receipt.results[3].error, /任务 ID/);
  assert.match(receipt.notice, /切勿重复/);
  assert.equal(posts().length, 4);
  const design = posts().find((r) => r.body.prompt === 'design').body;
  assert.match(design.handoffNotes, /keep old exports/);
  assert.match(design.handoffNotes, /build · src\/b.ts/);
  assert.equal(design.verifyCommand, 'pnpm typecheck');
  for (const { body } of posts()) {
    assert.equal(body.parentTaskId, 'parent');
    assert.equal(body.routeMode, 'delegated');
    assert.equal(body.isolateWorktree, true);
    assert.equal(body.async, true);
  }
});

test('callApi maps network errors to an MCP isError result', async () => {
  const api = createApiClient(await unusedUrl());
  const raw = await api.request('GET', '/api/rooms/r1');
  assert.equal(raw.ok, false);
  assert.match(raw.message, /unreachable/i);

  const result = await api.call('GET', '/api/rooms/r1');
  assert.equal(result.isError, true);
  assert.equal(result.content[0].type, 'text');
  assert.match(result.content[0].text, /unreachable/i);
});

test('callApi handles non-JSON bodies, non-2xx statuses and timeouts', async () => {
  const backend = await startMockBackend((req, res) => {
    if (req.url === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>not the agent office api</html>');
    } else if (req.url === '/missing') {
      sendJson(res, 404, { statusCode: 404, message: 'Task t1 not found' });
    } else if (req.url === '/empty') {
      res.writeHead(201);
      res.end();
    } else if (req.url === '/slow') {
      setTimeout(() => sendJson(res, 200, { ok: true }), 1500);
    } else {
      sendJson(res, 200, { ok: true, echo: req.url });
    }
  });
  try {
    const api = createApiClient(`${backend.url}/`);

    const html = await api.call('GET', '/html');
    assert.equal(html.isError, true);
    assert.match(html.content[0].text, /non-JSON response \(HTTP 200\)/);
    assert.match(html.content[0].text, /not the agent office api/);

    const missing = await api.call('GET', '/missing');
    assert.equal(missing.isError, true);
    const parsed = JSON.parse(missing.content[0].text);
    assert.equal(parsed.status, 404);
    assert.match(parsed.error, /Task t1 not found/);

    const empty = await api.request('POST', '/empty', { a: 1 });
    assert.deepEqual(empty, { ok: true, status: 201, data: null });

    const slow = await api.request('GET', '/slow', undefined, 200);
    assert.equal(slow.ok, false);
    assert.match(slow.message, /timed out/);

    const okResult = await api.call('GET', '/fine');
    assert.equal(okResult.isError, undefined);
    assert.deepEqual(JSON.parse(okResult.content[0].text), {
      ok: true,
      echo: '/fine',
    });
  } finally {
    await backend.close();
  }
});

test('wait_for_tasks long-polls in bounded chunks until all tasks complete', async () => {
  const backend = await startMockBackend((_req, res, _body, count) => {
    const done = count >= 3;
    sendJson(res, 200, {
      allCompleted: done,
      timedOut: !done,
      total: 1,
      completedCount: done ? 1 : 0,
      pendingCount: done ? 0 : 1,
      tasks: [
        {
          id: 't1',
          agentId: 'dev',
          agentName: 'Dev',
          status: done ? 'completed' : 'running',
        },
      ],
    });
  });
  try {
    const api = createApiClient(backend.url);
    const result = await waitForTasksChunked(
      api,
      '/api/rooms/r1/tasks/wait',
      { taskIds: ['t1'], waiterTaskId: 'lead-task', timeoutMs: 60_000 },
      { chunkMs: 1000 },
    );
    assert.equal(result.ok, true);
    assert.equal(result.data.allCompleted, true);
    assert.equal(backend.requests.length, 3);
    for (const req of backend.requests) {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/api/rooms/r1/tasks/wait');
      assert.deepEqual(req.body.taskIds, ['t1']);
      assert.equal(req.body.waiterTaskId, 'lead-task');
      assert.ok(
        req.body.timeoutMs <= 1000,
        `chunk ${req.body.timeoutMs}ms exceeds 1000ms`,
      );
    }
  } finally {
    await backend.close();
  }
});

test('wait_for_tasks stops at the overall deadline and when the waiter terminates', async () => {
  const backend = await startMockBackend((_req, res, body) => {
    sendJson(res, 200, {
      allCompleted: false,
      timedOut: body.waiterTaskId !== 'finished-lead',
      total: 2,
      completedCount: 1,
      pendingCount: 1,
      tasks: [],
    });
  });
  try {
    const api = createApiClient(backend.url);
    let clock = 0;
    const now = () => clock;
    const fakeApi = {
      ...api,
      request: async (...args) => {
        clock += args[2].timeoutMs;
        return api.request(...args);
      },
    };
    const timedOut = await waitForTasksChunked(
      fakeApi,
      '/wait',
      { timeoutMs: 2_500 },
      { chunkMs: 1000, now },
    );
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.data.timedOut, true);
    assert.deepEqual(
      backend.requests.map((r) => r.body.timeoutMs),
      [1000, 1000, 1000],
    );

    backend.requests.length = 0;
    const waiterDone = await waitForTasksChunked(
      api,
      '/wait',
      { waiterTaskId: 'finished-lead', timeoutMs: 60_000 },
      { chunkMs: 1000 },
    );
    assert.equal(waiterDone.ok, true);
    assert.equal(backend.requests.length, 1);
  } finally {
    await backend.close();
  }
});

test('delegate_task wait=true dispatches async and waits through the chunked barrier', async () => {
  let waitCalls = 0;
  const backend = await startMockBackend((req, res) => {
    if (req.url === '/api/rooms/r1/agents/dev/dispatch') {
      sendJson(res, 200, { task: { id: 't9', status: 'queued' } });
    } else if (req.url === '/api/rooms/r1/tasks/wait') {
      waitCalls += 1;
      const done = waitCalls >= 2;
      sendJson(res, 200, {
        allCompleted: done,
        timedOut: !done,
        total: 1,
        completedCount: done ? 1 : 0,
        pendingCount: done ? 0 : 1,
        tasks: [],
      });
    } else if (req.url === '/api/rooms/r1/tasks/t9') {
      sendJson(res, 200, { id: 't9', status: 'completed', summary: 'done' });
    } else {
      sendJson(res, 404, { message: 'unexpected' });
    }
  });
  try {
    const api = createApiClient(backend.url);
    const result = await dispatchAndWait(
      api,
      {
        dispatch: '/api/rooms/r1/agents/dev/dispatch',
        wait: '/api/rooms/r1/tasks/wait',
        task: (id) => `/api/rooms/r1/tasks/${id}`,
      },
      { prompt: 'do it', routeMode: 'delegated', async: false },
      { waiterTaskId: 'lead-task', timeoutMs: 1_800_000 },
      { chunkMs: 1000 },
    );
    assert.equal(result.ok, true);
    assert.equal(result.data.status, 'completed');
    assert.equal(backend.requests[0].body.async, true);
    const waits = backend.requests.filter((r) => r.url.endsWith('/tasks/wait'));
    assert.equal(waits.length, 2);
    for (const w of waits) {
      assert.deepEqual(w.body.taskIds, ['t9']);
      assert.equal(w.body.waiterTaskId, 'lead-task');
      assert.ok(w.body.timeoutMs <= 1000);
    }
  } finally {
    await backend.close();
  }
});

test('env validation rejects missing room / server / agent and unknown roles', () => {
  assert.throws(
    () => readOrchestratorEnv({}),
    /AGENT_OFFICE_SERVER_URL is required.*AGENT_OFFICE_ROOM_ID is required.*AGENT_OFFICE_AGENT_ID is required/,
  );
  assert.throws(
    () =>
      readOrchestratorEnv({
        AGENT_OFFICE_SERVER_URL: 'ftp://x',
        AGENT_OFFICE_ROOM_ID: 'r',
        AGENT_OFFICE_AGENT_ID: 'a',
      }),
    /http\(s\) URL/,
  );
  assert.throws(
    () =>
      readOrchestratorEnv({
        AGENT_OFFICE_SERVER_URL: 'http://x',
        AGENT_OFFICE_ROOM_ID: 'r',
        AGENT_OFFICE_AGENT_ID: 'a',
        AGENT_OFFICE_ROLE: 'admin',
      }),
    /AGENT_OFFICE_ROLE/,
  );
  const env = readOrchestratorEnv({
    AGENT_OFFICE_SERVER_URL: 'http://x',
    AGENT_OFFICE_ROOM_ID: ' r ',
    AGENT_OFFICE_AGENT_ID: 'a',
  });
  assert.equal(env.roomId, 'r');
  assert.equal(env.role, 'worker');
});

test('MCP process exits non-zero with a clear message when ROOM_ID is missing', async () => {
  const child = spawn(process.execPath, [entry], {
    env: {
      ...baseEnv(),
      AGENT_OFFICE_SERVER_URL: 'http://127.0.0.1:1',
      AGENT_OFFICE_AGENT_ID: 'lead',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  const code = await new Promise((r) => child.on('exit', r));
  assert.notEqual(code, 0);
  assert.match(stderr, /AGENT_OFFICE_ROOM_ID is required/);
});

test('MCP tools over stdio return isError results instead of crashing', async () => {
  const { Client } = await import(new URL('client/index.js', sdkRoot).href);
  const { StdioClientTransport } = await import(
    new URL('client/stdio.js', sdkRoot).href
  );

  const backend = await startMockBackend((req, res) => {
    if (req.url?.startsWith('/api/rooms/r1/tasks?')) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
      return;
    }
    sendJson(res, 200, { ok: true });
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: {
      ...baseEnv(),
      AGENT_OFFICE_SERVER_URL: backend.url,
      AGENT_OFFICE_ROOM_ID: 'r1',
      AGENT_OFFICE_AGENT_ID: 'dev',
      AGENT_OFFICE_ROLE: 'worker',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'mcp-test', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    // Lead-only coordination tools are not advertised to workers.
    assert.ok(!tools.some((t) => t.name === 'wait_for_tasks'));
    assert.ok(!tools.some((t) => t.name === 'delegate_task'));
    assert.ok(!tools.some((t) => t.name === 'delegate_batch'));
    assert.ok(tools.some((t) => t.name === 'check_task_status'));

    const listed = await client.callTool({
      name: 'check_task_status',
      arguments: {},
    });
    assert.equal(listed.isError, true);
    assert.match(listed.content[0].text, /non-JSON response \(HTTP 502\)/);

    const foreign = await client.callTool({
      name: 'record_memory',
      arguments: { content: 'fact', agentId: 'someone-else' },
    });
    assert.equal(foreign.isError, true);
    assert.match(foreign.content[0].text, /only write their own memory/);

    const own = await client.callTool({
      name: 'record_memory',
      arguments: { content: 'fact' },
    });
    assert.equal(own.isError, undefined);
    const recordReq = backend.requests.find((r) =>
      r.url?.endsWith('/memory/record'),
    );
    assert.equal(recordReq?.url, '/api/rooms/r1/agents/dev/memory/record');
  } finally {
    await client.close().catch(() => {});
    await backend.close();
  }
});

test('lead MCP wait_for_tasks caps single wait calls at <=120s and strips bold Markdown in delivery excerpts', async (t) => {
  const { Client } = await import(new URL('client/index.js', sdkRoot).href);
  const { StdioClientTransport } = await import(
    new URL('client/stdio.js', sdkRoot).href
  );

  const backend = await startMockBackend((req, res) => {
    if (req.url === '/api/rooms/r1/tasks/wait') {
      return sendJson(res, 200, {
        allCompleted: false,
        timedOut: true,
        total: 2,
        completedCount: 1,
        pendingCount: 1,
        pendingTaskIds: ['t2'],
        tasks: [
          {
            id: 't1',
            effectiveTaskId: 't1',
            agentId: 'be',
            agentName: '周后端',
            status: 'completed',
            integratedFrom: ['up-1'],
            report: '[交付报告]\n**结论：完成**。全部接口就绪\n**遗留问题：** 无',
          },
          {
            id: 't2',
            effectiveTaskId: 't2',
            agentId: 'qa',
            agentName: '陈质检',
            status: 'running',
          },
        ],
      });
    }
    if (req.url === '/api/rooms/r1/tasks/t1') {
      return sendJson(res, 200, {
        id: 't1',
        roomId: 'r1',
        agentId: 'be',
        agentName: '周后端',
        provider: 'factory',
        routeMode: 'delegated',
        prompt: 'build api',
        status: 'completed',
        integratedFrom: ['up-1'],
        report: '[交付报告]\n**结论：完成**。全部接口就绪\n**遗留问题：** 无',
        heartbeatAt: '2026-01-01T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
      });
    }
    return sendJson(res, 200, {});
  });
  t.after(() => backend.close());

  const client = new Client({ name: 'mcp-cap-test', version: '0.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    stderr: 'pipe',
    env: {
      ...baseEnv(),
      AGENT_OFFICE_SERVER_URL: backend.url,
      AGENT_OFFICE_ROOM_ID: 'r1',
      AGENT_OFFICE_AGENT_ID: 'lead',
      AGENT_OFFICE_ROLE: 'lead',
      AGENT_OFFICE_TASK_ID: 'lead-1',
    },
  });
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));

  // Requesting 900s must cap the server barrier call to <= 120_000 ms (safely below Factory's 180s timeout).
  const waited = await client.callTool({
    name: 'wait_for_tasks',
    arguments: { taskIds: ['t1', 't2'], timeoutSeconds: 900 },
  });
  assert.ok(!waited.isError, waited.content[0].text);
  const waitReq = backend.requests.find((r) => r.url === '/api/rooms/r1/tasks/wait');
  assert.ok(waitReq);
  assert.ok(
    waitReq.body.timeoutMs <= 120_000,
    `expected timeoutMs <= 120000, got ${waitReq.body.timeoutMs}`,
  );
  const parsedWait = JSON.parse(waited.content[0].text);
  assert.equal(parsedWait.timedOut, true);
  assert.deepEqual(parsedWait.pendingTaskIds, ['t2']);
  assert.deepEqual(parsedWait.tasks[0].integratedFrom, ['up-1']);
  assert.equal(parsedWait.tasks[0].deliveryExcerpt, '完成。全部接口就绪');

  const status = JSON.parse(
    (
      await client.callTool({
        name: 'check_task_status',
        arguments: { taskId: 't1' },
      })
    ).content[0].text,
  );
  assert.equal(status.deliveryExcerpt, '完成。全部接口就绪');
});

test('specialists ask and hand over through the colleague tools; the lead does not see them', async (t) => {
  const { Client } = await import(new URL('client/index.js', sdkRoot).href);
  const { StdioClientTransport } = await import(
    new URL('client/stdio.js', sdkRoot).href
  );
  let answerReady = true;
  const backend = await startMockBackend((req, res, body) => {
    if (req.url === '/api/rooms/r1/peer') {
      if (body.toAgentId === 'lead')
        return sendJson(res, 400, { message: '同事协同只在专员之间进行。' });
      return sendJson(
        res,
        201,
        body.kind === 'consult'
          ? {
              status: 'started',
              task: { id: 'q1', agentName: '后端工程师', status: 'running' },
              message: 'asked',
            }
          : body.toAgentId === 'doc'
            ? { status: 'awaiting_user', approvalId: 'ap1', message: 'wait' }
            : {
                status: 'started',
                task: { id: 'h1', agentName: '后端工程师', status: 'queued' },
                queue: { message: 'busy' },
                message: 'handed',
              },
      );
    }
    if (req.url === '/api/rooms/r1/tasks/wait')
      return sendJson(
        res,
        201,
        answerReady
          ? {
              allCompleted: true,
              timedOut: false,
              tasks: [
                {
                  id: 'q1',
                  agentName: '后端工程师',
                  status: 'completed',
                  report: '返回 token 和 expiresAt',
                },
              ],
            }
          : { allCompleted: false, timedOut: false, tasks: [] },
      );
    return sendJson(res, 201, { cancelled: true });
  });
  t.after(() => backend.close());
  const connect = async (role, extra = {}) => {
    const client = new Client({ name: 'peer-test', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [entry],
        stderr: 'pipe',
        env: {
          ...baseEnv(),
          AGENT_OFFICE_SERVER_URL: backend.url,
          AGENT_OFFICE_ROOM_ID: 'r1',
          AGENT_OFFICE_AGENT_ID: role === 'lead' ? 'lead' : 'web',
          AGENT_OFFICE_ROLE: role,
          ...extra,
        },
      }),
    );
    t.after(() => client.close().catch(() => {}));
    return client;
  };
  const names = async (client) =>
    (await client.listTools()).tools.map((tool) => tool.name);

  const lead = await connect('lead', { AGENT_OFFICE_TASK_ID: 'parent' });
  const leadTools = await names(lead);
  assert.ok(!leadTools.includes('ask_colleague'));
  assert.ok(!leadTools.includes('handoff_to_colleague'));

  // Outside a dispatched task there is nothing to ask from.
  const loose = await connect('worker');
  assert.ok((await names(loose)).includes('ask_colleague'));
  const refused = await loose.callTool({
    name: 'ask_colleague',
    arguments: { agentId: 'api', question: '字段？' },
  });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /inside a task/);
  assert.equal(backend.requests.length, 0);

  const web = await connect('worker', { AGENT_OFFICE_TASK_ID: 'own' });
  const tools = await names(web);
  assert.ok(tools.includes('ask_colleague'));
  assert.ok(tools.includes('handoff_to_colleague'));
  assert.ok(!tools.includes('delegate_task'));
  const read = (result) => JSON.parse(result.content[0].text);

  const answered = await web.callTool({
    name: 'ask_colleague',
    arguments: { agentId: 'api', question: '登录接口返回什么字段？' },
  });
  assert.ok(!answered.isError, answered.content[0].text);
  assert.deepEqual(read(answered), {
    status: 'answered',
    colleague: '后端工程师',
    answer: '返回 token 和 expiresAt',
  });
  assert.deepEqual(
    backend.requests.map((r) => r.url),
    ['/api/rooms/r1/peer', '/api/rooms/r1/tasks/wait'],
  );
  assert.deepEqual(backend.requests[0].body, {
    kind: 'consult',
    fromTaskId: 'own',
    fromAgentId: 'web',
    toAgentId: 'api',
    prompt: '登录接口返回什么字段？',
  });
  assert.deepEqual(backend.requests[1].body.taskIds, ['q1']);
  assert.equal(backend.requests[1].body.waiterTaskId, 'own');
  assert.ok(backend.requests[1].body.timeoutMs <= 120_000);

  // No answer in time: the question is withdrawn so the colleague is freed.
  answerReady = false;
  backend.requests.length = 0;
  const late = await web.callTool({
    name: 'ask_colleague',
    arguments: { agentId: 'api', question: '还在吗？' },
  });
  assert.equal(read(late).status, 'timeout');
  assert.equal(read(late).colleague, '后端工程师');
  assert.deepEqual(
    backend.requests.map((r) => r.url),
    [
      '/api/rooms/r1/peer',
      '/api/rooms/r1/tasks/wait',
      '/api/rooms/r1/peer/q1/cancel',
    ],
  );
  assert.deepEqual(backend.requests[2].body, { fromTaskId: 'own' });

  // A refusal from the server reaches the specialist as an error, with nothing awaited.
  backend.requests.length = 0;
  const denied = await web.callTool({
    name: 'ask_colleague',
    arguments: { agentId: 'lead', question: '怎么办？' },
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /只在专员之间/);
  assert.equal(backend.requests.length, 1);

  backend.requests.length = 0;
  const handed = await web.callTool({
    name: 'handoff_to_colleague',
    arguments: {
      agentId: 'api',
      instruction: '补登录接口',
      expectedFiles: ['src/login.ts'],
      verifyCommand: 'pnpm test',
      handoffNotes: '字段见设计稿',
    },
  });
  assert.deepEqual(read(handed), {
    status: 'started',
    taskId: 'h1',
    colleague: '后端工程师',
    queueNotice: 'busy',
    message: 'handed',
  });
  assert.deepEqual(backend.requests[0].body, {
    kind: 'handoff',
    fromTaskId: 'own',
    fromAgentId: 'web',
    toAgentId: 'api',
    prompt: '补登录接口',
    expectedFiles: ['src/login.ts'],
    verifyCommand: 'pnpm test',
    handoffNotes: '字段见设计稿',
  });
  // A handoff is never awaited.
  assert.equal(backend.requests.length, 1);
  const waitingForUser = await web.callTool({
    name: 'handoff_to_colleague',
    arguments: { agentId: 'doc', instruction: '写登录说明' },
  });
  assert.deepEqual(read(waitingForUser), {
    status: 'awaiting_user',
    approvalId: 'ap1',
    message: 'wait',
  });
});

test('the lead sees engine states in the roster and is told when a failure belongs to the engine', async (t) => {
  const { Client } = await import(new URL('client/index.js', sdkRoot).href);
  const { StdioClientTransport } = await import(
    new URL('client/stdio.js', sdkRoot).href
  );
  const engines = {
    codex: {
      available: true,
      running: 3,
      queued: 2,
      limit: 3,
      coolingUntil: '2026-01-01T00:01:00.000Z',
      lastFailure: { kind: 'rate_limit', at: '2026-01-01T00:00:00.000Z' },
    },
    factory: { available: true, running: 0, queued: 0, limit: 3 },
  };
  const failed = (id, more) => ({
    id,
    effectiveTaskId: id,
    agentId: 'web',
    agentName: '前端甲',
    status: 'failed',
    error: 'HTTP 429 Too Many Requests',
    ...more,
  });
  let olderServer = false;
  const backend = await startMockBackend((req, res) => {
    if (req.url === '/api/rooms/r1')
      return sendJson(res, 200, {
        id: 'r1',
        agents: [
          { id: 'web', provider: 'codex' },
          { id: 'ui', provider: 'factory' },
        ],
      });
    if (req.url === '/api/rooms/r1/engines')
      return olderServer
        ? sendJson(res, 404, { message: 'Cannot GET /api/rooms/r1/engines' })
        : sendJson(res, 200, engines);
    if (req.url === '/api/rooms/r1/tasks?limit=15')
      return sendJson(res, 200, [
        {
          ...failed('t1', { engineFailure: { kind: 'rate_limit' } }),
          roomId: 'r1',
          provider: 'codex',
          routeMode: 'delegated',
          prompt: '做登录页',
          heartbeatAt: '2026-01-01T00:00:00Z',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ]);
    if (req.url === '/api/rooms/r1/tasks/wait')
      return sendJson(res, 200, {
        allCompleted: true,
        timedOut: false,
        total: 4,
        completedCount: 4,
        pendingCount: 0,
        pendingTaskIds: [],
        tasks: [
          failed('t1', { engineFailure: { kind: 'rate_limit' } }),
          failed('t2', {
            engineFailure: { kind: 'rate_limit', reassignedTo: 't9' },
          }),
          failed('t3', {
            engineFailure: { kind: 'network' },
            changedFiles: [{ path: 'src/a.ts', status: 'modified' }],
          }),
          failed('t4', { error: '测试没有通过' }),
        ],
      });
    return sendJson(res, 200, {});
  });
  t.after(() => backend.close());

  const client = new Client({ name: 'mcp-engine-test', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      stderr: 'pipe',
      env: {
        ...baseEnv(),
        AGENT_OFFICE_SERVER_URL: backend.url,
        AGENT_OFFICE_ROOM_ID: 'r1',
        AGENT_OFFICE_AGENT_ID: 'lead',
        AGENT_OFFICE_ROLE: 'lead',
        AGENT_OFFICE_TASK_ID: 'lead-1',
      },
    }),
  );
  t.after(() => client.close().catch(() => {}));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };

  const tool = (await client.listTools()).tools.find(
    (item) => item.name === 'list_room_agents',
  );
  assert.match(tool.description, /prefer one whose engine is available and idle/);
  const roster = await call('list_room_agents');
  assert.deepEqual(roster.engines, engines);
  assert.equal(roster.agents.length, 2);
  assert.deepEqual(roster.recentTasks[0].engineFailure, { kind: 'rate_limit' });

  // A server without the endpoint still answers with the roster.
  olderServer = true;
  const plain = await call('list_room_agents');
  assert.equal(plain.engines, undefined);
  assert.equal(plain.agents.length, 2);

  const waited = await call('wait_for_tasks', {
    taskIds: ['t1', 't2', 't3', 't4'],
  });
  const [limited, moved, changed, work] = waited.tasks;
  assert.match(
    limited.reassignHint,
    /Engine failure \(rate_limit\), no files changed\..*another available engine/,
  );
  assert.deepEqual(limited.engineFailure, { kind: 'rate_limit' });
  // Already given to someone else, has changes to deal with first, or failed on the work itself.
  assert.equal(moved.reassignHint, undefined);
  assert.equal(changed.reassignHint, undefined);
  assert.equal(work.reassignHint, undefined);
});
