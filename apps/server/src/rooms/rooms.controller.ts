import { CLI_PROVIDERS } from '@agent-office/shared';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sanitizeCliIdentifier } from '../common/fs-safety';
import { OfficeGateway } from '../gateway/office.gateway';
import { getServerSessionToken } from '../common/local-auth';
import { MemoryService } from '../memory/memory.service';
import { RuntimeService } from '../runtime/runtime.service';
import { WorktreeService } from '../runtime/worktree.service';
import { StateStoreService } from '../store/state-store.service';
import {
  AddAgentDto,
  BroadcastDto,
  CancelPeerDto,
  CreateRoomDto,
  CreateStandaloneStudioDto,
  DispatchTaskDto,
  EvolvePlaybookDto,
  McpServerDto,
  PassThroughDto,
  PeerRequestDto,
  ReassignTaskDto,
  RecordMemoryDto,
  ReworkTaskDto,
  RequestApprovalDto,
  ResolveApprovalDto,
  RunAgentDto,
  StopAgentDto,
  ToggleEnabledDto,
  UpdateAgentDto,
  UpdateAgentMemoryDto,
  UpdateRoomDto,
  UpsertSkillDto,
  WaitApprovalDto,
  WaitForTasksDto,
} from './dto';
import { parseIntQuery, parseOptionalIntQuery } from './query-params';
import { RoomsService } from './rooms.service';

/**
 * `/api/*` REST surface. Bodies are DTO classes checked by the global `ValidationPipe`
 * (`whitelist: true`, unknown fields are stripped, not rejected); the explicit checks kept here
 * cover trimmed-empty strings and length limits that decorators do not express.
 */
@Controller('api')
export class RoomsController {
  private readonly memory: MemoryService;

  constructor(
    private readonly roomsService: RoomsService,
    private readonly runtimeService: RuntimeService,
    private readonly worktreeService: WorktreeService,
    @Optional() memoryService?: MemoryService,
    @Optional() private readonly stateStore?: StateStoreService,
    @Optional() private readonly gateway?: OfficeGateway,
  ) {
    this.memory = memoryService ?? new MemoryService();
  }

  @Get('health')
  async health(
    @Query('fast') fast?: string,
    @Query('refresh') refresh?: string,
  ) {
    if (fast === '1' || fast === 'true') {
      const cached = this.runtimeService.getCachedProviders();
      // Token bootstrap and MCP clients must not launch model CLIs. The UI explicitly
      // requests a full health check when it connects or the user presses refresh.
      return {
        ok: true,
        sessionToken: getServerSessionToken(),
        providers:
          cached ??
          Object.fromEntries(
            CLI_PROVIDERS.map((id) => [id, { available: false }]),
          ),
      };
    }
    const providers = await this.runtimeService.checkProviders(refresh === '1');
    return {
      ok: true,
      sessionToken: getServerSessionToken(),
      providers,
    };
  }

  @Get('rooms')
  listRooms() {
    return this.roomsService.listRooms();
  }

  @Post('rooms')
  createRoom(@Body() dto: CreateRoomDto) {
    return this.roomsService.createRoom(
      dto,
      this.runtimeService.getCachedProviders(true)?.[
        dto.leadProvider ?? 'antigravity'
      ],
    );
  }

  /**
   * Re-initializes clean starter workspaces and clears stale test records.
   */
  @Post('rooms/init-defaults')
  initDefaultRooms() {
    return this.roomsService.resetToDefaultWorkspaces();
  }

  /**
   * 1-click preset to create or update the Standalone Website Optimization Studio.
   */
  @Post('rooms/presets/standalone-site')
  createStandaloneStudio(@Body() dto: CreateStandaloneStudioDto) {
    return this.roomsService.createStandaloneSiteStudio(dto);
  }

