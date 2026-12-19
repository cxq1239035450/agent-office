/** Local Studio workflow. Dispatches real CLI agents through the existing Office API. */
export function modelIdentity(agent) {
  // Custom and moving aliases cannot prove that two underlying models differ.
  if (
    !['codex', 'antigravity', 'factory'].includes(agent.provider) ||
    !agent.model?.trim()
  )
    return undefined;
  const id = agent.model
    .trim()
    .toLowerCase()
    .replace(/^(openai|anthropic|google)\//, '')
    .replace(/-(low|medium|high|xhigh|max)$/, '');
  // AGY exposes thinking levels as model suffixes; switching the engine/effort
  // alone must not count as independent-model testing.
  return /^(custom:|auto$|default$)|(?:^|-)latest(?:-|$)/i.test(id)
    ? undefined
    : id;
}

const isReviewer = (a) =>
  a.roleType === 'worker' &&
  /复查|复审|审核|审查|复核|验收|质检|测试|质量保证|\b(?:qa|tester|reviewer|quality assurance)\b/i.test(
    [a.name, a.title].join(' '),
  );

export function selectPair(room, developerId, testerId, providers) {
  const developer = room.agents.find((a) => a.id === developerId);
  const usable = (a) =>
    a?.roleType === 'worker' &&
    modelIdentity(a) &&
    providers[a.provider]?.available;
  if (!usable(developer))
    throw new Error(
      '开发成员必须是可用的 Codex/Antigravity/Factory 专员，并明确配置具体模型（不可使用 custom 或 latest 别名）。',
    );
  const independent = (a) =>
    usable(a) &&
    a.id !== developer.id &&
    modelIdentity(a) !== modelIdentity(developer);
  // A dedicated reviewer cannot silently be replaced by a translator or another
  // implementer merely because they happen to use a different model.
  const reviewers = room.agents.filter(isReviewer);
  const candidates = reviewers.length ? reviewers : room.agents;
  const tester = testerId
    ? candidates.find((a) => a.id === testerId)
    : candidates.find(independent);
  if (!independent(tester))
    throw new Error(
      '没有可用的独立测试成员：请在工作室添加或选择使用不同模型的专员。',
    );
  return { developer, tester };
}

export function parseTestReport(output) {
  const matches = [
    ...output.matchAll(/<test-report>\s*([\s\S]*?)\s*<\/test-report>/g),
  ];
  if (matches.length !== 1)
    throw new Error('测试未提交唯一的结构化报告，不能通过验收。');
  let report;
  try {
    report = JSON.parse(matches[0][1]);
  } catch {
    throw new Error('测试报告不是有效 JSON，不能通过验收。');
  }
  if (
    !['passed', 'failed', 'blocked'].includes(report.verdict) ||
    !Array.isArray(report.checks) ||
    !report.checks.length ||
    !report.checks.every(
      (c) =>
        typeof c.command === 'string' &&
        c.command.trim() &&
        Number.isInteger(c.exitCode) &&
        typeof c.evidence === 'string' &&
        c.evidence.trim(),
    ) ||
    !Array.isArray(report.issues) ||
    !report.issues.every((i) => typeof i === 'string')
  ) {
    throw new Error('测试报告缺少命令、退出码、证据或问题列表，不能通过验收。');
  }
  if (
    report.verdict === 'passed' &&
    (report.checks.some((c) => c.exitCode !== 0) || report.issues.length)
  ) {
    throw new Error('测试报告存在失败命令或未解决问题，不能标记通过。');
  }
  return report;
}

const text = (value) => typeof value === 'string' && value.trim().length > 0;

function requireSharedDirectory(task, data) {
  // Review-enabled Office can reclaim a read-only delegated checkout before returning.
  // New task records include the dispatch model even when the checkout path is gone.
  if (
    task?.worktreePath ||
    task?.worktreeBranch ||
    task?.review ||
    (task?.model && data.reviewRoom)
  ) {
    throw new Error(
      '无法确认测试与开发使用同一工作目录。请在 Office 打开原开发任务并复查该版本，不要单独派发测试。',
    );
  }
}

/** Consume Office's version-bound verdict, never turn review evidence into invented CLI exit codes. */
function reviewedVersion(data, result) {
  const task = result?.tasks?.[0];
  if (
    result?.allCompleted !== true ||
    result.timedOut !== false ||
    !Array.isArray(result.tasks) ||
    result.tasks.length !== 1 ||
    task?.id !== data.developmentTaskId ||
    !text(task.effectiveTaskId) ||
    task.agentId !== data.developer.id ||
    task.status !== 'completed'
  ) {
    throw new Error(
      '无法确认最终开发任务，或等待复查超时。请在 Office 查看原任务进度，避免重复派发。',
    );
  }
  const review = task.review;
  if (review?.status !== 'passed') {
    const issue = review?.issues?.find?.(text);
    throw new Error(
      'Office 尚未通过独立复查。请查看最新任务 ' +
        task.effectiveTaskId +
        ' 并按问题返工或重新复查。' +
        (issue ?? ''),
    );
  }
  const initial = data.officeReview;
  const sameVersion = task.effectiveTaskId === data.developmentTaskId;
  if (
    !text(review.reviewTaskId) ||
    [task.id, task.effectiveTaskId].includes(review.reviewTaskId) ||
    review.reviewerId !== data.tester.id ||
    review.reviewerModel !== data.tester.model ||
    typeof review.fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(review.fingerprint) ||
    (sameVersion &&
      initial.fingerprint &&
      review.fingerprint !== initial.fingerprint) ||
    (initial.reviewTaskId &&
      (review.reviewTaskId === initial.reviewTaskId) !== sameVersion)
  ) {
    throw new Error(
      '复查任务、版本指纹或复查员模型与本次选择不符，请在 Office 核实最新版本并由所选复查员重新复查。',
    );
  }
  const checks = review.checks;
  if (
    !Array.isArray(checks) ||
    !checks.some((c) => c?.status === 'passed') ||
    !checks.every(
      (c) =>
        text(c?.name) &&
        ['passed', 'skipped'].includes(c.status) &&
        text(c.evidence),
    ) ||
    !Array.isArray(review.issues) ||
    review.issues.length ||
    !Array.isArray(review.evidence) ||
    !review.evidence.length ||
    !review.evidence.every(text)
  ) {
    throw new Error(
      '自动检查失败、缺少复查证据或仍有未解决问题。请检查最新版本并重新复查。',
    );
  }
  return {
    ...data,
    effectiveTaskId: task.effectiveTaskId,
    testTaskId: review.reviewTaskId,
    report: {
      source: 'office-review',
      verdict: 'passed',
      fingerprint: review.fingerprint,
      reviewerId: review.reviewerId,
      reviewerModel: review.reviewerModel,
      checks,
      evidence: review.evidence,
      issues: [],
    },
  };
}

export function createOfficeClient({
  baseUrl = process.env.AGENT_OFFICE_API_URL || 'http://127.0.0.1:3001',
  send = fetch,
} = {}) {
  const url = new URL(baseUrl);
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['', '/'].includes(url.pathname)
  ) {
    throw new Error('AGENT_OFFICE_API_URL 必须是本机 Office HTTP 服务地址。');
  }
  async function request(path, body) {
    let token;
    if (body) token = (await request('/api/health?fast=1')).sessionToken;
    const response = await send(url.origin + path, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: body
        ? { 'Content-Type': 'application/json', 'X-Agent-Office-Token': token }
        : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(body ? 30 * 60_000 : 15_000),
    });
    if (!response.ok)
      throw new Error(`Office API HTTP ${response.status}: ${path}`);
    return response.json();
  }
  return {
    room: (id) => request(`/api/rooms/${encodeURIComponent(id)}`),
    health: () => request('/api/health'),
    wait: (roomId, taskId) =>
      request(`/api/rooms/${encodeURIComponent(roomId)}/tasks/wait`, {
        taskIds: [taskId],
        timeoutMs: 29 * 60_000,
      }),
    async run(roomId, agent, prompt) {
      const result = await request(
        `/api/rooms/${encodeURIComponent(roomId)}/agents/${encodeURIComponent(agent.id)}/dispatch`,
        {
          prompt,
          async: false,
          routeMode: 'delegated',
          isolateWorktree: false,
          autoWakeLead: false,
        },
      );
      if (result.task?.status !== 'completed')
        throw new Error(
          result.task?.error || '成员执行失败；本轮不能通过验收。',
        );
      const task = result.task;
      if (
        !text(task.id) ||
        (task.roomId && task.roomId !== roomId) ||
        (task.agentId && task.agentId !== agent.id) ||
        (task.provider && task.provider !== agent.provider) ||
        (task.model && task.model !== agent.model)
      ) {
        throw new Error(
          '任务与所选工作室、成员或模型不一致，请核实 Office 的任务记录。',
        );
      }
      if (!task.review && !text(result.output))
        throw new Error('成员没有返回执行结果。');
      return { taskId: task.id, task, output: result.output };
    },
  };
}

