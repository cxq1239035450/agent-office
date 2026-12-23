import {
  lazy,
  memo,
  Suspense,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DropdownMenu } from "radix-ui";
import type {
  AgentProfile,
  QuickPromptPreset,
  RoomConfig,
  TaskRecord,
  TerminalKind,
} from "@agent-office/shared";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  FolderClosed,
  History,
  LayoutGrid,
  MessageSquareText,
  Settings2,
  Sparkles,
  SquareTerminal,
  Terminal,
} from "lucide-react";
import { ENGINE_LABELS } from "../engines";
import { resolveSpriteKey } from "../game/pixelSprites";
import { sampleTasks } from "../game/preview";
import { useTaskReply } from "../hooks/useTaskReply";
import { appendDraftPrompt } from "../store/draftStore";
import { useAgentRuntime } from "../store/officeStore";
import { Character } from "./Character";
import { FormattedMarkdown } from "./FormattedMarkdown";
import { isActiveTask } from "./agentFeedbackModel";
import { liveStep, TASK_LABELS, taskResult } from "./roleOverview";
import { isLeadCallback, taskGoal } from "./taskPresentation";
import { Button } from "./ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

const MemberTerminal = lazy(() => import("./MemberTerminal"));

interface Props {
  room: RoomConfig;
  agent?: AgentProfile;
  tasks: TaskRecord[];
  preview: boolean;
  terminalActive: boolean;
  onTerminalChange: (active: boolean) => void;
  loading: boolean;
  prompts: QuickPromptPreset[];
  onSelect: (id: string) => void;
  onSettings: (id: string) => void;
  onOffice: () => void;
  onFeedback: () => void;
  onOpenTask: (id: string) => void;
}

const portrait = (a: AgentProfile) =>
  resolveSpriteKey(a.avatar?.sprite, a.roleType, a.provider);
const Reply = memo(FormattedMarkdown);

function insertPrompt(prompt: string) {
  appendDraftPrompt(prompt);
  document.getElementById("office-instruction")?.focus();
}

function ConversationStart({
  room,
  agent,
  preview,
  prompts,
  onSelect,
  onOffice,
}: Props & { agent: AgentProfile }) {
  const others = room.agents.filter((a) => a.id !== agent.id).slice(0, 4);
  const members = [...others];
  members.splice(Math.floor(members.length / 2), 0, agent);
  return (
    <div className="m-auto flex w-full max-w-lg flex-col items-center gap-3 px-4 py-6 text-center">
      <div
        className="flex items-end justify-center"
        role="group"
        aria-label="团队成员"
      >
        {members.map((member) =>
          member === agent ? (
            <Character
              key={member.id}
              id={portrait(member)}
              size={88}
              label={member.name}
            />
          ) : (
            <Button
              key={member.id}
              type="button"
              variant="ghost"
              className="h-auto w-12 px-0"
              title={member.name}
              aria-label={`切换到${member.name}`}
              onClick={() => onSelect(member.id)}
            >
              <Character id={portrait(member)} size={62} />
            </Button>
          ),
        )}
      </div>
      <div className="w-full">
        <h2 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
          与{agent.name}对话
        </h2>
        <p className="mt-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {agent.id === room.leadAgentId
            ? others.length
              ? `主管可以协调 ${room.agents.length - 1} 位专员共同完成任务`
              : "发送任务给主管，或在办公室添加专员"
            : "指令将直接发送给这位成员"}
        </p>
      </div>
      {!preview && prompts.length > 0 && (
        <div
          className="mt-3 flex w-full max-w-sm flex-col gap-1"
          aria-label="常用指令"
        >
          {prompts.slice(0, 3).map((item) => (
            <Button
              key={item.id}
              size="sm"
              variant="ghost"
              className="h-10 justify-start gap-3 text-muted-foreground"
              type="button"
              title={item.prompt}
              onClick={() => insertPrompt(item.prompt)}
            >
              <Sparkles aria-hidden="true" className="text-brand" />
              <span className="truncate text-foreground">{item.label}</span>
              <ArrowUpRight className="ml-auto" aria-hidden="true" />
            </Button>
          ))}
        </div>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onOffice}
        className="mt-2 text-xs"
      >
        <LayoutGrid aria-hidden="true" />
        进入 2D 办公室
      </Button>
    </div>
  );
}

