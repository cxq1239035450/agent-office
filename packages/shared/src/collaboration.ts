import {
  COLLABORATION_LIMIT,
  COLLABORATION_MODES,
  COLLABORATION_TIMEOUTS,
  MODE_LABELS,
  type CollaborationMode,
  type CollaborationOptions,
  type CollaborationPlan,
  type ExecutionMode,
} from './types/collaboration.js';
import type { AgentProfile, RoomConfig } from './types/workspace.js';
import { engineBlock, engineName, type EngineStates } from './engines.js';
import type { TaskRecord } from './types/runtime.js';

const fields = new Set([
  'mode',
  'memberIds',
  'singleOnly',
  'maxMembers',
  'rounds',
  'timeoutMinutes',
  'onFailure',
  'checkpoint',
  'arenaOutput',
  'stages',
  'resumeFrom',
]);
const validId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim() === value &&
  value.length > 0 &&
  value.length <= 180;

export function isCollaborationMode(
  value: unknown,
): value is CollaborationMode {
  return (
    typeof value === 'string' &&
    COLLABORATION_MODES.some((mode) => mode === value)
  );
}

/** Check structure on both sides of the wire, including hand-edited device preferences. */
export function isCollaborationOptions(
  value: unknown,
): value is CollaborationOptions {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.has(key))
  )
    return false;
  const o = value as CollaborationOptions;
  if (!isCollaborationMode(o.mode)) return false;
  if (
    o.memberIds !== undefined &&
    (!Array.isArray(o.memberIds) ||
      !o.memberIds.length ||
      o.memberIds.length > COLLABORATION_LIMIT ||
      !o.memberIds.every(validId) ||
      new Set(o.memberIds).size !== o.memberIds.length)
  )
    return false;
  if (
    o.stages !== undefined &&
    (o.mode !== 'pipeline' ||
      !Array.isArray(o.stages) ||
      o.stages.length > COLLABORATION_LIMIT ||
      !o.stages.every(
        (s) =>
          s &&
          typeof s === 'object' &&
          Object.keys(s).every((key) =>
            ['agentId', 'instruction', 'when'].includes(key),
          ) &&
          validId(s.agentId) &&
          (!o.memberIds || o.memberIds.includes(s.agentId)) &&
          (s.instruction === undefined ||
            (typeof s.instruction === 'string' &&
              s.instruction.length <= 500)) &&
          (s.when === undefined || s.when === 'always' || s.when === 'changes'),
      ) ||
      new Set(o.stages.map((s) => s.agentId)).size !== o.stages.length)
  )
    return false;
  return (
    (o.rounds === undefined || [1, 2, 3].includes(o.rounds)) &&
    (o.timeoutMinutes === undefined ||
      COLLABORATION_TIMEOUTS.some((n) => n === o.timeoutMinutes)) &&
    (o.maxMembers === undefined ||
      (Number.isInteger(o.maxMembers) &&
        o.maxMembers >= 2 &&
        o.maxMembers <= COLLABORATION_LIMIT)) &&
    (o.singleOnly === undefined || typeof o.singleOnly === 'boolean') &&
    (o.checkpoint === undefined || typeof o.checkpoint === 'boolean') &&
    (o.onFailure === undefined ||
      o.onFailure === 'stop' ||
      o.onFailure === 'retry') &&
    (o.arenaOutput === undefined ||
      o.arenaOutput === 'proposal' ||
      o.arenaOutput === 'implementation') &&
    (o.resumeFrom === undefined ||
      (o.mode === 'pipeline' && validId(o.resumeFrom)))
  );
}

export interface RoomModes {
  mode: CollaborationMode;
  settings: Partial<Record<CollaborationMode, CollaborationOptions>>;
}

