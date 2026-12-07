/** Local Studio workflow. Dispatches real CLI agents through the existing Office API. */
export function modelIdentity(agent) {
  // Custom and moving aliases cannot prove that two underlying models differ.
  if (!['codex', 'antigravity', 'factory'].includes(agent.provider) || !agent.model?.trim()) return undefined;
  if (agent.model.startsWith('custom:') || /(?:^|-)latest(?:-|$)/i.test(agent.model)) return undefined;
  const id = agent.model.trim().toLowerCase().replace(/^(openai|anthropic|google)\//, '');
  // AGY exposes thinking levels as model suffixes; switching the engine/effort
  // alone must not count as independent-model testing.
  return agent.provider === 'antigravity' ? id.replace(/-(low|medium|high|xhigh|max)$/, '') : id;
}

export function selectPair(room, developerId, testerId, providers) {
  const developer = room.agents.find(a => a.id === developerId);
  const usable = a => a?.roleType === 'worker' && modelIdentity(a) && providers[a.provider]?.available;
  if (!usable(developer)) throw new Error('开发成员必须是可用的 Codex/Antigravity/Factory 专员，并明确配置具体模型（不可使用 custom 或 latest 别名）。');
  const independent = a => usable(a) && a.id !== developer.id && modelIdentity(a) !== modelIdentity(developer);
  const tester = testerId ? room.agents.find(a => a.id === testerId) : room.agents.find(independent);
  if (!independent(tester)) throw new Error('没有可用的独立测试成员：请在工作室添加或选择使用不同模型的专员。');
  return { developer, tester };
}

export function parseTestReport(output) {
  const matches = [...output.matchAll(/<test-report>\s*([\s\S]*?)\s*<\/test-report>/g)];
  if (matches.length !== 1) throw new Error('测试未提交唯一的结构化报告，不能通过验收。');
  let report;
  try { report = JSON.parse(matches[0][1]); } catch { throw new Error('测试报告不是有效 JSON，不能通过验收。'); }
  if (!['passed', 'failed', 'blocked'].includes(report.verdict) ||
      !Array.isArray(report.checks) || !report.checks.length ||
      !report.checks.every(c => typeof c.command === 'string' && c.command.trim() &&
        Number.isInteger(c.exitCode) && typeof c.evidence === 'string' && c.evidence.trim()) ||
      !Array.isArray(report.issues) || !report.issues.every(i => typeof i === 'string')) {
    throw new Error('测试报告缺少命令、退出码、证据或问题列表，不能通过验收。');
  }
  if (report.verdict === 'passed' && (report.checks.some(c => c.exitCode !== 0) || report.issues.length)) {
    throw new Error('测试报告存在失败命令或未解决问题，不能标记通过。');
  }
  return report;
}

export function createOfficeClient({ baseUrl = process.env.AGENT_OFFICE_API_URL || 'http://127.0.0.1:3001', send = fetch } = {}) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new Error('AGENT_OFFICE_API_URL 必须是本机 Office HTTP 服务地址。');
  }
  async function request(path, body) {
    let token;
    if (body) token = (await request('/api/health?fast=1')).sessionToken;
    const response = await send(url.origin + path, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: body ? { 'Content-Type': 'application/json', 'X-Agent-Office-Token': token } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(body ? 30 * 60_000 : 15_000),
    });
    if (!response.ok) throw new Error(`Office API HTTP ${response.status}: ${path}`);
    return response.json();
  }
  return {
    room: id => request(`/api/rooms/${encodeURIComponent(id)}`),
    health: () => request('/api/health'),
    async run(roomId, agent, prompt) {
      const result = await request(`/api/rooms/${encodeURIComponent(roomId)}/agents/${encodeURIComponent(agent.id)}/dispatch`, {
        prompt, async: false, routeMode: 'delegated', isolateWorktree: false, autoWakeLead: false,
      });
      if (result.task?.status !== 'completed') throw new Error(result.task?.error || '成员执行失败；本轮不能通过验收。');
      if (typeof result.output !== 'string' || !result.output.trim()) throw new Error('成员没有返回执行结果。');
      return { taskId: result.task.id, output: result.output };
    },
  };
}