export function defineDevelopmentTestingWorkflow(
  { createWorkflow, createStep, z },
  office = createOfficeClient(),
) {
  const input = z.object({
    roomId: z.string().min(1).describe('工作室 ID'),
    developerId: z.string().min(1).describe('开发专员 ID，必须明确配置模型'),
    testerId: z
      .string()
      .optional()
      .describe('可省略：自动选择不同模型的现有专员'),
    goal: z.string().min(1).max(16000).describe('开发需求与验收标准'),
    testOnly: z
      .boolean()
      .default(false)
      .describe('已完成开发时设为 true，仅启动独立测试'),
  });
  const member = z.object({
    id: z.string(),
    provider: z.string(),
    model: z.string(),
    name: z.string(),
  });
  const context = input.extend({
    developer: member,
    tester: member,
    folderPath: z.string(),
    reviewRoom: z.boolean(),
  });
  const developed = context.extend({
    developmentTaskId: z.string().optional(),
    officeReview: z
      .object({
        reviewTaskId: z.string().optional(),
        fingerprint: z.string().optional(),
      })
      .optional(),
  });
  const cliReport = z.object({
    verdict: z.enum(['passed', 'failed', 'blocked']),
    checks: z.array(
      z.object({
        command: z.string(),
        exitCode: z.number().int(),
        evidence: z.string(),
      }),
    ),
    issues: z.array(z.string()),
  });
  const reviewReport = z.object({
    source: z.literal('office-review'),
    verdict: z.literal('passed'),
    fingerprint: z.string(),
    reviewerId: z.string(),
    reviewerModel: z.string(),
    evidence: z.array(z.string()),
    issues: z.array(z.string()),
    checks: z.array(
      z.object({
        name: z.string(),
        status: z.enum(['passed', 'skipped']),
        evidence: z.string(),
      }),
    ),
  });
  const checked = developed.extend({
    testTaskId: z.string(),
    effectiveTaskId: z.string().optional(),
    report: z.union([reviewReport, cliReport]),
  });
  const validate = createStep({
    id: 'select-independent-model',
    inputSchema: input,
    outputSchema: context,
    retries: 0,
    execute: async ({ inputData }) => {
      const [room, health] = await Promise.all([
        office.room(inputData.roomId),
        office.health(),
      ]);
      const pair = selectPair(
        room,
        inputData.developerId,
        inputData.testerId,
        health.providers,
      );
      return {
        ...inputData,
        ...pair,
        folderPath: room.folderPath,
        reviewRoom: room.agents.some(isReviewer),
      };
    },
  });
  async function revalidate(data) {
    const [room, health] = await Promise.all([
      office.room(data.roomId),
      office.health(),
    ]);
    const pair = selectPair(
      room,
      data.developer.id,
      data.tester.id,
      health.providers,
    );
    if (
      room.folderPath !== data.folderPath ||
      room.agents.some(isReviewer) !== data.reviewRoom ||
      ['developer', 'tester'].some(
        (role) =>
          pair[role].model !== data[role].model ||
          pair[role].provider !== data[role].provider,
      )
    ) {
      throw new Error('工作目录或模型配置已改变，请重新启动工作流。');
    }
  }
  const develop = createStep({
    id: 'develop',
    inputSchema: context,
    outputSchema: developed,
    retries: 0,
    execute: async ({ inputData }) => {
      await revalidate(inputData);
      if (inputData.testOnly) return inputData;
      const result = await office.run(
        inputData.roomId,
        inputData.developer,
        `完成以下开发任务，直接修改当前工作目录，不切换分支，不提交或发布。不要派发其他成员。\n` +
          `完成后总结修改与风险。独立测试由工作流下一步的另一模型执行，不能自行宣布验收通过。\n\n${inputData.goal}`,
      );
      const data = { ...inputData, developmentTaskId: result.taskId };
      if (result.task?.review) {
        if (
          result.task.model !== data.developer.model ||
          result.task.agentId !== data.developer.id
        ) {
          throw new Error('无法确认实际开发模型，请核实 Office 的任务记录。');
        }
        const { reviewTaskId, fingerprint } = result.task.review;
        return { ...data, officeReview: { reviewTaskId, fingerprint } };
      }
      requireSharedDirectory(result.task, data);
      return data;
    },
  });
  const test = createStep({
    id: 'independent-test',
    inputSchema: developed,
    outputSchema: checked,
    retries: 0,
    execute: async ({ inputData }) => {
      await revalidate(inputData);
      if (inputData.officeReview) {
        const result = await office.wait(
          inputData.roomId,
          inputData.developmentTaskId,
        );
        return reviewedVersion(inputData, result);
      }
      const result = await office.run(
        inputData.roomId,
        inputData.tester,
        `你是独立测试专员。检查当前工作目录中的实际修改，依据需求自行设计并执行测试。\n` +
          `不得修改产品代码、切换分支、提交、发布或派发其他成员。不要相信开发者自测结论。\n` +
          `执行项目相关的测试与必要的类型检查，检查失败路径和回归；如果涉及 UI，尽可能实际验证交互。\n` +
          `无法运行或缺少所需环境应报告 blocked；发现缺陷报告 failed。绝不编造执行记录。\n` +
          `最终只输出一份 <test-report>{"verdict":"passed|failed|blocked","checks":[{"command":"实际命令","exitCode":0,"evidence":"实际输出摘要"}],"issues":["缺陷复现步骤或阻塞原因"]}</test-report>。\n` +
          `passed 必须至少执行一项检查，全部退出码为 0，且 issues 为空。\n\n需求与验收标准：\n${inputData.goal}`,
      );
      requireSharedDirectory(result.task, inputData);
      return {
        ...inputData,
        testTaskId: result.taskId,
        report: parseTestReport(result.output),
      };
    },
  });
  const gate = createStep({
    id: 'acceptance-gate',
    inputSchema: checked,
    outputSchema: checked,
    retries: 0,
    execute: async ({ inputData }) => {
      if (inputData.report.verdict !== 'passed') {
        throw new Error(
          `独立测试 ${inputData.report.verdict}：${inputData.report.issues.join('; ') || '检查未通过'}。修复后以 testOnly=true 重新运行，不能跳过测试。`,
        );
      }
      return inputData;
    },
  });
  return createWorkflow({
    id: 'development-independent-test',
    description:
      '开发完成后强制由不同模型执行独立测试；失败或阻塞不能通过验收。',
    inputSchema: input,
    outputSchema: checked,
    retryConfig: { attempts: 0, delay: 0 },
    // Dispatch changes files: do not replay an interrupted HTTP request on boot.
    options: { autoRestartActiveRuns: false },
  })
    .then(validate)
    .then(develop)
    .then(test)
    .then(gate)
    .commit();
}