/** Persist per-mode settings, never a resume command or an unrecognized key. */
export function normalizeCollaborationPrefs(
  raw: unknown,
): Record<string, RoomModes> {
  const rooms: Record<string, RoomModes> = Object.create(null);
  function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }
  if (!record(raw)) return rooms;
  for (const [id, room] of Object.entries(raw)) {
    if (
      !validId(id) ||
      !record(room) ||
      !isCollaborationMode(room.mode) ||
      !record(room.settings)
    )
      continue;
    const settings: RoomModes['settings'] = {};
    for (const [mode, options] of Object.entries(room.settings)) {
      if (
        isCollaborationOptions(options) &&
        options.mode === mode &&
        !options.resumeFrom
      ) {
        settings[options.mode] = options;
      }
    }
    if (settings[room.mode]) rooms[id] = { mode: room.mode, settings };
  }
  return rooms;
}

export const collaborationWorkers = (room: RoomConfig) =>
  room.agents.filter(
    (a) => a.roleType === 'worker' && a.id !== room.leadAgentId,
  );

export function isTeamMode(mode: CollaborationMode): boolean {
  return mode !== 'auto' && mode !== 'supervisor' && mode !== 'solo';
}

export function modeUnavailable(mode: CollaborationMode, workerCount: number) {
  return isTeamMode(mode) && workerCount < 2 ? '需要至少两位专员' : undefined;
}

const topics = [
  /前端|界面|网页|页面|交互|样式|组件|响应式|布局|前台|\b(?:css|ui|ux|vue|react|frontend|front.end|html|tsx)\b/i,
  /后端|服务端|接口|数据库|鉴权|缓存|迁移|网关|\b(?:api|sql|backend|back.end|server|http|mysql)\b/i,
  /复查|审查|验证|验收|测试|用例|回归|检查|质量|\b(?:qa|tests?|testing|review)\b/i,
  /文档|撰写|说明书|手册|记录|文案|写作|翻译|编辑|编剧|脚本|\b(?:readme|docs?|writer|copywriting)\b/i,
  /产品|需求|规划|统筹|项目经理|里程碑|排期|管理|\b(?:prd|pm|product)\b/i,
  /调研|数据分析|统计|检索|资料|搜索|研究|竞品|市场|\b(?:research|analytics|search)\b/i,
  /视觉|美术|插画|设计师|配色|海报|图片|绘图|\b(?:design|illustrator|visual)\b/i,
  /音频|视频|剪辑|拍摄|分镜|动效|动画|\b(?:video|audio|animation)\b/i,
  /部署|发布|构建|运维|容器|流水线配置|\b(?:devops|infra|docker|kubernetes|ci\/cd)\b/i,
  /运营|引流|策划|渠道|营销|社媒|\b(?:marketing|operations)\b/i,
  /架构|技术选型|性能|重构|\b(?:architecture|refactor)\b/i,
];

export function expertiseScore(agent: AgentProfile, goal: string) {
  const title = [
    agent.name,
    agent.title,
    agent.id,
    ...(agent.skills ?? []),
  ].join(' ');
  let score = 0;
  for (const pattern of topics) {
    if (!pattern.test(goal)) continue;
    if (pattern.test(title)) score += 12;
    else if (pattern.test((agent.instructions ?? '').slice(0, 400))) score += 2;
  }
  if (agent.name?.length >= 2 && goal.includes(agent.name)) score += 35;
  if (agent.title?.length >= 2 && goal.includes(agent.title)) score += 15;
  if (agent.id && goal.includes('@' + agent.id)) score += 50;
  if (agent.provider && goal.toLowerCase().includes(agent.provider)) score += 4;
  return score;
}

export type RoutingTask = Pick<
  TaskRecord,
  'roomId' | 'agentId' | 'status' | 'reviewOf' | 'reworkOf' | 'review'
>;

/**
 * Keep the preview and server ranking deterministic. Busy members lose ties, not their expertise.
 * With engine states, `blocked` says why a member's engine cannot run now, and a loaded engine
 * loses ties to an idle one.
 */
