import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ENGINE_LABELS, engineTargetLabel } from "../engines";
import type {
  AgentProfile,
  AgentRuntimeState,
  AgentWorkStatus,
  RoomConfig,
  TaskRecord,
} from "@agent-office/shared";
import { resolveSpriteKey } from "../game/pixelSprites";
import { STATUS_LABELS } from "../game/buildingModel";
import { useAgentRuntime, useOfficeStore } from "../store/officeStore";
import { taskGoal } from "./taskPresentation";
import { liveStep } from "./roleOverview";
import { Icon, type IconName } from "./Icon";
import {
  isoPt,
  IsoPlant,
  IsoWorkDesk,
  pts,
  type IsoOrigin,
} from "./IsometricPrimitives";
import "../styles/studioScene.css";

interface Props {
  room: RoomConfig;
  activeTasks?: TaskRecord[];
  tasks?: TaskRecord[];
  selectedAgentId: string | null;
  preview: boolean;
  onAgent: (id: string) => void;
  onConfigureAgent?: (id: string) => void;
  onOpenFeedback?: (id: string) => void;
  onEmptySeat?: (seatNumber: number) => void;
}

function previewState(
  agent: AgentProfile,
  lead: boolean,
): { status: AgentWorkStatus; text: string } {
  if (lead) return { status: "delegating", text: "统筹分工中" };
  const sprite = agent.avatar?.sprite;
  if (sprite === "writer") return { status: "writing", text: "撰写脚本" };
  if (sprite === "designer") return { status: "writing", text: "设计界面" };
  if (sprite === "editor") return { status: "idle", text: "待命" };
  if (sprite === "ops") return { status: "waiting_approval", text: "待审批" };
  return { status: "reading", text: "检索分析" };
}

const VIEW_X = 70;
const VIEW_Y = 14;
const SVG_W = 768;
const SVG_H = 554;
const ROOM_U = 416;
const ROOM_V = 416;
const WALL_H = 98;
const SLAB_T = 10;
const ORIGIN: IsoOrigin = { cx: 454, cy: 124 };

/**
 * Balanced 3×3 Isometric workstation lattice:
 * - Seat #1 (Executive Lead): front-left executive zone (u=80, v=304)
 * - Seats #2–#9: 8 specialist stations across the open floor
 */
const LEAD_COORD: [number, number] = [80, 304];
const WORKER_COORDS: ReadonlyArray<[number, number]> = [
  [96, 194], // #2
  [212, 194], // #3
  [96, 80], // #4
  [212, 80], // #5
  [208, 310], // #6
  [328, 80], // #7
  [328, 194], // #8
  [326, 310], // #9
];

interface SeatSlot {
  seatNumber: number;
  u: number;
  v: number;
  isLead: boolean;
  agent: AgentProfile | null;
}

interface EffectiveStatus {
  status: AgentWorkStatus;
  liveText: string;
  activeTask?: TaskRecord;
}

function resolveEffectiveStatus(
  agent: AgentProfile,
  isLead: boolean,
  preview: boolean,
  runtime: AgentRuntimeState | undefined,
  activeTask: TaskRecord | undefined,
): EffectiveStatus {
  if (preview) {
    const sample = previewState(agent, isLead);
    return { status: sample.status, liveText: sample.text };
  }
  const rtBusy =
    runtime && runtime.status !== "idle" && runtime.status !== "error";
  // A seat's runtime frame may still describe an earlier task; only trust it for the active one.
  const step =
    activeTask && runtime?.taskId === activeTask.id
      ? liveStep(activeTask, runtime)
      : undefined;
  if (rtBusy && (!activeTask || step)) {
    return {
      status: runtime.status,
      liveText:
        step || runtime.bubbleText?.trim() || STATUS_LABELS[runtime.status],
      activeTask,
    };
  }
  if (activeTask) {
    if (activeTask.status === "waiting_approval") {
      return {
        status: "waiting_approval",
        liveText: "等待人工确认…",
        activeTask,
      };
    }
    if (activeTask.status === "queued") {
      return {
        status: "thinking",
        liveText: "排队等待执行…",
        activeTask,
      };
    }
    return {
      status: "thinking",
      liveText: activeTask.reviewOf
        ? "独立复查中"
        : activeTask.reworkOf
          ? "返工修复中"
          : "正在执行任务…",
      activeTask,
    };
  }
  const fallbackStatus = runtime?.status ?? "idle";
  return {
    status: fallbackStatus,
    liveText: runtime?.bubbleText?.trim() || STATUS_LABELS[fallbackStatus],
  };
}

const isWorkingStatus = (status: AgentWorkStatus) =>
  status !== "idle" && status !== "error";

const LEFT_PLANT = isoPt(ORIGIN, 26, 376, 0);
const RIGHT_PLANT = isoPt(ORIGIN, 380, 30, 0);
const FRONT_PLANT = isoPt(ORIGIN, 384, 384, 0);