export function defineDevelopmentTestingWorkflow({ createWorkflow, createStep, z }, office = createOfficeClient()) {
  const input = z.object({
    roomId: z.string().min(1).describe('工作室 ID'),
    developerId: z.string().min(1).describe('开发专员 ID，必须明确配置模型'),
    testerId: z.string().optional().describe('可省略：自动选择不同模型的现有专员'),
    goal: z.string().min(1).max(16000).describe('开发需求与验收标准'),
    testOnly: z.boolean().default(false).describe('已完成开发时设为 true，仅启动独立测试'),
  });
  const member = z.object({ id: z.string(), provider: z.string(), model: z.string(), name: z.string() });
  const context = input.extend({ developer: member, tester: member, folderPath: z.string() });
  const developed = context.extend({ developmentTaskId: z.string().optional() });
  const checked = developed.extend({ testTaskId: z.string(), report: z.object({
    verdict: z.enum(['passed', 'failed', 'blocked']),
    checks: z.array(z.object({ command: z.string(), exitCode: z.number().int(), evidence: z.string() })),
    issues: z.array(z.string()),
  }) });
  const validate = createStep({
    id: 'select-independent-model', inputSchema: input, outputSchema: context, retries: 0,
    execute: async ({ inputData }) => {
      const [room, health] = await Promise.all([office.room(inputData.roomId), office.health()]);
      const pair = selectPair(room, inputData.developerId, inputData.testerId, health.providers);
      return { ...inputData, ...pair, folderPath: room.folderPath };
    },
  });
  async function revalidate(data) {
    const [room, health] = await Promise.all([office.room(data.roomId), office.health()]);
    const pair = selectPair(room, data.developer.id, data.tester.id, health.providers);
    if (room.folderPath !== data.folderPath || ['developer', 'tester'].some(role =>
      pair[role].model !== data[role].model || pair[role].provider !== data[role].provider)) {
      throw new Error('工作目录或模型配置已改变，请重新启动工作流。');
    }
  }
  const develop = createStep({
    id: 'develop', inputSchema: context, outputSchema: developed, retries: 0,
    execute: async ({ inputData }) => {
      await revalidate(inputData);
      if (inputData.testOnly) return inputData;
      const result = await office.run(inputData.roomId, inputData.developer,
        `完成以下开发任务，直接修改当前工作目录，不切换分支，不提交或发布。不要派发其他成员。\n` +
        `完成后总结修改与风险。独立测试由工作流下一步的另一模型执行，不能自行宣布验收通过。\n\n${inputData.goal}`);
      return { ...inputData, developmentTaskId: result.taskId };
    },
  });
  const test = createStep({
    id: 'independent-test', inputSchema: developed, outputSchema: checked, retries: 0,
    execute: async ({ inputData }) => {
      await revalidate(inputData);
      const result = await office.run(inputData.roomId, inputData.tester,
        `你是独立测试专员。检查当前工作目录中的实际修改，依据需求自行设计并执行测试。\n` +
        `不得修改产品代码、切换分支、提交、发布或派发其他成员。不要相信开发者自测结论。\n` +
        `执行项目相关的测试与必要的类型检查，检查失败路径和回归；如果涉及 UI，尽可能实际验证交互。\n` +
        `无法运行或缺少所需环境应报告 blocked；发现缺陷报告 failed。绝不编造执行记录。\n` +
        `最终只输出一份 <test-report>{"verdict":"passed|failed|blocked","checks":[{"command":"实际命令","exitCode":0,"evidence":"实际输出摘要"}],"issues":["缺陷复现步骤或阻塞原因"]}</test-report>。\n` +
        `passed 必须至少执行一项检查，全部退出码为 0，且 issues 为空。\n\n需求与验收标准：\n${inputData.goal}`);
      return { ...inputData, testTaskId: result.taskId, report: parseTestReport(result.output) };
    },
  });
  const gate = createStep({
    id: 'acceptance-gate', inputSchema: checked, outputSchema: checked, retries: 0,
    execute: async ({ inputData }) => {
      if (inputData.report.verdict !== 'passed') {
        throw new Error(`独立测试 ${inputData.report.verdict}：${inputData.report.issues.join('; ') || '检查未通过'}。修复后以 testOnly=true 重新运行，不能跳过测试。`);
      }
      return inputData;
    },
  });
  return createWorkflow({
    id: 'development-independent-test',
    description: '开发完成后强制由不同模型执行独立测试；失败或阻塞不能通过验收。',
    inputSchema: input, outputSchema: checked,
    retryConfig: { attempts: 0, delay: 0 },
    // Dispatch changes files: do not replay an interrupted HTTP request on boot.
    options: { autoRestartActiveRuns: false },
  }).then(validate).then(develop).then(test).then(gate).commit();
}
