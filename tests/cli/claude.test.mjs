import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { Office } from '../fixtures/office-server.mjs';

const require = createRequire(import.meta.url);
const {
  ClaudeAdapter,
} = require('../../apps/server/dist/runtime/claude.adapter.js');
const toolName = 'mcp__agent-office-orchestrator__list_room_agents';

// Feed a real Claude Code process the minimum Messages API stream needed to
// perform a tool call. Some versions defer MCP tools behind ToolSearch.
function messages(endpoint, events) {
  return createServer(async (req, res) => {
    let raw = '';
    for await (const data of req) raw += data;
    if (
      !req.url.startsWith('/v1/messages') ||
      req.url.includes('count_tokens')
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ input_tokens: 40, data: [] }));
    }
    const body = JSON.parse(raw);
    const tools = body.tools?.map((tool) => tool.name) ?? [];
    const id = events.length + 1;
    const search =
      !tools.includes(toolName) && !raw.includes('toolu_select') && id === 1;
    const call =
      search ||
      (!raw.includes('toolu_members') && tools.includes(toolName) && id <= 2);
    events.push({
      tools,
      gotMembers: raw.includes('toolu_members') && raw.includes(endpoint),
    });
    const toolId = search ? 'toolu_select' : 'toolu_members';
    const input = search ? { query: 'select:' + toolName } : {};
    const stop = call ? 'tool_use' : 'end_turn';
    const usage = { input_tokens: 99, output_tokens: 9 };
    const answer = 'office-cli-ok';
    const block = call
      ? {
          type: 'tool_use',
          id: toolId,
          name: search ? 'ToolSearch' : toolName,
          input,
        }
      : { type: 'text', text: answer };
    const message = {
      id: 'msg_test' + id,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [block],
      stop_reason: stop,
      stop_sequence: null,
      usage,
    };
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(message));
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    function event(type, fields) {
      res.write(
        'event: ' +
          type +
          '\ndata: ' +
          JSON.stringify({ type, ...fields }) +
          '\n\n',
      );
    }
    event('message_start', {
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { ...usage, output_tokens: 0 },
      },
    });
    event('content_block_start', {
      index: 0,
      content_block: call
        ? { ...block, input: {} }
        : { type: 'text', text: '' },
    });
    event('content_block_delta', {
      index: 0,
      delta: call
        ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
        : { type: 'text_delta', text: answer },
    });
    event('content_block_stop', { index: 0 });
    event('message_delta', {
      delta: { stop_reason: stop, stop_sequence: null },
      usage,
    });
    event('message_stop', {});
    res.end();
  });
}

test(
  'native Claude Code reaches the embedded MCP, resumes a session and restricts independent review',
  { timeout: 120000 },
  async (t) => {
    const office = new Office('claude');
    const events = [];
    const api = messages('示例项目', events);
    const previous = process.env;
    t.after(async () => {
      process.env = previous;
      try {
        await office.dispose();
      } finally {
        api.closeAllConnections();
        api.close();
      }
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const config = join(office.root, 'cli-config');
    mkdirSync(config);
    // The test runs in its own node:test process. Do not pass model credentials,
    // cloud profiles, proxy overrides or user MCP configuration to the CLI.
    const allowed =
      /^(path|pathext|systemroot|comspec|windir|userprofile|home|appdata|localappdata|temp|tmp|tmpdir|lang|agent_office_claude_bin)$/i;
    process.env = {
      ...Object.fromEntries(
        Object.entries(previous).filter(([key]) => allowed.test(key)),
      ),
      CLAUDE_CONFIG_DIR: config,
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + api.address().port,
      ANTHROPIC_API_KEY: 'local-test-only',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1',
    };
    const adapter = new ClaudeAdapter();
    const probe = await adapter.checkAvailable();
    assert.equal(
      probe.available,
      true,
      probe.reason ??
        'Install native Claude Code before running this optional check',
    );
    await office.start({ preload: [] });
    const room = await office.createRoom();
    const send = (sessionId) =>
      office.api(
        '/rooms/' + room.id + '/agents/' + room.leadAgentId + '/dispatch',
        {
          prompt: 'Read the list of team members without delegation.',
          routeMode: 'router',
          async: false,
          sessionId,
        },
      );
    const first = await send();
    assert.equal(first.task.status, 'completed');
    assert.ok(first.task.sessionId);
    assert.ok(
      events.some((event) => event.gotMembers),
      'MCP did not return the expected room',
    );
    const detail = await office.api(
      '/rooms/' + room.id + '/tasks/' + first.task.id + '/detail',
    );
    assert.ok(
      detail.steps.some((s) => s.title === toolName && s.status === 'done'),
    );
    assert.ok(detail.usage?.outputTokens > 0);
    const second = await send(first.task.sessionId);
    assert.equal(second.task.status, 'completed');
    assert.equal(second.task.sessionId, first.task.sessionId);

    const review = await adapter.runTask(
      {
        room,
        workingDir: office.folderPath,
        readOnlyReview: true,
        taskId: 'review',
        prompt: 'Read only.',
        agent: {
          id: 'review',
          roleType: 'worker',
          provider: 'claude',
          title: 'Reviewer',
          instructions: 'Review only.',
          model: 'sonnet',
        },
      },
      () => {},
    );
    assert.equal(review.success, true);
    assert.equal(review.sessionId, undefined);
    const tools = events
      .at(-1)
      .tools.filter((name) => name !== 'DeferredToolPlaceholder');
    assert.deepEqual(tools.sort(), ['Glob', 'Grep', 'Read']);
  },
);