/** The window frame follows the wall projection. The skyline stays upright behind the glazing. */
function StudioWindow({ left }: { left: boolean }) {
  const length = left ? ROOM_V : ROOM_U;
  const span = isoPt(ORIGIN, length, 0)[0] - ORIGIN.cx;
  const rise = length / 2;
  const frame = `matrix(1 ${rise / span} 0 1 0 0)`;
  const heights = left
    ? [38, 55, 43, 31, 65, 42, 27, 51, 33, 24, 61, 38, 48, 29, 52, 37]
    : [52, 31, 44, 26, 57, 39, 62, 32, 22, 44, 36, 59, 28, 45, 64, 30];

  return (
    <g
      transform={`translate(${ORIGIN.cx} ${ORIGIN.cy - WALL_H}) scale(${left ? -1 : 1} 1)`}
    >
      <g clipPath="url(#studioWindowClip)">
        <rect
          width={span}
          height={WALL_H}
          transform={frame}
          fill="url(#studioSky)"
        />
        <path
          d={
            left
              ? "M21 48h9v-4h8v-4h10v4h5v4h6v3H21Z M143 123h8v-5h16v-4h8v5h7v4h9v3h-48Z M292 213h12v-5h14v5h9v4h-35Z"
              : "M68 78h12v-5h9v-5h13v6h7v4h11v3H68Z M218 163h8v-7h20v7h12v4h-40Z"
          }
          fill="#fff"
          opacity=".78"
        />
        {/* Pale distant buildings and a second layer of glazed towers. */}
        {heights.map((h, i) => {
          const x = (i * span) / heights.length;
          const y = WALL_H + (x * rise) / span - (92 - h);
          return (
            <rect
              key={i}
              x={x}
              y={y}
              width={span / heights.length + 1}
              height={100}
              fill="#afcde0"
              opacity=".62"
            />
          );
        })}
        {heights.map((height, i) => {
          const w = span / heights.length;
          const x = i * w;
          const y = WALL_H + (x * rise) / span - height;
          return (
            <g key={i} transform={`translate(${x} ${y})`}>
              {height > 54 && (
                <>
                  <path
                    d="M5 1V-5H16V1 M10 -5V-17"
                    stroke="#91adc3"
                    strokeWidth="1.6"
                    fill="#91adc3"
                  />
                  <circle cx={10} cy={-17} r={1.25} fill="#d68670" />
                </>
              )}
              <rect
                width={w + 1}
                height={height + 16}
                fill={i % 3 === 0 ? "#9db9ce" : "#b6d0df"}
              />
              <rect
                width={6}
                height={height + 16}
                fill="#6b95b2"
                opacity=".34"
              />
              <rect
                x={2}
                y={3}
                width={w - 4}
                height={height + 13}
                fill="url(#studioLights)"
              />
            </g>
          );
        })}
        <g transform={frame} fill="#ffffff">
          <path
            d="M39 0H55L28 98H12Z M61 0H65L38 98H34Z M236 0H266L239 98H209Z M311 0H316L289 98H284Z"
            opacity=".29"
          />
          {!left && (
            <rect width={span} height={WALL_H} fill="#527a9d" opacity=".11" />
          )}
        </g>
      </g>
      <g transform={frame} strokeLinejoin="round">
        <rect
          width={span}
          height={WALL_H}
          fill="none"
          stroke="#435870"
          strokeWidth={2.5}
        />
        {Array.from({ length: 6 }, (_, i) => (
          <g key={i} transform={`translate(${(i * span) / 5} 0)`}>
            <path d={`M0 0V${WALL_H}`} stroke="#556f86" strokeWidth={3} />
            <path d={`M1 0V${WALL_H}`} stroke="#e3f2fa" strokeWidth={1} />
          </g>
        ))}
        <rect
          y={WALL_H - 7}
          width={span}
          height={7}
          fill="#b2c0ca"
          stroke="#576e80"
        />
        <path
          d={`M0 ${WALL_H - 7}H${span}`}
          stroke="#f6fbff"
          strokeWidth={1.8}
        />
        <path d={`M0 0H${span}`} stroke="#859caf" strokeWidth={1.4} />
      </g>
    </g>
  );
}

