import { useState, type CSSProperties } from "react";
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
import { useOfficeStore } from "../store/officeStore";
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
  states: Record<string, AgentRuntimeState>;
  activeTasks?: TaskRecord[];
  selectedAgentId: string | null;
  preview: boolean;
  onAgent: (id: string) => void;
  onConfigureAgent?: (id: string) => void;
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
  [96, 194],  // #2
  [212, 194], // #3
  [96, 80],   // #4
  [212, 80],  // #5
  [208, 310], // #6
  [328, 80],  // #7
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

export function StudioScene({
  room,
  states,
  activeTasks = [],
  selectedAgentId,
  preview,
  onAgent,
  onConfigureAgent,
  onEmptySeat,
}: Props) {
  const providerCatalog = useOfficeStore((s) => s.providerCatalog);
  const [hoveredEmptySeat, setHoveredEmptySeat] = useState<number | null>(null);

  const resolveEffectiveStatus = (
    agent: AgentProfile,
    isLead: boolean,
  ): { status: AgentWorkStatus; liveText: string; activeTask?: TaskRecord } => {
    if (preview) {
      const sample = previewState(agent, isLead);
      return { status: sample.status, liveText: sample.text };
    }
    const runtime = states[`${room.id}:${agent.id}`];
    const activeTask = activeTasks.find((t) => t.agentId === agent.id);
    const rtBusy =
      runtime && runtime.status !== "idle" && runtime.status !== "error";

    if (rtBusy) {
      return {
        status: runtime.status,
        liveText: runtime.bubbleText?.trim() || STATUS_LABELS[runtime.status],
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
        liveText:
          runtime?.bubbleText?.trim() && runtime.status !== "idle"
            ? runtime.bubbleText.trim()
            : "正在执行任务…",
        activeTask,
      };
    }
    const fallbackStatus = runtime?.status ?? "idle";
    return {
      status: fallbackStatus,
      liveText:
        runtime?.bubbleText?.trim() || STATUS_LABELS[fallbackStatus],
    };
  };

  const lead = room.agents.find((a) => a.id === room.leadAgentId) ?? null;
  const workers = room.agents.filter((a) => a.id !== room.leadAgentId);

  const slots: SeatSlot[] = [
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

  // Painter's depth sort (back-to-front by u + v)
  const depthSorted = slots.slice().sort((a, b) => a.u + a.v - (b.u + b.v));

  const leftPlant = isoPt(ORIGIN, 26, 376, 0);
  const rightPlant = isoPt(ORIGIN, 380, 30, 0);
  const frontPlant = isoPt(ORIGIN, 384, 384, 0);

  return (
    <section
      className="iso-workspace-wrap"
      aria-label={`${room.name} 2.5D 办公区`}
    >
      <div
        className="iso-workspace-stage"
        style={{ aspectRatio: `${SVG_W} / ${SVG_H}` } as CSSProperties}
      >
        <svg
          viewBox={`${VIEW_X} ${VIEW_Y} ${SVG_W} ${SVG_H}`}
          className="iso-workspace-svg"
        >
          <defs>
            <linearGradient id="wsGlassLeft" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#dff3fc" stopOpacity="0.55" />
              <stop offset="55%" stopColor="#bce3f5" stopOpacity="0.34" />
              <stop offset="100%" stopColor="#e0f2fe" stopOpacity="0.5" />
            </linearGradient>
            <linearGradient id="wsGlassRight" x1="1" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#dff3fc" stopOpacity="0.52" />
              <stop offset="55%" stopColor="#c5e8f7" stopOpacity="0.32" />
              <stop offset="100%" stopColor="#e0f2fe" stopOpacity="0.48" />
            </linearGradient>
          </defs>

          {/* Soft ambient ground shadow beneath slab */}
          <polygon
            points={pts([
              isoPt(ORIGIN, -6, -6, -SLAB_T - 4),
              isoPt(ORIGIN, ROOM_U + 10, -6, -SLAB_T - 4),
              isoPt(ORIGIN, ROOM_U + 10, ROOM_V + 10, -SLAB_T - 4),
              isoPt(ORIGIN, -6, ROOM_V + 10, -SLAB_T - 4),
            ])}
            fill="rgba(15, 23, 42, 0.055)"
          />

          {/* Extruded Floor Slab Edges */}
          <polygon
            points={pts([
              isoPt(ORIGIN, 0, ROOM_V, 0),
              isoPt(ORIGIN, ROOM_U, ROOM_V, 0),
              isoPt(ORIGIN, ROOM_U, ROOM_V, -SLAB_T),
              isoPt(ORIGIN, 0, ROOM_V, -SLAB_T),
            ])}
            fill="#e5d5c0"
            stroke="#334155"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          <polygon
            points={pts([
              isoPt(ORIGIN, ROOM_U, 0, 0),
              isoPt(ORIGIN, ROOM_U, ROOM_V, 0),
              isoPt(ORIGIN, ROOM_U, ROOM_V, -SLAB_T),
              isoPt(ORIGIN, ROOM_U, 0, -SLAB_T),
            ])}
            fill="#d4c1a9"
            stroke="#334155"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />

          {/* Blonde Oak Plank Floor */}
          <polygon
            points={pts([
              isoPt(ORIGIN, 0, 0, 0),
              isoPt(ORIGIN, ROOM_U, 0, 0),
              isoPt(ORIGIN, ROOM_U, ROOM_V, 0),
              isoPt(ORIGIN, 0, ROOM_V, 0),
            ])}
            fill="#f5e9d7"
            stroke="#334155"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          {[52, 104, 156, 208, 260, 312, 364].map((pv) => {
            const a = isoPt(ORIGIN, 0, pv, 0);
            const b = isoPt(ORIGIN, ROOM_U, pv, 0);
            return (
              <line
                key={pv}
                x1={a[0]}
                y1={a[1]}
                x2={b[0]}
                y2={b[1]}
                stroke="#ebdcc7"
                strokeWidth={1}
              />
            );
          })}

          {/* Back-Left Panoramic Glass Curtain Wall */}
          <polygon
            points={pts([
              isoPt(ORIGIN, 0, 0, 0),
              isoPt(ORIGIN, 0, ROOM_V, 0),
              isoPt(ORIGIN, 0, ROOM_V, WALL_H),
              isoPt(ORIGIN, 0, 0, WALL_H),
            ])}
            fill="url(#wsGlassLeft)"
            stroke="#334155"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          {[83, 166, 249, 332].map((mv) => {
            const b = isoPt(ORIGIN, 0, mv, 0);
            const t = isoPt(ORIGIN, 0, mv, WALL_H);
            return (
              <line
                key={`ml-${mv}`}
                x1={b[0]}
                y1={b[1]}
                x2={t[0]}
                y2={t[1]}
                stroke="#64748b"
                strokeWidth={1.05}
                strokeOpacity={0.65}
              />
            );
          })}
          {/* Left wall baseboard */}
          <polygon
            points={pts([
              isoPt(ORIGIN, 0, 0, 0),
              isoPt(ORIGIN, 0, ROOM_V, 0),
              isoPt(ORIGIN, 0, ROOM_V, 6),
              isoPt(ORIGIN, 0, 0, 6),
            ])}
            fill="#e2e8f0"
            stroke="#475569"
            strokeWidth={0.9}
          />
          {/* Glass reflection streaks */}
          <line
            x1={isoPt(ORIGIN, 0, 44, WALL_H - 16)[0]}
            y1={isoPt(ORIGIN, 0, 44, WALL_H - 16)[1]}
            x2={isoPt(ORIGIN, 0, 68, 18)[0]}
            y2={isoPt(ORIGIN, 0, 68, 18)[1]}
            stroke="#ffffff"
            strokeWidth={2.4}
            strokeOpacity={0.65}
          />
          <line
            x1={isoPt(ORIGIN, 0, 210, WALL_H - 16)[0]}
            y1={isoPt(ORIGIN, 0, 210, WALL_H - 16)[1]}
            x2={isoPt(ORIGIN, 0, 234, 18)[0]}
            y2={isoPt(ORIGIN, 0, 234, 18)[1]}
            stroke="#ffffff"
            strokeWidth={2.4}
            strokeOpacity={0.6}
          />

          {/* Back-Right Panoramic Glass Curtain Wall */}
          <polygon
            points={pts([
              isoPt(ORIGIN, 0, 0, 0),
              isoPt(ORIGIN, ROOM_U, 0, 0),
              isoPt(ORIGIN, ROOM_U, 0, WALL_H),
              isoPt(ORIGIN, 0, 0, WALL_H),
            ])}
            fill="url(#wsGlassRight)"
            stroke="#334155"
            strokeWidth={1.35}
            strokeLinejoin="round"
          />
          {[83, 166, 249, 332].map((mu) => {
            const b = isoPt(ORIGIN, mu, 0, 0);
            const t = isoPt(ORIGIN, mu, 0, WALL_H);
            return (
              <line
                key={`mr-${mu}`}
                x1={b[0]}
                y1={b[1]}
                x2={t[0]}
                y2={t[1]}
                stroke="#64748b"
                strokeWidth={1.05}
                strokeOpacity={0.65}
              />
            );
          })}
          {/* Right wall baseboard */}
          <polygon
            points={pts([
              isoPt(ORIGIN, 0, 0, 0),
              isoPt(ORIGIN, ROOM_U, 0, 0),
              isoPt(ORIGIN, ROOM_U, 0, 6),
              isoPt(ORIGIN, 0, 0, 6),
            ])}
            fill="#dbe4ee"
            stroke="#475569"
            strokeWidth={0.9}
          />
          <line
            x1={isoPt(ORIGIN, 108, 0, WALL_H - 16)[0]}
            y1={isoPt(ORIGIN, 108, 0, WALL_H - 16)[1]}
            x2={isoPt(ORIGIN, 134, 0, 18)[0]}
            y2={isoPt(ORIGIN, 134, 0, 18)[1]}
            stroke="#ffffff"
            strokeWidth={2.4}
            strokeOpacity={0.6}
          />

          {/* Top Glass Wall Coping Rim */}
          <polyline
            points={pts([
              isoPt(ORIGIN, 0, ROOM_V, WALL_H),
              isoPt(ORIGIN, 0, 0, WALL_H),
              isoPt(ORIGIN, ROOM_U, 0, WALL_H),
            ])}
            fill="none"
            stroke="#1e293b"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Back-corner & side potted plants */}
          <IsoPlant x={leftPlant[0]} y={leftPlant[1]} scale={1.08} />
          <IsoPlant x={rightPlant[0]} y={rightPlant[1]} scale={1.05} />

          {/* Live animated dispatch flow lines from Lead (#1) to actively working specialists */}
          {(() => {
            const [leadX, leadY] = isoPt(
              ORIGIN,
              LEAD_COORD[0] + 10,
              LEAD_COORD[1] - 4,
              2,
            );
            return slots
              .filter((s) => !s.isLead && s.agent)
              .map((s) => {
                const eff = resolveEffectiveStatus(s.agent!, false);
                const isWorking =
                  eff.status !== "idle" && eff.status !== "error";
                if (!isWorking) return null;
                const [tx, ty] = isoPt(ORIGIN, s.u, s.v + 8, 2);
                const ctrlX = (leadX + tx) * 0.5;
                const ctrlY = Math.min(leadY, ty) - 18;
                return (
                  <path
                    key={`dispatch-link-${s.agent!.id}`}
                    className="iso-dispatch-link"
                    d={`M ${leadX.toFixed(1)} ${leadY.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${tx.toFixed(1)} ${ty.toFixed(1)}`}
                  />
                );
              });
          })()}

          {/* 9 Isometric Workstations in Painter's Depth Order */}
          {depthSorted.map((slot) => {
            const [sx, sy] = isoPt(ORIGIN, slot.u, slot.v, 0);
            const agent = slot.agent;
            const eff = agent
              ? resolveEffectiveStatus(agent, slot.isLead)
              : undefined;
            const status = eff?.status ?? "idle";
            const isWorking =
              !!agent && status !== "idle" && status !== "error";
            const selected =
              !!agent && (selectedAgentId ?? room.leadAgentId) === agent.id;
            const spriteKey = agent
              ? resolveSpriteKey(
                  agent.avatar?.sprite,
                  agent.roleType,
                  agent.provider,
                )
              : undefined;

            return (
              <g
                key={`desk-${slot.seatNumber}`}
                className={`iso-ws-station${agent ? " is-occupied" : onEmptySeat ? " is-clickable-empty" : ""}${selected ? " is-selected" : ""}`}
                role={agent || onEmptySeat ? "button" : undefined}
                tabIndex={agent || onEmptySeat ? 0 : undefined}
                aria-label={
                  agent
                    ? `#${slot.seatNumber} ${agent.name}（${agent.title}，单击对话，双击打开成员配置与记忆）`
                    : onEmptySeat
                      ? `工位 #${slot.seatNumber} 空闲，点击添加新专员`
                      : undefined
                }
                onMouseEnter={() => {
                  if (!agent && onEmptySeat) setHoveredEmptySeat(slot.seatNumber);
                }}
                onMouseLeave={() => {
                  if (!agent) {
                    setHoveredEmptySeat((prev) =>
                      prev === slot.seatNumber ? null : prev,
                    );
                  }
                }}
                onFocus={() => {
                  if (!agent && onEmptySeat) setHoveredEmptySeat(slot.seatNumber);
                }}
                onBlur={() => {
                  if (!agent) setHoveredEmptySeat(null);
                }}
                onClick={() => {
                  if (agent) onAgent(agent.id);
                  else onEmptySeat?.(slot.seatNumber);
                }}
                onDoubleClick={() => {
                  if (agent && !preview) onConfigureAgent?.(agent.id);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (agent) onAgent(agent.id);
                    else onEmptySeat?.(slot.seatNumber);
                  }
                }}
              >
                {/* Invisible generous hit target covering full character + chair + desk */}
                <ellipse
                  cx={sx - 4}
                  cy={sy - 18}
                  rx={40}
                  ry={42}
                  fill="transparent"
                />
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
              </g>
            );
          })}

          {/* Front-corner potted plant */}
          <IsoPlant x={frontPlant[0]} y={frontPlant[1]} scale={1.12} />
        </svg>

        {/* Single Integrated Two-Line Nameplate per Seated Member + Hover-Only Empty Seat Pill */}
        {slots.map((slot) => {
          const [sx, sy] = isoPt(
            ORIGIN,
            slot.u - (slot.agent ? 8 : 0),
            slot.v,
            slot.agent ? (slot.isLead ? 69 : 62) : 34,
          );
          const posStyle = {
            left: `${((sx - VIEW_X) / SVG_W) * 100}%`,
            top: `${((sy - VIEW_Y) / SVG_H) * 100}%`,
          } as CSSProperties;

          if (!slot.agent) {
            if (!onEmptySeat) return null;
            const visible = hoveredEmptySeat === slot.seatNumber;
            return (
              <button
                key={`pill-empty-${slot.seatNumber}`}
                type="button"
                className={`iso-seat-pill is-empty${visible ? " is-visible" : ""}`}
                style={posStyle}
                tabIndex={-1}
                onMouseEnter={() => setHoveredEmptySeat(slot.seatNumber)}
                onMouseLeave={() =>
                  setHoveredEmptySeat((prev) =>
                    prev === slot.seatNumber ? null : prev,
                  )
                }
                onClick={() => onEmptySeat(slot.seatNumber)}
                title={`工位 #${slot.seatNumber} 空闲，点击添加新专员`}
              >
                <span>+ 入座</span>
              </button>
            );
          }

          const agent = slot.agent;
          const eff = resolveEffectiveStatus(agent, slot.isLead);
          const status = eff.status;
          const text = eff.liveText;
          const isWorking = status !== "idle" && status !== "error";
          const selected = (selectedAgentId ?? room.leadAgentId) === agent.id;

          const shortModel =
            agent.model?.trim() ||
            (preview
              ? agent.provider === "codex"
                ? "gpt-6.2-astra"
                : agent.provider === "antigravity" ? "gemini-4-carbon" : undefined
              : providerCatalog[agent.provider]?.defaultModel?.trim()) ||
            ENGINE_LABELS[agent.provider];

          const subLineText = isWorking && !preview ? `⚡ ${text}` : shortModel;
          const hintTitle = `#${slot.seatNumber} ${agent.name} · ${agent.title}\n引擎: ${ENGINE_LABELS[agent.provider]} · ${engineTargetLabel(agent.provider)}: ${shortModel}\n状态: ${text}${preview ? "" : "\n（单击切换对话 · 双击打开配置与长期记忆）"}`;

          return (
            <button
              key={`pill-${agent.id}`}
              type="button"
              className={`iso-seat-pill is-two-line status-${status}${isWorking && !preview ? " is-working" : ""}${selected ? " is-selected" : ""}`}
              style={posStyle}
              aria-pressed={selected}
              aria-label={`#${slot.seatNumber} ${agent.name}，模型 ${shortModel}，${text}`}
              title={hintTitle}
              onClick={() => onAgent(agent.id)}
              onDoubleClick={() => {
                if (!preview) onConfigureAgent?.(agent.id);
              }}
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
        })}
      </div>
    </section>
  );
}