export function rankSpecialists(
  room: RoomConfig,
  goal: string,
  history: readonly RoutingTask[] = [],
  engines?: EngineStates,
  now = Date.now(),
) {
  const records = history
    .filter((t) => t.roomId === room.id && !t.reviewOf && !t.reworkOf)
    .slice(0, 50);
  return collaborationWorkers(room)
    .map((agent) => {
      const engine = engines?.[agent.provider];
      const engineLoad = engine ? engine.running + engine.queued : 0;
      const tasks = records.filter((t) => t.agentId === agent.id);
      const load = tasks.filter((t) =>
        ['running', 'waiting_approval', 'queued'].includes(t.status),
      ).length;
      const done = tasks.filter(
        (t) =>
          t.status === 'completed' ||
          t.status === 'failed' ||
          t.status === 'stalled',
      );
      const passed = done.filter(
        (t) =>
          t.status === 'completed' &&
          (!t.review || t.review.status === 'passed'),
      ).length;
      const fit = expertiseScore(agent, goal);
      return {
        agent,
        fit,
        blocked: engineBlock(engine, now),
        score:
          fit -
          Math.min(load, 3) * 3 -
          Math.min(engineLoad, 4) * 0.5 +
          (passed + 1) / (done.length + 2),
      };
    })
    .sort((a, b) => b.score - a.score);
}

const intent: [ExecutionMode, RegExp, string][] = [
  [
    'solo',
    /独立执行|无需分工|不要(?:派发|分工|拆分|协作|派单)|单独(?:处理|完成)|只让|仅让|\bsolo\b/i,
    '要求由一位成员独立处理',
  ],
  [
    'supervisor',
    /主管(?:派发|分配|安排|决定|统筹)|交给主管|主管自行|\bsupervisor\b/i,
    '指定由主管安排任务',
  ],
  [
    'roundtable',
    /圆桌|头脑风暴|一起讨论|(?:多|[1-3一二两三])\s*轮讨论|讨论\s*[1-3一二两三]\s*轮|各抒己见|专家会诊|辩论|讨论一下|集体讨论|\b(?:brainstorm|roundtable)\b/i,
    '需要交换观点、汇总分歧',
  ],
  [
    'arena',
    /方案(?:竞争|比选|竞赛)|独立(?:提供|提交|设计|实现).{0,16}(?:择优|对比|评选)|(?:多|[2-8二两三四五六七八]|几|不同)\s*(?:套|种|个|份|版)?\s*方案.{0,16}(?:比较|对比|择优|评审|选出)|竞标|\barena\b/i,
    '需要独立提出候选方案并择优',
  ],
  [
    'swarm',
    /自组织|自主管理任务|认领任务|自主认领|自主分工|自由协作|自己分工|\bswarm\b/i,
    '需要成员自行认领和协助',
  ],
  [
    'pipeline',
    /流水线(?!配置)|依次(?:完成|处理|执行|交接)|按(?:照)?顺序|分阶段|串行|先[^。！？\n]{1,60}(?:再|然后|最后)|(?:→|->).{1,80}(?:→|->)|\bpipeline\b/i,
    '任务存在先后顺序',
  ],
  [
    'hive',
    /蜂巢|并行(?:处理|执行|完成|开发|实现|分工|核对|协作)|同时(?:处理|完成|开发|实现)|分头|多人协作|\bin parallel\b/i,
    '独立部分适合并行处理',
  ],
];

/** Only explicit prohibitions override a write-capable manual mode. */
export function asksForReadOnly(goal: string) {
  return /只读(?:分析|调研|检查|讨论|评审|查看)|(?:^|[\s，。！？,])(?:请|仅)?只读(?:模式)?(?:[，,。！\s]|$)|(?:不要|无需|禁止|别|请勿|不需要)(?:做任何|进行任何|直接|实际|进行)?(?:改动|编辑文件|修改(?:任何)?(?:文件|代码|项目)?|写入|落地|执行(?!测试|命令|脚本))|(?:只|仅)(?:分析|讨论|调研|给(?:出)?方案|给建议|要总结|做评审)|\bread.only (?:review|analysis|mode)\b|\b(?:do not|don't|no) (?:edit|write|modify|make changes|changes)\b/i.test(
    goal,
  );
}