/** Floor slab, glass walls and corner plants never depend on props, so they render once. */
const StudioRoomShell = memo(function StudioRoomShell() {
  const left = isoPt(ORIGIN, 0, ROOM_V);
  const right = isoPt(ORIGIN, ROOM_U, 0);
  const front = isoPt(ORIGIN, ROOM_U, ROOM_V);
  const span = right[0] - ORIGIN.cx;
  const lamp = isoPt(ORIGIN, 16, 302);
  const shelves = isoPt(ORIGIN, 322, 18);
  return (
    <g aria-hidden="true">
      <defs>
        <linearGradient id="studioSky" x1="0" x2="0" y1="0" y2="1">
          <stop stopColor="#a4d5f0" />
          <stop offset=".52" stopColor="#e1f4fd" />
          <stop offset="1" stopColor="#fef9ed" />
        </linearGradient>
        <clipPath id="studioWindowClip">
          <polygon
            points={pts([
              [0, 0],
              [span, ROOM_U / 2],
              [span, ROOM_U / 2 + WALL_H],
              [0, WALL_H],
            ])}
          />
        </clipPath>
        <pattern
          id="studioLights"
          patternUnits="userSpaceOnUse"
          width="41"
          height="35"
        >
          <path
            d="M1 2h3m6 0h3M20 9h4M33 9h4M8 16h3M16 16h3M28 23h3M10 30h4M34 30h3"
            stroke="#688faa"
            strokeWidth={2}
            opacity=".49"
          />
          <path
            d="M26 2h4M1 9h3M33 16h4M16 23h3M21 23h3M3 30h3"
            stroke="#e7f6fd"
            strokeWidth={2.4}
            opacity=".87"
          />
        </pattern>
        <pattern
          id="studioOak"
          patternUnits="userSpaceOnUse"
          width="112"
          height="64"
        >
          <rect width="112" height="64" fill="#e7d7c3" />
          <path
            d="M0 0H34V16H0Z M62 32H112V48H62Z"
            fill="#fff9ea"
            opacity=".24"
          />
          <path
            d="M0 16H86V32H0Z M18 48H112V64H18Z"
            fill="#a57c59"
            opacity=".09"
          />
          <path
            d="M0 1H112 M0 17H112 M0 33H112 M0 49H112"
            stroke="#fffdf4"
            strokeOpacity=".48"
          />
          <path
            d="M0 0H112 M0 16H112 M0 32H112 M0 48H112 M34 0V16 M86 16V32 M62 32V48 M18 48V64"
            stroke="#9e8267"
            strokeOpacity=".4"
            strokeWidth=".8"
          />
          <path
            d="M7 6H24 M49 11H70 M77 11H95 M23 27H51 M73 22H80 M8 38H42 M68 42H88 M36 56H75 M79 56H99"
            stroke="#8c6e51"
            opacity=".13"
            strokeLinecap="round"
          />
        </pattern>
        <radialGradient id="studioDaylight" r=".7">
          <stop stopColor="#fff7ea" stopOpacity=".34" />
          <stop offset=".65" stopColor="#fdf5e8" stopOpacity=".12" />
          <stop offset="1" stopColor="#586477" stopOpacity=".17" />
        </radialGradient>
        <radialGradient id="studioLamp">
          <stop stopColor="#ffd98e" stopOpacity=".52" />
          <stop offset="1" stopColor="#ffd98e" stopOpacity="0" />
        </radialGradient>
      </defs>
      <polygon
        points={pts([left, front, right, isoPt(ORIGIN, 0, 0)])}
        transform={`translate(0 ${SLAB_T + 5})`}
        fill="#273c53"
        opacity=".1"
      />
      <g stroke="#445468" strokeWidth={1.3} strokeLinejoin="round">
        <polygon
          points={pts([
            left,
            front,
            isoPt(ORIGIN, ROOM_U, ROOM_V, -SLAB_T),
            isoPt(ORIGIN, 0, ROOM_V, -SLAB_T),
          ])}
          fill="#cbb8a2"
        />
        <polygon
          points={pts([
            right,
            front,
            isoPt(ORIGIN, ROOM_U, ROOM_V, -SLAB_T),
            isoPt(ORIGIN, ROOM_U, 0, -SLAB_T),
          ])}
          fill="#af9e8c"
        />
      </g>
      <g
        transform={`matrix(${span / ROOM_U} .5 ${-span / ROOM_U} .5 ${ORIGIN.cx} ${ORIGIN.cy})`}
      >
        <rect width={ROOM_U} height={ROOM_V} fill="url(#studioOak)" />
        <rect
          width={ROOM_U}
          height={ROOM_V}
          fill="url(#studioDaylight)"
          stroke="#7d6b57"
          strokeWidth={2}
        />
      </g>
      <polyline
        points={pts([left, front, right])}
        fill="none"
        stroke="#f8ecd6"
        strokeWidth={1.6}
      />
      <StudioWindow left />
      <StudioWindow left={false} />
      {/* Reading lamp and low bookcase along the glass, set back from the workstations. */}
      <g transform={`translate(${lamp.join(" ")})`}>
        <ellipse cx="0" cy="0" rx="24" ry="12" fill="url(#studioLamp)" />
        <ellipse rx={8} ry={4} fill="#3b4757" stroke="#172534" />
        <path d="M0 0V-48" stroke="#2b3644" strokeWidth={2.8} />
        <circle cy={-45} r={36} fill="url(#studioLamp)" />
        <path
          d="M-12 -38L-8 -52Q0 -56 8 -52L12 -38Z"
          fill="#f5c482"
          stroke="#654535"
        />
        <ellipse cy={-38} rx={12} ry={3.7} fill="#fff0be" stroke="#996d42" />
      </g>
      <g
        transform={`translate(${shelves.join(" ")})`}
        stroke="#302e32"
        strokeLinejoin="round"
      >
        <path
          d="M-23 -12L-11 -19L34 7L23 14Z"
          fill="#342933"
          stroke="none"
          opacity=".24"
        />
        <path d="M23 12L34 6V-14L23 -8Z" fill="#755945" />
        <g transform="skewY(30)">
          <rect x="-22" y="-21" width="45" height="21" fill="#977453" />
          <rect x="-19" y="-18" width="39" height="15" fill="#493e3b" />
          <path
            d="M-16 -4V-16 M-5 -4V-14 M9 -4V-13"
            stroke="#748f93"
            strokeWidth="4"
          />
          <path
            d="M-12 -4V-15 M-1 -4V-17 M13 -4L16 -15"
            stroke="#da9665"
            strokeWidth="3"
          />
          <path d="M-9 -4V-12 M4 -4V-15" stroke="#e1d1ad" strokeWidth="3" />
        </g>
        <path d="M-22 -34L-11 -40L34 -14L23 -8Z" fill="#dab48d" />
      </g>
      <IsoPlant x={shelves[0] + 12} y={shelves[1] - 21} scale={0.48} />
      <IsoPlant x={LEFT_PLANT[0]} y={LEFT_PLANT[1]} scale={1.08} />
      <IsoPlant x={RIGHT_PLANT[0]} y={RIGHT_PLANT[1]} scale={1.05} />
    </g>
  );
});