function FullReply({ task }: { task: TaskRecord }) {
  const { detail, error } = useTaskReply(task);
  const text = detail?.fullResponse || task.summary;
  return (
    <>
      {text && <Reply content={text} />}
      {error && (
        <p className="text-xs text-destructive" role="alert">
          未能读取完整回复，打开任务详情可重试。
        </p>
      )}
    </>
  );
}

function Turn({
  task,
  byId,
  agent,
  preview,
  onOpenTask,
  latest,
}: Pick<Props, "preview" | "onOpenTask"> & {
  task: TaskRecord;
  agent: AgentProfile;
  byId: Map<string, TaskRecord>;
  latest: boolean;
}) {
  const active = isActiveTask(task);
  const runtime = useAgentRuntime(
    active && !preview ? task.roomId : undefined,
    task.agentId,
  );
  const step =
    runtime?.taskId === task.id ? liveStep(task, runtime) : undefined;
  const reply = step || taskResult(task, byId);
  const origin = task.reviewOf
    ? "独立复查"
    : task.reworkOf
      ? "返工修复"
      : isLeadCallback(task)
        ? "团队回执"
        : task.routeMode === "delegated"
          ? "主管派发"
          : "";
  return (
    <article className="flex min-w-0 flex-col gap-4 py-4 [overflow-wrap:anywhere]">
      <div className="max-w-[88%] self-end rounded-xl bg-muted px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap">
        {origin && (
          <span className="mb-1 block text-xs text-muted-foreground">
            {origin}
          </span>
        )}
        {taskGoal(task, byId)}
      </div>
      <div className="flex min-w-0 items-start gap-2">
        <Character id={portrait(agent)} size={34} />
        <div className="min-w-0 flex-1">
          <div className="flex min-h-8 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <strong className="font-semibold text-foreground">
              {agent.name}
            </strong>
            <time
              dateTime={task.createdAt}
              title={new Date(task.createdAt).toLocaleString("zh-CN")}
            >
              {new Date(task.createdAt).toLocaleTimeString("zh-CN", {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
            <span
              className={
                active
                  ? "text-brand"
                  : task.error
                    ? "text-destructive"
                    : undefined
              }
            >
              {TASK_LABELS[task.status]}
            </span>
            {!preview && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onOpenTask(task.id)}
              >
                任务详情
                <ChevronRight aria-hidden="true" />
              </Button>
            )}
          </div>
          {latest &&
          !preview &&
          task.status === "completed" &&
          !task.reviewOf &&
          !task.error ? (
            <FullReply key={task.completedAt} task={task} />
          ) : (
            reply && <Reply content={reply} />
          )}
        </div>
      </div>
    </article>
  );
}

/** Show the snapshot's recent turns. The feedback panel owns the full session history. */
export function MemberWorkbench(props: Props) {
  const {
    room,
    agent,
    tasks,
    preview,
    loading,
    onFeedback,
    onSettings,
    onOffice,
    onOpenTask,
    terminalActive,
    onTerminalChange,
  } = props;
  const showTerminal = !preview && !!agent && terminalActive;
  const [launchKind, setLaunchKind] = useState<TerminalKind>();
  const openTerminal = (kind: TerminalKind) => {
    setLaunchKind(kind);
    onTerminalChange(true);
  };
  const [byId, turns] = useMemo(() => {
    const source = preview ? sampleTasks(room) : tasks;
    const byId = new Map(source.map((task) => [task.id, task]));
    const turns = source
      .filter((task) => task.roomId === room.id && task.agentId === agent?.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-12);
    return [byId, turns] as const;
  }, [room, agent, tasks, preview]);
  const feed = useRef<HTMLDivElement>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const scroller = feed.current;
    const content = transcript.current;
    if (!scroller || !content) return;
    // A full reply or a live CLI event may arrive after the snapshot has rendered.
    const observer = new ResizeObserver(() => {
      if (follow.current) scroller.scrollTop = scroller.scrollHeight;
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [turns.length, showTerminal]);
  return (
    <Tabs
      className="member-bench min-h-0 flex-1 gap-0"
      aria-label="成员工作台"
      value={showTerminal ? "terminal" : "chat"}
      activationMode="manual"
      onValueChange={(value) =>
        value === "terminal" ? openTerminal("agent") : onTerminalChange(false)
      }
    >
      <header className="flex h-11 shrink-0 items-center gap-2 border-0 border-b border-solid border-border px-3 text-xs text-muted-foreground">
        <FolderClosed size={15} className="bench-folder" aria-hidden="true" />
        <span
          title={room.folderPath}
          className="bench-folder max-w-[28%] truncate"
        >
          {room.name}
        </span>
        {agent && (
          <>
            <ChevronRight
              size={13}
              className="bench-folder"
              aria-hidden="true"
            />
            <strong
              title={agent.name}
              className="truncate font-medium text-foreground"
            >
              {agent.name}
            </strong>
            {!showTerminal && (
              <span className="bench-model min-w-0 truncate">
                {agent.model || ENGINE_LABELS[agent.provider]}
              </span>
            )}
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {!preview && agent && (
            <>
              <div className="bench-modes">
                <TabsList aria-label="成员视图">
                  <TabsTrigger value="chat">
                    <MessageSquareText aria-hidden="true" />
                    对话
                  </TabsTrigger>
                  <TabsTrigger
                    value="terminal"
                    title="连接已有终端，或启动该成员的 CLI"
                  >
                    <SquareTerminal aria-hidden="true" />
                    终端
                  </TabsTrigger>
                </TabsList>
                {!showTerminal && (
                  <DropdownMenu.Root modal={false}>
                    <DropdownMenu.Trigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="选择终端类型"
                        title="选择终端类型"
                      >
                        <ChevronDown aria-hidden="true" />
                      </Button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        className="dock-quick-list bench-terminal-menu"
                        aria-label="终端类型"
                        sideOffset={6}
                        align="end"
                        collisionPadding={8}
                      >
                        <DropdownMenu.Label>
                          已有终端时继续连接
                        </DropdownMenu.Label>
                        <DropdownMenu.Item
                          onSelect={() => openTerminal("agent")}
                        >
                          <SquareTerminal size={15} aria-hidden="true" />
                          {ENGINE_LABELS[agent.provider]}
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                          onSelect={() => openTerminal("shell")}
                        >
                          <Terminal size={15} aria-hidden="true" />
                          系统 Shell
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                )}
              </div>
              <Button
                variant="ghost"
                type="button"
                size="icon-sm"
                aria-label="查看历史对话"
                title="查看历史对话"
                onClick={onFeedback}
              >
                <History aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                type="button"
                size="icon-sm"
                aria-label="成员设置"
                title="成员设置"
                onClick={() => onSettings(agent.id)}
              >
                <Settings2 aria-hidden="true" />
              </Button>
            </>
          )}
        </div>
      </header>
      {agent && !preview && (
        <TabsContent value="terminal" className="min-h-0">
          <Suspense
            fallback={
              <p role="status" className="p-4 text-sm text-muted-foreground">
                正在加载终端…
              </p>
            }
          >
            <MemberTerminal
              roomId={room.id}
              agent={agent}
              initialKind={launchKind}
            />
          </Suspense>
        </TabsContent>
      )}
      <TabsContent
        value="chat"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
        ref={feed}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current =
            el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {!agent ? (
          <Button
            variant="outline"
            className="m-auto"
            type="button"
            onClick={onOffice}
          >
            进入办公室添加成员
          </Button>
        ) : turns.length ? (
          <div
            ref={transcript}
            className="mx-auto w-full max-w-3xl px-4 py-2 sm:px-7"
            aria-label="最近对话"
          >
            {turns.map((task, i) => (
              <Turn
                key={task.id}
                task={task}
                byId={byId}
                agent={agent}
                preview={preview}
                onOpenTask={onOpenTask}
                latest={i === turns.length - 1}
              />
            ))}
          </div>
        ) : loading && !preview ? (
          <p className="m-auto text-muted-foreground" role="status">
            正在加载对话…
          </p>
        ) : (
          <ConversationStart {...props} agent={agent} />
        )}
      </TabsContent>
    </Tabs>
  );
}