function requestedNumber(goal: string, pattern: RegExp) {
  const token = pattern.exec(goal)?.[1];
  if (!token) return undefined;
  return (
    Number(token) || '〇一二三四五六七八'.indexOf(token.replace('两', '二'))
  );
}

function autoMode(goal: string, fits: number) {
  for (const [mode, pattern, reason] of intent) {
    if (pattern.test(goal)) return { mode, reason };
  }
  if (
    fits >= 2 &&
    /以及|同时|分别|和|与|、|[;；\n]|\band\b/i.test(goal) &&
    !/解释|区别|是什么|为什么|如何|请问|怎么|只读|分析一下|总结一下|不要修改|无需执行/i.test(
      goal,
    )
  ) {
    return {
      mode: 'hive' as const,
      reason: '目标涉及多个成员的职责，可分开处理',
    };
  }
  if (
    /拆解|拆分|委派|制定计划|端到端|协调团队|项目规划|全流程|复杂任务/.test(
      goal,
    ) ||
    goal.length > 650
  ) {
    return {
      mode: 'supervisor' as const,
      reason: '任务较复杂，由主管判断如何拆解',
    };
  }
  return { mode: 'solo' as const, reason: '单项任务可由一位成员处理' };
}

/** One member per engine first, so a comparison shows what each engine makes of the same task. */
function oneFromEachEngine(agents: AgentProfile[]) {
  const seen = new Set<string>();
  const first: AgentProfile[] = [];
  const rest: AgentProfile[] = [];
  for (const agent of agents) {
    if (seen.has(agent.provider)) rest.push(agent);
    else {
      seen.add(agent.provider);
      first.push(agent);
    }
  }
  return { first, rest };
}

/**
 * A manual, invalid roster is never silently expanded or changed by the server. Automatic
 * routing passes over members whose engine cannot run right now and names them in `skipped`.
 */
export function planCollaboration(
  room: RoomConfig,
  goal: string,
  options: CollaborationOptions,
  history: readonly RoutingTask[] = [],
  engines?: EngineStates,
  now = Date.now(),
): CollaborationPlan {
  const plan = route(room, goal, options, history, engines, now);
  if (!engines || options.mode !== 'auto') return plan;
  const blocked = new Map(
    rankSpecialists(room, goal, history, engines, now)
      .filter((r) => r.blocked)
      .map((r) => [r.agent.id, r] as const),
  );
  if (!blocked.size) return plan;
  // Whoever the same request would have reached with every engine running was passed over.
  const skipped = route(room, goal, options, history)
    .memberIds.filter((id) => blocked.has(id) && !plan.memberIds.includes(id))
    .map((id) => {
      const { agent, blocked: why } = blocked.get(id)!;
      return {
        agentId: id,
        reason: `${agent.name}（${engineName(agent.provider)}：${why}）`,
      };
    });
  if (!skipped.length) return plan;
  return {
    ...plan,
    skipped,
    reason: `${plan.reason}；已跳过 ${skipped.map((s) => s.reason).join('、')}`,
  };
}