const StudioFrontPlant = memo(function StudioFrontPlant() {
  return <IsoPlant x={FRONT_PLANT[0]} y={FRONT_PLANT[1]} scale={1.12} />;
});

/** Live animated handoff line from the previous participant to one actively working specialist. */
const DispatchLink = memo(function DispatchLink({
  roomId,
  slot,
  sender,
  agent,
  preview,
  activeTask,
}: {
  roomId: string;
  slot: SeatSlot;
  sender?: SeatSlot;
  agent: AgentProfile;
  preview: boolean;
  activeTask?: TaskRecord;
}) {
  const runtime = useAgentRuntime(roomId, agent.id);
  const eff = resolveEffectiveStatus(
    agent,
    false,
    preview,
    runtime,
    activeTask,
  );
  if (!isWorkingStatus(eff.status) || !sender || sender === slot) return null;
  const [leadX, leadY] = isoPt(ORIGIN, sender.u + 10, sender.v - 4, 2);
  const [tx, ty] = isoPt(ORIGIN, slot.u, slot.v + 8, 2);
  const ctrlX = (leadX + tx) * 0.5;
  const ctrlY = Math.min(leadY, ty) - 18;
  return (
    <path
      className="iso-dispatch-link"
      d={`M ${leadX.toFixed(1)} ${leadY.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${tx.toFixed(1)} ${ty.toFixed(1)}`}
    />
  );
});

/** Long enough for the lash, impact burst and flinch to finish before the effect unmounts. */
const WHIP_EFFECT_MS = 720;
const LONG_PRESS_MS = 520;

/** Whip lash cracking onto a seated member, drawn in the station's local coordinates. */
function WhipEffect({
  x,
  y,
  executive,
}: {
  x: number;
  y: number;
  executive: boolean;
}) {
  const lift = executive ? 55 : 50;
  return (
    <g
      className="iso-whip-fx"
      transform={`translate(${x.toFixed(1)}, ${(y - lift).toFixed(1)})`}
      aria-hidden="true"
    >
      <path
        className="iso-whip-lash"
        pathLength={1}
        d="M 58 -46 C 40 -58, 18 -40, 24 -20 S 16 4, 10 8"
      />
      <polygon
        className="iso-whip-burst"
        points="10,0.2 12.4,5 17.8,4.4 14.2,8.6 16.6,14 11.2,11.6 7,15.8 6.4,10.4 1.6,9.2 6.4,6.2 4.6,1.4 9.4,4.4"
      />
    </g>
  );
}

interface MenuPoint {
  x: number;
  y: number;
}

interface SeatStationProps {
  roomId: string;
  slot: SeatSlot;
  selected: boolean;
  preview: boolean;
  activeTask?: TaskRecord;
  strike: number;
  menuOpen: boolean;
  onWhip: (agentId: string) => void;
  onOpenMenu: (
    agentId: string,
    point: MenuPoint | null,
    trigger: SVGGElement,
  ) => void;
  onEmptySeat?: (seatNumber: number) => void;
  onHoverEmptySeat: (update: (prev: number | null) => number | null) => void;
}