  /**
   * Broadcasts a goal to the Lead agent of EVERY workspace in parallel (used by Building Overview).
   */
  @Post('rooms/broadcast')
  async broadcastToAllLeads(@Body() body: BroadcastDto) {
    if (!body?.prompt?.trim()) {
      throw new BadRequestException('prompt is required');
    }
    const rooms = this.roomsService.listRooms();
    const prompt = body.prompt.trim();

    const settled = await Promise.allSettled(
      rooms.map(async (room) => {
        const lead =
          room.agents.find((a) => a.id === room.leadAgentId) ?? room.agents[0];
        if (!lead) {
          throw new NotFoundException(`No lead agent in room ${room.name}`);
        }
        const { task } = await this.runtimeService.dispatchTask(room, lead, {
          prompt,
          routeMode: 'router',
          mandate: body.mandate,
          async: true,
        });
        return {
          roomId: room.id,
          roomName: room.name,
          leadId: lead.id,
          leadName: lead.name,
          task,
        };
      }),
    );

    const results = settled.map((item, idx) => {
      const room = rooms[idx];
      if (item.status === 'fulfilled') {
        return { ok: true as const, ...item.value };
      }
      return {
        ok: false as const,
        roomId: room.id,
        roomName: room.name,
        error:
          item.reason instanceof Error
            ? item.reason.message
            : String(item.reason),
      };
    });

    return {
      totalRooms: rooms.length,
      dispatchedCount: results.filter((r) => r.ok).length,
      results,
    };
  }

  @Get('rooms/:roomId')
  getRoom(@Param('roomId') roomId: string) {
    return this.roomsService.getRoom(roomId);
  }

  @Patch('rooms/:roomId')
  updateRoom(@Param('roomId') roomId: string, @Body() dto: UpdateRoomDto) {
    return this.roomsService.updateRoom(roomId, dto);
  }

  @Delete('rooms/:roomId')
  removeRoom(@Param('roomId') roomId: string) {
    return this.roomsService.removeRoom(roomId);
  }

  @Get('rooms/:roomId/files')
  listFiles(@Param('roomId') roomId: string, @Query('path') subPath?: string) {
    return this.roomsService.listRoomFiles(roomId, subPath ?? '');
  }

  @Get('rooms/:roomId/file-content')
  readFileContent(
    @Param('roomId') roomId: string,
    @Query('path') filePath?: string,
  ) {
    return this.roomsService.readRoomFilePreview(roomId, filePath ?? '');
  }

  @Post('rooms/:roomId/agents')
  addAgent(@Param('roomId') roomId: string, @Body() dto: AddAgentDto) {
    return this.roomsService.addAgent(
      roomId,
      dto,
      this.runtimeService.getCachedProviders(true)?.[dto.provider],
    );
  }

  @Patch('rooms/:roomId/agents/:agentId')
  updateAgent(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() dto: UpdateAgentDto,
  ) {
    return this.roomsService.updateAgent(
      roomId,
      agentId,
      dto,
      this.runtimeService.getCachedProviders(true) ?? undefined,
    );
  }

  @Delete('rooms/:roomId/agents/:agentId')
  removeAgent(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
  ) {
    return this.roomsService.removeAgent(roomId, agentId);
  }

  /**
   * Backward-compatible synchronous/optional-async run endpoint.
   */
  @Post('rooms/:roomId/agents/:agentId/run')
  async runAgent(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() body: RunAgentDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) {
      throw new NotFoundException(
        `Agent ${agentId} not found in room ${roomId}`,
      );
    }
    if (!body?.prompt?.trim()) {
      throw new BadRequestException('prompt is required');
    }

    if (body.async) {
      const { task } = await this.runtimeService.dispatchTask(room, agent, {
        prompt: body.prompt,
        routeMode: body.routeMode,
        mandate: body.mandate,
        isolateWorktree: body.isolateWorktree,
        autoWakeLead: body.autoWakeLead,
        parentTaskId: body.parentTaskId,
        async: true,
      });
      return {
        success: true,
        output: `任务已异步派发 (taskId: ${task.id})`,
        taskId: task.id,
        logPath: task.logPath,
        worktreePath: task.worktreePath,
        worktreeBranch: task.worktreeBranch,
        task,
      };
    }