function route(
  room: RoomConfig,
  goal: string,
  options: CollaborationOptions,
  history: readonly RoutingTask[],
  engines?: EngineStates,
  now = Date.now(),
): CollaborationPlan {
  if (!isCollaborationOptions(options))
    throw new Error('协作设置格式不正确，请重新选择。');
  const lead = room.agents.find(
    (a) => a.id === room.leadAgentId && a.roleType === 'lead',
  );
  if (!lead) throw new Error('当前工作区没有可用的主管。');
  const requestedMode = options.mode;
  const rank = (text: string) => {
    const all = rankSpecialists(room, text, history, engines, now);
    // Only automatic routing avoids an engine; a roster the user chose stays as chosen.
    return requestedMode === 'auto' ? all.filter((r) => !r.blocked) : all;
  };
  const ranked = rank(goal);
  const workers =
    requestedMode === 'auto'
      ? ranked.map((r) => r.agent)
      : collaborationWorkers(room);
  const fits = ranked.filter((a) => a.fit >= 10);
  if (requestedMode === 'auto' && options.memberIds)
    throw new Error('自动模式根据当前成员动态选择，请勿指定成员。');
  let mode: ExecutionMode;
  let reason: string;
  if (requestedMode === 'auto') {
    const picked = options.singleOnly
      ? { mode: 'solo' as const, reason: '已限制为单人智能路由' }
      : autoMode(goal, fits.length);
    mode = picked.mode;
    reason = picked.reason;
    if (isTeamMode(mode) && workers.length < 2) {
      mode = 'solo';
      reason = '专员不足两位，改由一位成员处理';
    }
  } else {
    mode = requestedMode;
    reason = '手动选择' + MODE_LABELS[mode];
  }
  const readOnly =
    asksForReadOnly(goal) ||
    mode === 'roundtable' ||
    (mode === 'arena' && options.arenaOutput !== 'implementation');
  if (mode === 'arena' && options.arenaOutput === 'implementation' && readOnly)
    throw new Error('目标要求只读，请将候选内容改为只读提案。');
  if (mode === 'supervisor') {
    if (options.memberIds) throw new Error('主管派发模式由主管安排成员。');
    return { requestedMode, mode, readOnly, memberIds: [lead.id], reason };
  }
  if (mode === 'solo') {
    if (options.memberIds && options.memberIds.length !== 1)
      throw new Error('独立执行只能选择一位成员。');
    const selected = options.memberIds?.[0];
    const best = ranked[0];
    const target = selected
      ? room.agents.find((a) => a.id === selected)
      : requestedMode === 'auto' &&
          best?.fit >= 4 &&
          !goal.includes('@' + lead.id) &&
          !(lead.name && goal.includes(lead.name))
        ? best.agent
        : lead;
    if (!target || (target.id !== lead.id && target.roleType !== 'worker'))
      throw new Error('指定成员已不可用，请重新选择。');
    if (requestedMode === 'auto' && target !== lead && !options.singleOnly)
      reason = '职责匹配' + (target.title ? ' · ' + target.title : '');
    return { requestedMode, mode, readOnly, memberIds: [target.id], reason };
  }
  const auto = requestedMode === 'auto';
  const maxCount = options.maxMembers ?? (auto ? 4 : COLLABORATION_LIMIT);
  const preferred = auto
    ? requestedNumber(
        goal,
        mode === 'arena'
          ? /(?<!\d)([2-8二两三四五六七八])\s*(?:套|种|个|份|版)?\s*(?:独立)?方案/
          : /(?<!\d)([2-8二两三四五六七八])\s*(?:位|名|个)\s*(?:不同的)?(?:成员|专员|专家|同事|agents?)/i,
      )
    : undefined;
  const count = Math.min(maxCount, preferred ?? maxCount);
  const rounds =
    mode === 'roundtable'
      ? (options.rounds ??
        (auto
          ? requestedNumber(goal, /(?<!\d)([1-3一二两三])\s*轮/)
          : undefined) ??
        2)
      : undefined;
  const available =
    requestedMode === 'auto' ? ranked.map((r) => r.agent) : workers;
  const pool =
    requestedMode === 'auto' &&
    mode === 'hive' &&
    !preferred &&
    fits.length >= 2
      ? fits.map((r) => r.agent)
      : available;
  let memberIds = options.memberIds ?? pool.slice(0, count).map((a) => a.id);
  if (mode === 'arena' && !options.memberIds) {
    const { first, rest } = oneFromEachEngine(ranked.map((r) => r.agent));
    const wanted = Math.min(count, preferred ?? Math.max(2, first.length));
    memberIds = [...first, ...rest].slice(0, wanted).map((a) => a.id);
  }
  if (requestedMode === 'auto' && mode === 'pipeline') {
    const parts = goal.split(/然后|接着|最后|再|之后|[→>；;\n]/);
    const order = new Set<string>();
    for (const part of parts.slice(0, COLLABORATION_LIMIT)) {
      const next = rank(part).find(
        (r) => r.fit >= 10 && !order.has(r.agent.id),
      );
      if (next) order.add(next.agent.id);
    }
    memberIds = [...new Set([...order, ...memberIds])].slice(
      0,
      order.size >= 2 ? Math.min(order.size, count) : count,
    );
  }
  if (memberIds.length < 2)
    throw new Error(MODE_LABELS[mode] + '需要至少两位专员。');
  if (memberIds.some((id) => !workers.some((a) => a.id === id)))
    throw new Error('协作成员已变化，请重新选择当前工作区的专员。');
  if (options.stages?.some((s) => !memberIds.includes(s.agentId)))
    throw new Error('流水线步骤与所选成员不一致。');
  if (preferred && memberIds.length < preferred)
    reason += `，当前可安排 ${memberIds.length} 人`;
  return { requestedMode, mode, readOnly, memberIds, rounds, reason };
}
/** Stable task order when parallel adapters start out of sequence. Keep legacy assignments in their original order. */
export function compareCollaborationSteps(a: TaskRecord, b: TaskRecord) {
  const x = a.collaboration?.step;
  const y = b.collaboration?.step;
  if (!x || !y) return 0;
  const phase = (kind: typeof x.kind) =>
    kind === 'claim' ? 0 : kind === 'help' ? 2 : 1;
  return (
    phase(x.kind) - phase(y.kind) ||
    (x.round ?? 0) - (y.round ?? 0) ||
    x.index - y.index
  );
}