const SeatStation = memo(function SeatStation({
  roomId,
  slot,
  selected,
  preview,
  activeTask,
  strike,
  menuOpen,
  onWhip,
  onOpenMenu,
  onEmptySeat,
  onHoverEmptySeat,
}: SeatStationProps) {
  const agent = slot.agent;
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  // A long press opens the menu; the click the browser sends on release must not also whip.
  const suppressClick = useRef(false);
  const cancelPress = () => {
    if (!press.current) return;
    window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(
    () => () => {
      if (press.current) window.clearTimeout(press.current.timer);
    },
    [],
  );
  const runtime = useAgentRuntime(roomId, agent?.id);
  const [sx, sy] = isoPt(ORIGIN, slot.u, slot.v, 0);
  const status = agent
    ? resolveEffectiveStatus(agent, slot.isLead, preview, runtime, activeTask)
        .status
    : "idle";
  const isWorking = !!agent && isWorkingStatus(status);
  const spriteKey = agent
    ? resolveSpriteKey(agent.avatar?.sprite, agent.roleType, agent.provider)
    : undefined;

  return (
    <g
      className={`iso-ws-station${agent ? " is-occupied" : onEmptySeat ? " is-clickable-empty" : ""}${selected ? " is-selected" : ""}${strike ? ` is-whipped is-whipped-${strike % 2 ? "a" : "b"}` : ""}`}
      role={agent || onEmptySeat ? "button" : undefined}
      tabIndex={agent || onEmptySeat ? 0 : undefined}
      aria-haspopup={agent ? "menu" : undefined}
      aria-expanded={agent ? menuOpen : undefined}
      aria-label={
        agent
          ? `#${slot.seatNumber} ${agent.name}（${agent.title}，抽一鞭，右键或 Shift+F10 打开更多操作）`
          : onEmptySeat
            ? `工位 #${slot.seatNumber} 空闲，点击添加新专员`
            : undefined
      }
      onMouseEnter={() => {
        if (!agent && onEmptySeat) onHoverEmptySeat(() => slot.seatNumber);
      }}
      onMouseLeave={() => {
        if (!agent) {
          onHoverEmptySeat((prev) => (prev === slot.seatNumber ? null : prev));
        }
      }}
      onFocus={() => {
        if (!agent && onEmptySeat) onHoverEmptySeat(() => slot.seatNumber);
      }}
      onBlur={() => {
        if (!agent) onHoverEmptySeat(() => null);
      }}
      onPointerDown={(e) => {
        suppressClick.current = false;
        if (!agent || e.pointerType === "mouse") return;
        const { clientX: x, clientY: y } = e;
        const trigger = e.currentTarget;
        cancelPress();
        press.current = {
          x,
          y,
          timer: window.setTimeout(() => {
            press.current = null;
            suppressClick.current = true;
            onOpenMenu(agent.id, { x, y }, trigger);
          }, LONG_PRESS_MS),
        };
      }}
      onPointerMove={(e) => {
        const start = press.current;
        if (
          start &&
          Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10
        ) {
          cancelPress();
        }
      }}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onPointerLeave={cancelPress}
      onContextMenu={(e) => {
        if (!agent) return;
        e.preventDefault();
        // Touch browsers that fire contextmenu on long press do so while the press is still held.
        if (press.current) {
          cancelPress();
          suppressClick.current = true;
        }
        const fromKeyboard = e.clientX === 0 && e.clientY === 0;
        onOpenMenu(
          agent.id,
          fromKeyboard ? null : { x: e.clientX, y: e.clientY },
          e.currentTarget,
        );
      }}
      onClick={() => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        if (agent) onWhip(agent.id);
        else onEmptySeat?.(slot.seatNumber);
      }}
      onKeyDown={(e) => {
        if (
          agent &&
          (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))
        ) {
          e.preventDefault();
          onOpenMenu(agent.id, null, e.currentTarget);
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (agent) onWhip(agent.id);
          else onEmptySeat?.(slot.seatNumber);
        }
      }}
    >
      {/* Invisible generous hit target covering full character + chair + desk */}
      <ellipse cx={sx - 4} cy={sy - 18} rx={40} ry={42} fill="transparent" />
      <IsoWorkDesk
        x={sx}
        y={sy}
        scale={slot.isLead ? 1.18 : 1.08}
        occupied={!!agent}
        spriteId={spriteKey}
        active={isWorking}
        executive={slot.isLead}
        selected={selected}
      />
      {agent && strike > 0 && (
        <WhipEffect key={strike} x={sx} y={sy} executive={slot.isLead} />
      )}
    </g>
  );
});

function overlayPosition([x, y]: [number, number]): CSSProperties {
  return {
    left: `${((x - VIEW_X) / SVG_W) * 100}%`,
    top: `${((y - VIEW_Y) / SVG_H) * 100}%`,
  };
}

interface SeatMenuAction {
  key: "chat" | "configure" | "feedback" | "whip";
  icon: IconName;
  label: string;
  disabled?: boolean;
}