    return this.runtimeService.runAgentTask({
      room,
      agent,
      prompt: body.prompt,
      routeMode: body.routeMode,
      mandate: body.mandate,
    });
  }

  /**
   * Super-Agent Non-Blocking Dispatch & Subscription Pass-Through endpoint.
   */
  @Post('rooms/:roomId/agents/:agentId/dispatch')
  dispatchAgentTask(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() body: DispatchTaskDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) {
      throw new NotFoundException(
        `Agent ${agentId} not found in room ${roomId}`,
      );
    }
    if (!body?.prompt?.trim()) {
      throw new BadRequestException('prompt is required');
    }
    return this.runtimeService.dispatchTask(room, agent, {
      prompt: body.prompt,
      hive: body.hive,
      collaboration: body.collaboration,
      routeMode: body.routeMode,
      parentTaskId: body.parentTaskId,
      goalId: body.goalId,
      mandate: body.mandate,
      isolateWorktree: body.isolateWorktree,
      autoWakeLead: body.autoWakeLead,
      sessionId: sanitizeCliIdentifier(body.sessionId, 'sessionId'),
      dependsOn: body.dependsOn,
      expectedFiles: body.expectedFiles,
      verifyCommand: body.verifyCommand,
      handoffNotes: body.handoffNotes,
      async: body.async ?? true,
    });
  }

  /**
   * Explicit Subscription Pass-Through Fast-Path: skips Lead Router and routes
   * directly to the target Worker's persistent session & active worktree.
   */
  @Post('rooms/:roomId/agents/:agentId/pass-through')
  passThroughToWorker(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() body: PassThroughDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) {
      throw new NotFoundException(
        `Agent ${agentId} not found in room ${roomId}`,
      );
    }
    if (!body?.prompt?.trim()) {
      throw new BadRequestException('prompt is required');
    }
    return this.runtimeService.dispatchTask(room, agent, {
      prompt: body.prompt,
      routeMode: 'pass_through',
      isolateWorktree: body.isolateWorktree,
      async: body.async ?? true,
    });
  }

  @Post('rooms/:roomId/agents/:agentId/stop')
  async stopAgent(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() body: StopAgentDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) {
      throw new NotFoundException(
        `Agent ${agentId} not found in room ${roomId}`,
      );
    }
    await this.runtimeService.stopAgentTask(
      agent.provider,
      roomId,
      agentId,
      body?.taskId,
    );
    return { stopped: true };
  }

  @Post('rooms/:roomId/agents/:agentId/reset-session')
  resetAgentSession(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
  ) {
    const room = this.roomsService.getRoom(roomId);
    const agent = room.agents.find((a) => a.id === agentId);
    if (!agent) {
      throw new NotFoundException(
        `Agent ${agentId} not found in room ${roomId}`,
      );
    }
    return this.runtimeService.resetAgentSession(room, agentId);
  }

  // -------------------- Agent Folder Long-Term Memory & Self-Optimization --------------------

  @Get('rooms/:roomId/agents/:agentId/memory')
  getAgentMemory(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
  ) {
    const room = this.roomsService.getRoom(roomId);
    const session = this.stateStore?.getAgentSession(roomId, agentId);
    return this.memory.getAgentMemorySnapshot(room, agentId, {
      sessionId: session?.sessionId,
    });
  }

  @Put('rooms/:roomId/agents/:agentId/memory')
  updateAgentMemory(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() body: UpdateAgentMemoryDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    const session = this.stateStore?.getAgentSession(roomId, agentId);
    const patch = {
      sharedMemory: body?.sharedMemory,
      playbook: body?.playbook,
      memory: body?.memory,
    };
    return this.memory.updateAgentMemoryFiles(room, agentId, patch, {
      sessionId: session?.sessionId,
    });
  }

  @Post('rooms/:roomId/agents/:agentId/memory/record')
  async recordAgentMemory(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() body: RecordMemoryDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    if (!body?.content?.trim()) {
      throw new BadRequestException('content is required');
    }
    if (
      body.scope !== undefined &&
      body.scope !== 'self' &&
      body.scope !== 'shared'
    ) {
      throw new BadRequestException('scope must be self or shared');
    }
    if (body.content.length > 8000) {
      throw new BadRequestException('memory content exceeds max length (8000)');
    }
    const targetId =
      room.agents.find((a) => a.id === agentId)?.id ?? room.leadAgentId;
    const agent = room.agents.find((a) => a.id === targetId);
    const res = await this.memory.recordMemory(room, targetId, {
      scope: body.scope ?? 'self',
      section: body.section,
      content: body.content,
      taskId: body.taskId,
      kind: body.kind,
    });
    if (agent && this.gateway) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: agent.id,
        provider: agent.provider,
        taskId: body.taskId,
        status: 'writing',
        bubbleText:
          body.scope === 'shared'
            ? `已更新团队公共记忆: ${body.content.slice(0, 28)}…`
            : `已写入个人长期记忆: ${body.content.slice(0, 28)}…`,
      });
    }
    return res;
  }

  @Post('rooms/:roomId/agents/:agentId/memory/playbook')
  async evolveAgentPlaybook(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Body() body: EvolvePlaybookDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    if (!body?.rule?.trim()) {
      throw new BadRequestException('rule is required');
    }
    if (body.rule.length > 4000) {
      throw new BadRequestException('playbook rule exceeds max length (4000)');
    }
    const targetId =
      room.agents.find((a) => a.id === agentId)?.id ?? room.leadAgentId;
    const agent = room.agents.find((a) => a.id === targetId);
    const res = await this.memory.evolvePlaybook(room, targetId, {
      rule: body.rule,
      reason: body.reason,
      taskId: body.taskId,
    });
    if (agent && this.gateway) {
      this.gateway.broadcast({
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        roomId: room.id,
        agentId: agent.id,
        provider: agent.provider,
        taskId: body.taskId,
        status: 'writing',
        bubbleText: `自我进化 SOP: ${body.rule.slice(0, 30)}…`,
      });
    }
    return res;
  }

  @Get('rooms/:roomId/agents/:agentId/memory/lessons')
  recallAgentLessons(
    @Param('roomId') roomId: string,
    @Param('agentId') agentId: string,
    @Query('keyword') keyword?: string,
    @Query('limit') limit?: string,
    @Query('all') all?: string,
  ) {
    const room = this.roomsService.getRoom(roomId);
    return this.memory.recallLessons(room, agentId, {
      keyword,
      limit: parseIntQuery(limit, 20, { min: 1, max: 100 }),
      includeAllAgents: all === 'true',
    });
  }

  // -------------------- Tasks & Chain of Recall Endpoints --------------------

  @Get('goals')
  listGoals(
    @Query('q') query?: string,
    @Query('limit') limit?: string,
    @Query('before') before?: string,
  ) {
    if (
      (query !== undefined &&
        (typeof query !== 'string' || query.length > 200)) ||
      (before !== undefined &&
        (typeof before !== 'string' || before.length > 128))
    ) {
      throw new BadRequestException('目标查询参数无效。');
    }
    return this.runtimeService.listGoals(
      this.roomsService.listRooms(),
      query ?? '',
      parseIntQuery(limit, 30, { min: 1, max: 80 }),
      before,
    );
  }

  @Get('rooms/:roomId/goals/:goalId')
  goalHistory(
    @Param('roomId') roomId: string,
    @Param('goalId') goalId: string,
    @Query('before') before?: string,
  ) {
    this.roomsService.getRoom(roomId);
    if (
      before !== undefined &&
      (typeof before !== 'string' || before.length > 128)
    )
      throw new BadRequestException('历史记录位置无效。');
    return this.runtimeService.goalHistory(roomId, goalId, before);
  }

  @Get('rooms/:roomId/tasks')
  listTasks(
    @Param('roomId') roomId: string,
    @Query('limit') limit?: string,
    @Query('agentId') agentId?: string,
  ) {
    this.roomsService.getRoom(roomId);
    return this.runtimeService.listRoomTasks(
      roomId,
      parseIntQuery(limit, 50, { min: 1, max: 500 }),
      typeof agentId === 'string' && agentId.trim()
        ? agentId.trim()
        : undefined,
    );
  }

  @Post('rooms/:roomId/tasks/wait')
  waitForTasks(@Param('roomId') roomId: string, @Body() body: WaitForTasksDto) {
    const room = this.roomsService.getRoom(roomId);
    if (body?.taskIds !== undefined && !Array.isArray(body.taskIds)) {
      throw new BadRequestException('taskIds must be an array of task IDs');
    }
    return this.runtimeService.waitForTasks(room, {
      taskIds: body?.taskIds,
      waiterTaskId: body?.waiterTaskId,
      timeoutMs: body?.timeoutMs,
      returnWhen: body?.returnWhen,
    });
  }

  @Get('rooms/:roomId/tasks/:taskId')
  getTask(@Param('roomId') roomId: string, @Param('taskId') taskId: string) {
    this.roomsService.getRoom(roomId);
    return this.runtimeService.getTaskOrThrow(roomId, taskId);
  }

  @Get('rooms/:roomId/tasks/:taskId/delivery')
  getDeliverySummary(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    this.roomsService.getRoom(roomId);
    return this.runtimeService.getDeliverySummary(roomId, taskId);
  }

  @Get('rooms/:roomId/tasks/:taskId/detail')
  getTaskDetail(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    this.roomsService.getRoom(roomId);
    return this.runtimeService.getTaskDetail(roomId, taskId);
  }

  @Get('rooms/:roomId/tasks/:taskId/log')
  recallTaskLog(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
    @Query('grep') grep?: string,
  ) {
    this.roomsService.getRoom(roomId);
    return this.runtimeService.recallTaskLog(roomId, taskId, {
      offsetLines: parseOptionalIntQuery(offset, { min: 0 }),
      limitLines: parseOptionalIntQuery(limit, { min: 1 }),
      grep,
    });
  }

  @Delete('rooms/:roomId/tasks/:taskId/worktree')
  async cleanupTaskWorktree(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    const room = this.roomsService.getRoom(roomId);
    return this.runtimeService.cleanupTaskWorktree(room, taskId);
  }

  @Get('rooms/:roomId/tasks/:taskId/diff')
  async getTaskWorktreeDiff(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    this.roomsService.getRoom(roomId);
    const task = this.runtimeService.getTaskOrThrow(roomId, taskId);
    return this.worktreeService.getWorktreeDiff(
      task.id,
      task.worktreePath,
      task.worktreeBranch,
    );
  }

  @Post('rooms/:roomId/tasks/:taskId/resume')
  resumeTask(@Param('roomId') roomId: string, @Param('taskId') taskId: string) {
    return this.runtimeService.resumeTask(
      this.roomsService.getRoom(roomId),
      taskId,
    );
  }

  @Post('rooms/:roomId/tasks/:taskId/dismiss')
  dismissInterrupted(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    return this.runtimeService.dismissInterrupted(
      this.roomsService.getRoom(roomId),
      taskId,
    );
  }

  @Post('rooms/:roomId/tasks/:taskId/review')
  reviewTask(@Param('roomId') roomId: string, @Param('taskId') taskId: string) {
    return this.runtimeService.reviewTask(
      this.roomsService.getRoom(roomId),
      taskId,
    );
  }

  @Post('rooms/:roomId/tasks/:taskId/rework')
  reworkTask(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
    @Body() body?: ReworkTaskDto,
  ) {
    return this.runtimeService.reworkTask(
      this.roomsService.getRoom(roomId),
      taskId,
      body?.comments,
    );
  }

  @Post('rooms/:roomId/tasks/:taskId/merge')
  async mergeTaskWorktree(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    const room = this.roomsService.getRoom(roomId);
    return this.runtimeService.mergeTaskWorktree(room, taskId);
  }

  @Post('rooms/:roomId/tasks/:taskId/rollback')
  async rollbackTaskWorktree(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    const room = this.roomsService.getRoom(roomId);
    return this.runtimeService.rollbackTaskWorktree(room, taskId);
  }

  // -------------------- Colleague questions, handoffs and closing summaries --------------------

  /** A specialist's running task asks a colleague or hands work over; the runtime checks every rule. */
  @Post('rooms/:roomId/peer')
  requestPeer(@Param('roomId') roomId: string, @Body() body: PeerRequestDto) {
    return this.runtimeService.requestPeer(this.roomsService.getRoom(roomId), {
      kind: body.kind,
      fromTaskId: body.fromTaskId,
      fromAgentId: body.fromAgentId,
      toAgentId: body.toAgentId,
      prompt: body.prompt,
      expectedFiles: body.expectedFiles,
      verifyCommand: body.verifyCommand,
      handoffNotes: body.handoffNotes,
    });
  }

  @Post('rooms/:roomId/peer/:taskId/cancel')
  cancelPeerConsult(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
    @Body() body: CancelPeerDto,
  ) {
    return this.runtimeService.cancelPeerConsult(
      this.roomsService.getRoom(roomId),
      taskId,
      body.fromTaskId,
    );
  }

  @Post('rooms/:roomId/tasks/:taskId/summarize')
  summarizeTask(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
  ) {
    return this.runtimeService.summarizeTask(
      this.roomsService.getRoom(roomId),
      taskId,
    );
  }

  // -------------------- Engines --------------------

  /** Availability, load and recent failures per engine. Reads cached probes; starts no CLI. */
  @Get('rooms/:roomId/engines')
  listEngines(@Param('roomId') roomId: string) {
    this.roomsService.getRoom(roomId);
    return this.runtimeService.engineStates();
  }

  /** Gives a task that failed because of its engine to a member on another engine. */
  @Post('rooms/:roomId/tasks/:taskId/reassign')
  reassignTask(
    @Param('roomId') roomId: string,
    @Param('taskId') taskId: string,
    @Body() body: ReassignTaskDto,
  ) {
    return this.runtimeService.reassignTask(
      this.roomsService.getRoom(roomId),
      taskId,
      body.agentId,
    );
  }

  // -------------------- Mandate / Human Approvals Endpoints --------------------

  @Get('rooms/:roomId/approvals')
  listApprovals(
    @Param('roomId') roomId: string,
    @Query('pending') pending?: string,
  ) {
    this.roomsService.getRoom(roomId);
    return this.runtimeService.listRoomApprovals(roomId, pending === 'true');
  }

  @Post('rooms/:roomId/approvals')
  requestApproval(
    @Param('roomId') roomId: string,
    @Body() body: RequestApprovalDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    if (!body?.question?.trim()) {
      throw new BadRequestException('question is required');
    }
    const targetId = body.agentId ?? room.leadAgentId;
    const agent = room.agents.find((a) => a.id === targetId) ?? room.agents[0];
    if (!agent) {
      throw new NotFoundException('No agent found in room');
    }
    return this.runtimeService.requestApproval(room, agent, {
      question: body.question.trim(),
      taskId: body.taskId,
      wait: body.wait,
      timeoutMs: body.timeoutMs,
    });
  }

  @Post('rooms/:roomId/approvals/:approvalId/wait')
  waitApproval(
    @Param('roomId') roomId: string,
    @Param('approvalId') approvalId: string,
    @Body() body: WaitApprovalDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    return this.runtimeService.waitApproval(room, approvalId, body?.timeoutMs);
  }

  @Post('rooms/:roomId/approvals/:approvalId/resolve')
  resolveApproval(
    @Param('roomId') roomId: string,
    @Param('approvalId') approvalId: string,
    @Body() body: ResolveApprovalDto,
  ) {
    const room = this.roomsService.getRoom(roomId);
    if (body?.decision !== 'approved' && body?.decision !== 'rejected') {
      throw new BadRequestException('decision must be approved or rejected');
    }
    return this.runtimeService.resolveApproval(
      room,
      approvalId,
      body.decision,
      body.responseText,
    );
  }

  // -------------------- Skills & MCP Endpoints --------------------

  @Post('rooms/:roomId/skills')
  upsertSkill(@Param('roomId') roomId: string, @Body() dto: UpsertSkillDto) {
    return this.roomsService.upsertSkill(roomId, dto);
  }

  @Patch('rooms/:roomId/skills/:skillId')
  toggleSkill(
    @Param('roomId') roomId: string,
    @Param('skillId') skillId: string,
    @Body() body: ToggleEnabledDto,
  ) {
    return this.roomsService.toggleSkill(roomId, skillId, body?.enabled);
  }

  @Delete('rooms/:roomId/skills/:skillId')
  removeSkill(
    @Param('roomId') roomId: string,
    @Param('skillId') skillId: string,
  ) {
    return this.roomsService.removeSkill(roomId, skillId);
  }

  @Post('rooms/:roomId/mcp')
  upsertMcp(@Param('roomId') roomId: string, @Body() body: McpServerDto) {
    return this.roomsService.upsertMcpServer(roomId, body);
  }

  @Patch('rooms/:roomId/mcp/:serverName')
  toggleMcp(
    @Param('roomId') roomId: string,
    @Param('serverName') serverName: string,
    @Body() body: ToggleEnabledDto,
  ) {
    return this.roomsService.toggleMcpServer(roomId, serverName, body?.enabled);
  }

  @Delete('rooms/:roomId/mcp/:serverName')
  removeMcp(
    @Param('roomId') roomId: string,
    @Param('serverName') serverName: string,
  ) {
    return this.roomsService.removeMcpServer(roomId, serverName);
  }
}