const REASSIGN_MAX = 3;

type ReassignableTask = Pick<
  TaskRecord,
  | 'roomId'
  | 'agentId'
  | 'provider'
  | 'status'
  | 'prompt'
  | 'engineFailure'
  | 'changedFiles'
  | 'reviewOf'
  | 'reworkOf'
  | 'collaboration'
  | 'peer'
>;

/** Why a task cannot be given to a member on another engine, or undefined when it can. */
export function reassignBlock(
  room: RoomConfig,
  task: ReassignableTask,
): string | undefined {
  if (task.roomId !== room.id) return '任务不属于当前工作区。';
  if (task.status !== 'failed' || !task.engineFailure)
    return '只有因引擎原因失败的任务可以改派。';
  if (task.engineFailure.reassignedTo) return '这项任务已经改派过。';
  if (task.changedFiles?.length)
    return '这项任务已有文件改动，请先处理改动再重新派发。';
  if (task.agentId === room.leadAgentId)
    return '主管的任务不能改派，请更换主管的引擎后重试。';
  if (
    task.reviewOf ||
    task.reworkOf ||
    task.collaboration?.step ||
    task.peer?.kind === 'consult'
  )
    return '复查、返工、咨询和协作步骤由系统管理，不能改派。';
  return undefined;
}

/**
 * Members who could take over a task that failed because of its engine: specialists on another
 * engine that can run now, best match first. Empty when the task is not eligible, for example
 * because it already changed files or belongs to a step the system manages.
 */
export function reassignCandidates(
  room: RoomConfig,
  task: ReassignableTask,
  engines?: EngineStates,
  history: readonly RoutingTask[] = [],
  now = Date.now(),
): AgentProfile[] {
  if (reassignBlock(room, task)) return [];
  return rankSpecialists(room, task.prompt, history, engines, now)
    .filter(
      (r) =>
        !r.blocked &&
        r.agent.id !== task.agentId &&
        r.agent.provider !== task.provider,
    )
    .slice(0, REASSIGN_MAX)
    .map((r) => r.agent);
}