/** Floating action menu for one seated member, opened by right click, long press or Shift+F10. */
function SeatMenu({
  agent,
  left,
  top,
  actions,
  onAction,
  onClose,
}: {
  agent: AgentProfile;
  left: number;
  top: number;
  actions: SeatMenuAction[];
  onAction: (key: SeatMenuAction["key"]) => void;
  onClose: (restoreFocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ref.current
      ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      ?.focus({ preventScroll: true });
    const onPointer = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose(false);
    };
    const onWindow = () => onClose(false);
    document.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("resize", onWindow);
    window.addEventListener("blur", onWindow);
    return () => {
      document.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("resize", onWindow);
      window.removeEventListener("blur", onWindow);
    };
  }, [onClose]);

  const moveFocus = (step: number | "first" | "last") => {
    const items = [
      ...(ref.current?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      ) ?? []),
    ];
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      step === "first"
        ? 0
        : step === "last"
          ? items.length - 1
          : (current + step + items.length) % items.length;
    items[next].focus();
  };

  return (
    <div
      ref={ref}
      className="iso-seat-menu"
      role="menu"
      aria-label={`${agent.name} 的操作`}
      style={
        { "--menu-x": `${left}px`, "--menu-y": `${top}px` } as CSSProperties
      }
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose(true);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          moveFocus(1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          moveFocus(-1);
        } else if (e.key === "Home") {
          e.preventDefault();
          moveFocus("first");
        } else if (e.key === "End") {
          e.preventDefault();
          moveFocus("last");
        } else if (e.key === "Tab") {
          onClose(false);
        }
      }}
    >
      <div className="iso-seat-menu-title" aria-hidden="true">
        <strong>{agent.name}</strong>
        <span>{agent.title}</span>
      </div>
      {actions.map((action) => (
        <button
          key={action.key}
          type="button"
          role="menuitem"
          className={`iso-seat-menu-item is-${action.key}`}
          disabled={action.disabled}
          onClick={() => onAction(action.key)}
        >
          <Icon name={action.icon} size={14} />
          <span>{action.label}</span>
        </button>
      ))}
    </div>
  );
}
function pillPosition(slot: SeatSlot): CSSProperties {
  return overlayPosition(
    isoPt(
      ORIGIN,
      slot.u - (slot.agent ? 8 : 0),
      slot.v,
      slot.agent ? (slot.isLead ? 69 : 62) : 34,
    ),
  );
}

const EmptySeatPill = memo(function EmptySeatPill({
  slot,
  visible,
  onEmptySeat,
  onHoverEmptySeat,
}: {
  slot: SeatSlot;
  visible: boolean;
  onEmptySeat: (seatNumber: number) => void;
  onHoverEmptySeat: (update: (prev: number | null) => number | null) => void;
}) {
  return (
    <button
      type="button"
      className={`iso-seat-pill is-empty${visible ? " is-visible" : ""}`}
      style={pillPosition(slot)}
      tabIndex={-1}
      onMouseEnter={() => onHoverEmptySeat(() => slot.seatNumber)}
      onMouseLeave={() =>
        onHoverEmptySeat((prev) => (prev === slot.seatNumber ? null : prev))
      }
      onClick={() => onEmptySeat(slot.seatNumber)}
      title={`工位 #${slot.seatNumber} 空闲，点击添加新专员`}
    >
      <span>+ 入座</span>
    </button>
  );
});

/** Single integrated two-line nameplate per seated member. */
const SeatPill = memo(function SeatPill({
  roomId,
  slot,
  agent,
  tasks,
  selected,
  preview,
  activeTask,
  onAgent,
}: {
  roomId: string;
  slot: SeatSlot;
  agent: AgentProfile;
  tasks: TaskRecord[];
  selected: boolean;
  preview: boolean;
  activeTask?: TaskRecord;
  onAgent: (id: string) => void;
}) {
  const runtime = useAgentRuntime(roomId, agent.id);
  const defaultModel = useOfficeStore(
    (s) => s.providerCatalog[agent.provider]?.defaultModel,
  );
  const eff = resolveEffectiveStatus(
    agent,
    slot.isLead,
    preview,
    runtime,
    activeTask,
  );
  const status = eff.status;
  const text = eff.liveText;
  const isWorking = isWorkingStatus(status);

  const shortModel =
    agent.model?.trim() ||
    (preview
      ? agent.provider === "codex"
        ? "gpt-6.2-astra"
        : agent.provider === "antigravity"
          ? "gemini-4-carbon"
          : undefined
      : defaultModel?.trim()) ||
    ENGINE_LABELS[agent.provider];

  const goal = eff.activeTask && taskGoal(eff.activeTask, tasks);
  const subLineText = isWorking && !preview ? text : shortModel;
  const hintTitle = `#${slot.seatNumber} ${agent.name} · ${agent.title}\n引擎: ${ENGINE_LABELS[agent.provider]} · ${engineTargetLabel(agent.provider)}: ${shortModel}\n状态: ${text}${preview ? "" : "\n（单击切换对话）"}`;

  return (
    <button
      type="button"
      className={`iso-seat-pill is-two-line status-${status}${isWorking && !preview ? " is-working" : ""}${selected ? " is-selected" : ""}`}
      style={pillPosition(slot)}
      aria-pressed={selected}
      aria-label={`#${slot.seatNumber} ${agent.name}，模型 ${shortModel}，${text}`}
      title={goal ? `${agent.name} · ${goal}\n${text}` : hintTitle}
      onClick={() => onAgent(agent.id)}
    >
      <span className="iso-pill-row-main">
        <span className="iso-pill-num">#{slot.seatNumber}</span>
        <strong className="iso-pill-name">{agent.name}</strong>
        <i className={`iso-pill-dot status-${status}`} />
      </span>
      <span className={`iso-pill-row-sub provider-${agent.provider}`}>
        {subLineText}
      </span>
    </button>
  );
});

function buildSlots(room: RoomConfig): SeatSlot[] {
  const lead = room.agents.find((a) => a.id === room.leadAgentId) ?? null;
  const workers = room.agents.filter((a) => a.id !== room.leadAgentId);
  return [
    {
      seatNumber: 1,
      u: LEAD_COORD[0],
      v: LEAD_COORD[1],
      isLead: true,
      agent: lead,
    },
    ...WORKER_COORDS.map(([u, v], idx) => ({
      seatNumber: idx + 2,
      u,
      v,
      isLead: false,
      agent: workers[idx] ?? null,
    })),
  ];
}

/**
 * 9-seat 2.5D studio. Each seat subscribes to its own runtime entry, so a status frame for one
 * agent re-renders only that seat instead of the whole SVG scene.
 */
export const StudioScene = memo(function StudioScene({
  room,
  activeTasks = [],
  tasks = [],
  selectedAgentId,
  preview,
  onAgent,
  onConfigureAgent,
  onOpenFeedback,
  onEmptySeat,
}: Props) {
  const [hoveredEmptySeat, setHoveredEmptySeat] = useState<number | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  // The containing pane can resize independently of the window. Keep the same
  // point under its center when zooming, including after a manual pan.
  useEffect(() => {
    const viewport = viewportRef.current;
    const stage = stageRef.current;
    if (!viewport || !stage) return;
    let x = 0.5;
    let y = 0.5;
    const rememberCenter = () => {
      if (!viewport.clientWidth || !viewport.clientHeight) return;
      x =
        (viewport.scrollLeft + viewport.clientWidth / 2) / viewport.scrollWidth;
      y =
        (viewport.scrollTop + viewport.clientHeight / 2) /
        viewport.scrollHeight;
    };
    const observer = new ResizeObserver(() => {
      if (!viewport.clientWidth || !viewport.clientHeight) return;
      viewport.scrollLeft = x * viewport.scrollWidth - viewport.clientWidth / 2;
      viewport.scrollTop =
        y * viewport.scrollHeight - viewport.clientHeight / 2;
      rememberCenter();
    });
    observer.observe(stage);
    observer.observe(viewport);
    viewport.addEventListener("scroll", rememberCenter);
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", rememberCenter);
    };
  }, [room.id]);

  // Each strike gets a new number so rapid clicks restart the animation instead of being swallowed.
  const [strikes, setStrikes] = useState<Record<string, number>>({});
  const whipTimers = useRef(new Map<string, number>());
  useEffect(() => {
    const timers = whipTimers.current;
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, []);
  const whip = useCallback((agentId: string) => {
    setStrikes((prev) => ({ ...prev, [agentId]: (prev[agentId] ?? 0) + 1 }));
    const timers = whipTimers.current;
    window.clearTimeout(timers.get(agentId));
    timers.set(
      agentId,
      window.setTimeout(() => {
        timers.delete(agentId);
        setStrikes((prev) => {
          const next = { ...prev };
          delete next[agentId];
          return next;
        });
      }, WHIP_EFFECT_MS),
    );
  }, []);

  const slots = useMemo(() => buildSlots(room), [room]);
  // Painter's depth sort (back-to-front by u + v)
  const depthSorted = useMemo(
    () => slots.slice().sort((a, b) => a.u + a.v - (b.u + b.v)),
    [slots],
  );

  const [menu, setMenu] = useState<{
    roomId: string;
    agentId: string;
    left: number;
    top: number;
  } | null>(null);
  const menuTrigger = useRef<SVGGElement | null>(null);
  const openMenu = useCallback(
    (agentId: string, point: MenuPoint | null, trigger: SVGGElement) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const rect = viewport.getBoundingClientRect();
      const seat = trigger.getBoundingClientRect();
      menuTrigger.current = trigger;
      setMenu({
        roomId: room.id,
        agentId,
        left: (point?.x ?? seat.left + seat.width / 2) - rect.left,
        top: (point?.y ?? seat.top + seat.height / 2) - rect.top,
      });
    },
    [room.id],
  );
  const closeMenu = useCallback((restoreFocus: boolean) => {
    setMenu(null);
    if (restoreFocus) menuTrigger.current?.focus();
  }, []);
  const menuAgent =
    menu && menu.roomId === room.id
      ? slots.find((s) => s.agent?.id === menu.agentId)?.agent
      : undefined;

  const selectedId = selectedAgentId ?? room.leadAgentId;
  const taskFor = (agent: AgentProfile | null) =>
    agent ? activeTasks.find((t) => t.agentId === agent.id) : undefined;
  // Internal handoffs start at the previous participant. Direct chats have no lead dispatch.
  const senderFor = (task: TaskRecord | undefined) => {
    if (
      !preview &&
      (task?.routeMode !== "delegated" || task.status === "queued")
    )
      return undefined;
    const sourceId = task?.reviewOf ?? task?.reworkOf;
    const source = sourceId
      ? tasks.find((t) => t.id === sourceId && t.roomId === room.id)
      : undefined;
    const senderId = task?.reviewOf
      ? source?.agentId
      : task?.reworkOf
        ? source?.review?.reviewerId
        : room.leadAgentId;
    return slots.find((s) => s.agent && s.agent.id === senderId);
  };

  const menuActions = (agent: AgentProfile): SeatMenuAction[] => {
    const current = selectedId === agent.id;
    return [
      {
        key: "chat",
        icon: "send",
        label: current ? "正在和 TA 对话" : "和 TA 对话",
        disabled: current,
      },
      ...(onConfigureAgent
        ? [{ key: "configure", icon: "settings", label: "配置与记忆" } as const]
        : []),
      ...(onOpenFeedback
        ? [{ key: "feedback", icon: "file", label: "查看反馈" } as const]
        : []),
      { key: "whip", icon: "bolt", label: "抽一鞭" },
    ];
  };
  const runMenuAction = (key: SeatMenuAction["key"], agentId: string) => {
    closeMenu(key === "whip");
    if (key === "chat") onAgent(agentId);
    else if (key === "configure") onConfigureAgent?.(agentId);
    else if (key === "feedback") onOpenFeedback?.(agentId);
    else whip(agentId);
  };

  return (
    <section
      className="iso-workspace-wrap"
      aria-label={`${room.name} 2.5D 办公区`}
    >
      <div
        className="iso-viewport"
        ref={viewportRef}
        onScroll={menu ? () => closeMenu(false) : undefined}
      >
        <div
          ref={stageRef}
          className="iso-workspace-stage"
          style={{ aspectRatio: `${SVG_W} / ${SVG_H}` } as CSSProperties}
        >
          <svg
            viewBox={`${VIEW_X} ${VIEW_Y} ${SVG_W} ${SVG_H}`}
            className="iso-workspace-svg"
          >
            <StudioRoomShell />

            {slots.map((slot) =>
              !slot.isLead && slot.agent ? (
                <DispatchLink
                  key={`dispatch-link-${slot.agent.id}`}
                  roomId={room.id}
                  slot={slot}
                  sender={senderFor(taskFor(slot.agent))}
                  agent={slot.agent}
                  preview={preview}
                  activeTask={taskFor(slot.agent)}
                />
              ) : null,
            )}

            {/* 9 Isometric Workstations in Painter's Depth Order */}
            {depthSorted.map((slot) => (
              <SeatStation
                key={`desk-${slot.seatNumber}`}
                roomId={room.id}
                slot={slot}
                selected={!!slot.agent && selectedId === slot.agent.id}
                preview={preview}
                activeTask={taskFor(slot.agent)}
                strike={slot.agent ? (strikes[slot.agent.id] ?? 0) : 0}
                menuOpen={!!slot.agent && menuAgent?.id === slot.agent.id}
                onWhip={whip}
                onOpenMenu={openMenu}
                onEmptySeat={onEmptySeat}
                onHoverEmptySeat={setHoveredEmptySeat}
              />
            ))}

            <StudioFrontPlant />
          </svg>

          {/* Single Integrated Two-Line Nameplate per Seated Member + Hover-Only Empty Seat Pill */}
          {slots.map((slot) => {
            if (!slot.agent) {
              if (!onEmptySeat) return null;
              return (
                <EmptySeatPill
                  key={`pill-empty-${slot.seatNumber}`}
                  slot={slot}
                  visible={hoveredEmptySeat === slot.seatNumber}
                  onEmptySeat={onEmptySeat}
                  onHoverEmptySeat={setHoveredEmptySeat}
                />
              );
            }
            return (
              <SeatPill
                key={`pill-${slot.agent.id}`}
                roomId={room.id}
                slot={slot}
                agent={slot.agent}
                tasks={tasks}
                selected={selectedId === slot.agent.id}
                preview={preview}
                activeTask={taskFor(slot.agent)}
                onAgent={onAgent}
              />
            );
          })}

          {/* Reserve the gap beside each nameplate for its own impact text. */}
          {slots.map((slot) => {
            const strike = slot.agent && strikes[slot.agent.id];
            if (!strike) return null;
            return (
              <span
                key={`impact-${slot.seatNumber}-${strike}`}
                className={`iso-whip-text${slot.isLead ? " is-lead" : ""}`}
                style={pillPosition(slot)}
                aria-hidden="true"
              >
                啪!
              </span>
            );
          })}
        </div>
      </div>

      {menu && menuAgent && (
        <SeatMenu
          key={menuAgent.id}
          agent={menuAgent}
          left={menu.left}
          top={menu.top}
          actions={menuActions(menuAgent)}
          onAction={(key) => runMenuAction(key, menuAgent.id)}
          onClose={closeMenu}
        />
      )}
    </section>
  );
});
