import { memo, type CSSProperties } from "react";
import type { AgentProfile, RoomConfig } from "@agent-office/shared";
import { Character } from "./Character";
import { Icon } from "./Icon";
import { buildingFloors, STATUS_LABELS } from "../game/buildingModel";
import { resolveSpriteKey } from "../game/pixelSprites";
import { useAgentRuntime } from "../store/officeStore";
import {
  isoPt,
  IsoPlant,
  IsoWorkDesk,
  pts,
  type IsoOrigin,
} from "./IsometricPrimitives";
import "../styles/building.css";

interface Props {
  rooms: RoomConfig[];
  selectedRoomId: string | null;
  selectedAgentId: string | null;
  zoom: number;
  preview: boolean;
  onRoom: (id: string) => void;
  onEnter?: (id: string) => void;
  onAgent: (room: string, agent: string) => void;
  onConfigureAgent?: (room: string, agent: string) => void;
  onCreate: () => void;
}

const U = 178;
const V_OFFICE = 166;
const V_SHAFT = 212;
const U_SHAFT = 52;
const FLOOR_H = 98;
const TOP_WALL_H = 92;
const SLAB_T = 7;

/** Desk coordinates (u, v) for open top floor vs lower cutaway floors */
const TOP_FLOOR_DESKS: ReadonlyArray<[number, number]> = [
  [58, 46],
  [128, 48],
  [84, 112],
  [140, 114],
];

const CUTAWAY_FLOOR_DESKS: ReadonlyArray<[number, number]> = [
  [148, 44],
  [150, 108],
  [96, 138],
];

function renderStairFlight(o: IsoOrigin, z0: number, floorH: number) {
  const steps = 6;
  const elements = [];
  for (let s = 0; s < steps; s++) {
    const t0 = s / steps;
    const t1 = (s + 1) / steps;
    const u0 = 8 + t0 * (U_SHAFT - 14);
    const u1 = 8 + t1 * (U_SHAFT - 14);
    const sz0 = z0 + t0 * (floorH - SLAB_T);
    const sz1 = z0 + t1 * (floorH - SLAB_T);
    const vA = V_OFFICE + 8;
    const vB = V_SHAFT - 7;

    // Riser
    elements.push(
      <polygon
        key={`r-${s}`}
        points={pts([
          isoPt(o, u0, vA, sz0),
          isoPt(o, u0, vB, sz0),
          isoPt(o, u0, vB, sz1),
          isoPt(o, u0, vA, sz1),
        ])}
        fill="#94a3b8"
        stroke="#475569"
        strokeWidth={0.9}
        strokeLinejoin="round"
      />,
    );
    // Tread
    elements.push(
      <polygon
        key={`t-${s}`}
        points={pts([
          isoPt(o, u0, vA, sz1),
          isoPt(o, u1, vA, sz1),
          isoPt(o, u1, vB, sz1),
          isoPt(o, u0, vB, sz1),
        ])}
        fill="#dce4ee"
        stroke="#475569"
        strokeWidth={0.9}
        strokeLinejoin="round"
      />,
    );
  }
  return <g>{elements}</g>;
}

/** Each desk subscribes to its own runtime entry so one agent's status frame re-renders one desk. */
const BuildingDesk = memo(function BuildingDesk({
  roomId,
  floor,
  agent,
  x,
  y,
  previewActive,
  preview,
  selected,
  onAgent,
  onConfigureAgent,
}: {
  roomId: string;
  floor: number;
  agent: AgentProfile;
  x: number;
  y: number;
  previewActive: boolean;
  preview: boolean;
  selected: boolean;
  onAgent: (room: string, agent: string) => void;
  onConfigureAgent?: (room: string, agent: string) => void;
}) {
  const runtime = useAgentRuntime(roomId, agent.id);
  const status = preview
    ? previewActive
      ? "writing"
      : "idle"
    : (runtime?.status ?? "idle");
  const spriteKey = resolveSpriteKey(
    agent.avatar?.sprite,
    agent.roleType,
    agent.provider,
  );

  return (
    <g
      className="iso-desk-hit"
      onClick={(e) => {
        e.stopPropagation();
        onAgent(roomId, agent.id);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (!preview) onConfigureAgent?.(roomId, agent.id);
      }}
    >
      <title>{`${floor}F · ${agent.name}${agent.model ? ` [${agent.model}]` : ""}（${STATUS_LABELS[status]} · 双击配置成员）`}</title>
      <IsoWorkDesk
        x={x}
        y={y}
        scale={0.78}
        occupied
        spriteId={spriteKey}
        active={status !== "idle"}
        selected={selected}
      />
    </g>
  );
});

export const Building = memo(function Building({
  rooms,
  selectedRoomId,
  selectedAgentId,
  zoom,
  preview,
  onRoom,
  onEnter,
  onAgent,
  onConfigureAgent,
  onCreate,
}: Props) {
  const floorsDesc = buildingFloors(rooms);

  if (floorsDesc.length === 0) {
    return (
      <div className="iso-building-viewport">
        <div className="iso-building-empty">
          <Character id="lead" size={82} />
          <h2>暂无工作区</h2>
          <p>创建一个工作区，开启 2.5D 数字办公大楼</p>
          <button type="button" className="btn btn-primary" onClick={onCreate}>
            <Icon name="plus" size={15} />
            <span>新建工作区</span>
          </button>
        </div>
      </div>
    );
  }

  // Painter's order: bottom (1F, k=0) -> top (NF, k=N-1)
  const bottomToTop = floorsDesc.slice().reverse();
  const nFloors = bottomToTop.length;

  const origin: IsoOrigin = {
    cx: 264,
    cy: (nFloors - 1) * FLOOR_H + TOP_WALL_H + 24,
  };
  const svgW = 584;
  const svgH = Math.round(origin.cy + (U + V_OFFICE) * 0.5 + SLAB_T + 22);

  const selectedK = Math.max(
    0,
    bottomToTop.findIndex((item) => item.room.id === selectedRoomId),
  );
  const selectedFloorItem = bottomToTop[selectedK];
  const enterAnchor = isoPt(origin, U, 18, selectedK * FLOOR_H + 8);

  const roofZ = (nFloors - 1) * FLOOR_H + TOP_WALL_H;

  return (
    <div className="iso-building-viewport">
      <div
        className="iso-building-stage"
        style={
          {
            "--iso-zoom": zoom,
            aspectRatio: `${svgW} / ${svgH}`,
          } as CSSProperties
        }
      >
        <svg
          viewBox={`0 0 ${svgW} ${svgH}`}
          className="iso-building-svg"
          role="group"
          aria-label="Agent Office 2.5D 大楼总览"
        >
          <defs>
            <linearGradient id="isoGlassWall" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#d8f0fa" stopOpacity="0.52" />
              <stop offset="55%" stopColor="#bae2f4" stopOpacity="0.32" />
              <stop offset="100%" stopColor="#e0f2fe" stopOpacity="0.46" />
            </linearGradient>
            <linearGradient id="isoStairGlass" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#e0f2fe" stopOpacity="0.54" />
              <stop offset="100%" stopColor="#bae6fd" stopOpacity="0.34" />
            </linearGradient>
            <filter
              id="isoSelectGlow"
              x="-15%"
              y="-25%"
              width="130%"
              height="150%"
            >
              <feDropShadow
                dx="0"
                dy="3"
                stdDeviation="5"
                floodColor="#4644ce"
                floodOpacity="0.28"
              />
            </filter>
          </defs>

          {/* Ground subtle ambient shadow */}
          <polygon
            points={pts([
              isoPt(origin, -4, -4, -SLAB_T - 3),
              isoPt(origin, U + 8, -4, -SLAB_T - 3),
              isoPt(origin, U + 8, V_OFFICE + 8, -SLAB_T - 3),
              isoPt(origin, U_SHAFT + 4, V_OFFICE + 8, -SLAB_T - 3),
              isoPt(origin, U_SHAFT + 4, V_SHAFT + 6, -SLAB_T - 3),
              isoPt(origin, -4, V_SHAFT + 6, -SLAB_T - 3),
            ])}
            fill="rgba(15, 23, 42, 0.06)"
          />

          {bottomToTop.map(({ room, floor }, k) => {
            const isTop = k === nFloors - 1;
            const selected = room.id === selectedRoomId;
            const z0 = k * FLOOR_H;
            const wallH = isTop ? TOP_WALL_H : FLOOR_H;
            const z1 = z0 + wallH;

            const orderedAgents = [
              ...room.agents.filter((a) => a.id === room.leadAgentId),
              ...room.agents.filter((a) => a.id !== room.leadAgentId),
            ];
            const deskCoords = isTop ? TOP_FLOOR_DESKS : CUTAWAY_FLOOR_DESKS;
            const deskItems = orderedAgents
              .slice(0, deskCoords.length)
              .map((agent, idx) => ({
                agent,
                u: deskCoords[idx][0],
                v: deskCoords[idx][1],
              }))
              .sort((a, b) => a.u + a.v - (b.u + b.v));

            return (
              <g
                key={room.id}
                className={`iso-floor-group${selected ? " is-selected" : ""}`}
                data-selected={selected}
                role="button"
                tabIndex={0}
                aria-label={`${floor}F ${room.name}`}
                onClick={() => onRoom(room.id)}
                onDoubleClick={() => (onEnter ?? onRoom)(room.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (onEnter ?? onRoom)(room.id);
                  else if (e.key === " ") {
                    e.preventDefault();
                    onRoom(room.id);
                  }
                }}
              >
                {/* 1. Back-left warm blonde oak partition wall */}
                <polygon
                  points={pts([
                    isoPt(origin, 0, 0, z0),
                    isoPt(origin, 0, V_OFFICE - 34, z0),
                    isoPt(origin, 0, V_OFFICE - 34, z1),
                    isoPt(origin, 0, 0, z1),
                  ])}
                  fill="#ead7be"
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
                {/* Subtle architectural door & wood panel lines on back-left wall */}
                <polygon
                  points={pts([
                    isoPt(origin, 0, 56, z0),
                    isoPt(origin, 0, 84, z0),
                    isoPt(origin, 0, 84, z0 + Math.min(58, wallH - 12)),
                    isoPt(origin, 0, 56, z0 + Math.min(58, wallH - 12)),
                  ])}
                  fill="#dfc7a7"
                  stroke="#64748b"
                  strokeWidth={1}
                />
                <line
                  x1={isoPt(origin, 0, 112, z0)[0]}
                  y1={isoPt(origin, 0, 112, z0)[1]}
                  x2={isoPt(origin, 0, 112, z1)[0]}
                  y2={isoPt(origin, 0, 112, z1)[1]}
                  stroke="#c8b092"
                  strokeWidth={1}
                />

                {/* 2. Back-right glass curtain wall */}
                <polygon
                  points={pts([
                    isoPt(origin, 0, 0, z0),
                    isoPt(origin, U, 0, z0),
                    isoPt(origin, U, 0, z1),
                    isoPt(origin, 0, 0, z1),
                  ])}
                  fill="url(#isoGlassWall)"
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
                {[60, 120].map((mu) => {
                  const b = isoPt(origin, mu, 0, z0);
                  const t = isoPt(origin, mu, 0, z1);
                  return (
                    <line
                      key={mu}
                      x1={b[0]}
                      y1={b[1]}
                      x2={t[0]}
                      y2={t[1]}
                      stroke="#64748b"
                      strokeWidth={1}
                      strokeOpacity={0.65}
                    />
                  );
                })}
                {/* Glass diagonal reflection */}
                <line
                  x1={isoPt(origin, 26, 0, z1 - 12)[0]}
                  y1={isoPt(origin, 26, 0, z1 - 12)[1]}
                  x2={isoPt(origin, 48, 0, z0 + 14)[0]}
                  y2={isoPt(origin, 48, 0, z0 + 14)[1]}
                  stroke="#ffffff"
                  strokeWidth={2}
                  strokeOpacity={0.65}
                />

                {/* 3. Floor Slab (extruded bevels + blonde oak top) */}
                <polygon
                  points={pts([
                    isoPt(origin, U_SHAFT, V_OFFICE, z0),
                    isoPt(origin, U, V_OFFICE, z0),
                    isoPt(origin, U, V_OFFICE, z0 - SLAB_T),
                    isoPt(origin, U_SHAFT, V_OFFICE, z0 - SLAB_T),
                  ])}
                  fill={selected ? "#dfe4ff" : "#e5d6c3"}
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
                <polygon
                  points={pts([
                    isoPt(origin, U, 0, z0),
                    isoPt(origin, U, V_OFFICE, z0),
                    isoPt(origin, U, V_OFFICE, z0 - SLAB_T),
                    isoPt(origin, U, 0, z0 - SLAB_T),
                  ])}
                  fill={selected ? "#cfd7fe" : "#d6c3ac"}
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
                <polygon
                  points={pts([
                    isoPt(origin, 0, 0, z0),
                    isoPt(origin, U, 0, z0),
                    isoPt(origin, U, V_OFFICE, z0),
                    isoPt(origin, 0, V_OFFICE, z0),
                  ])}
                  fill={selected ? "#eef1ff" : "#f5e9d7"}
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
                {/* Subtle oak floor plank lines */}
                {[42, 84, 126].map((pv) => {
                  const a = isoPt(origin, 0, pv, z0);
                  const b = isoPt(origin, U, pv, z0);
                  return (
                    <line
                      key={pv}
                      x1={a[0]}
                      y1={a[1]}
                      x2={b[0]}
                      y2={b[1]}
                      stroke={selected ? "#dbe2fe" : "#eadbc5"}
                      strokeWidth={1}
                    />
                  );
                })}

                {/* 4. Elevator Core Block with metallic double doors */}
                <polygon
                  points={pts([
                    isoPt(origin, U_SHAFT, V_OFFICE - 34, z0),
                    isoPt(origin, U_SHAFT, V_OFFICE, z0),
                    isoPt(origin, U_SHAFT, V_OFFICE, z1),
                    isoPt(origin, U_SHAFT, V_OFFICE - 34, z1),
                  ])}
                  fill="#e9eff5"
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
                {/* Elevator doors */}
                <polygon
                  points={pts([
                    isoPt(origin, U_SHAFT, V_OFFICE - 27, z0),
                    isoPt(origin, U_SHAFT, V_OFFICE - 7, z0),
                    isoPt(
                      origin,
                      U_SHAFT,
                      V_OFFICE - 7,
                      z0 + Math.min(54, wallH - 12),
                    ),
                    isoPt(
                      origin,
                      U_SHAFT,
                      V_OFFICE - 27,
                      z0 + Math.min(54, wallH - 12),
                    ),
                  ])}
                  fill={selected ? "#c7d2fe" : "#cbd5e1"}
                  stroke="#475569"
                  strokeWidth={1.1}
                />
                <line
                  x1={isoPt(origin, U_SHAFT, V_OFFICE - 17, z0)[0]}
                  y1={isoPt(origin, U_SHAFT, V_OFFICE - 17, z0)[1]}
                  x2={
                    isoPt(
                      origin,
                      U_SHAFT,
                      V_OFFICE - 17,
                      z0 + Math.min(54, wallH - 12),
                    )[0]
                  }
                  y2={
                    isoPt(
                      origin,
                      U_SHAFT,
                      V_OFFICE - 17,
                      z0 + Math.min(54, wallH - 12),
                    )[1]
                  }
                  stroke="#475569"
                  strokeWidth={1}
                />

                {/* 5. Potted plants & Seated Isometric Workstations */}
                {(() => {
                  const rightPlant = isoPt(origin, U - 16, 18, z0);
                  const leftPlant = isoPt(
                    origin,
                    U_SHAFT + 14,
                    V_OFFICE - 14,
                    z0,
                  );
                  return (
                    <>
                      <IsoPlant
                        x={rightPlant[0]}
                        y={rightPlant[1]}
                        scale={0.68}
                      />
                      <IsoPlant
                        x={leftPlant[0]}
                        y={leftPlant[1]}
                        scale={0.74}
                      />
                    </>
                  );
                })()}

                {deskItems.map(({ agent, u, v }, idx) => {
                  const [dx, dy] = isoPt(origin, u, v, z0);
                  return (
                    <BuildingDesk
                      key={agent.id}
                      roomId={room.id}
                      floor={floor}
                      agent={agent}
                      x={dx}
                      y={dy}
                      previewActive={idx < 2}
                      preview={preview}
                      selected={selected && selectedAgentId === agent.id}
                      onAgent={onAgent}
                      onConfigureAgent={onConfigureAgent}
                    />
                  );
                })}

                {/* 6. Right-corner glass curtain return fin */}
                <polygon
                  points={pts([
                    isoPt(origin, U, 0, z0),
                    isoPt(origin, U, 24, z0),
                    isoPt(origin, U, 24, z1),
                    isoPt(origin, U, 0, z1),
                  ])}
                  fill="url(#isoGlassWall)"
                  stroke="#334155"
                  strokeWidth={1.2}
                  strokeLinejoin="round"
                />

                {/* 7. Left Glass Stairwell Tower (stairs + translucent glass shaft) */}
                <polygon
                  points={pts([
                    isoPt(origin, 0, V_OFFICE, z0),
                    isoPt(origin, 0, V_SHAFT, z0),
                    isoPt(origin, 0, V_SHAFT, z1),
                    isoPt(origin, 0, V_OFFICE, z1),
                  ])}
                  fill="#eef4f9"
                  stroke="#334155"
                  strokeWidth={1.2}
                />
                <polygon
                  points={pts([
                    isoPt(origin, 0, V_OFFICE, z0),
                    isoPt(origin, U_SHAFT, V_OFFICE, z0),
                    isoPt(origin, U_SHAFT, V_SHAFT, z0),
                    isoPt(origin, 0, V_SHAFT, z0),
                  ])}
                  fill="#dbe4ee"
                  stroke="#475569"
                  strokeWidth={1}
                />
                {renderStairFlight(origin, z0, wallH)}
                {/* Front-left & front-right stairwell glass faces */}
                <polygon
                  points={pts([
                    isoPt(origin, 0, V_SHAFT, z0 - (k === 0 ? SLAB_T : 0)),
                    isoPt(
                      origin,
                      U_SHAFT,
                      V_SHAFT,
                      z0 - (k === 0 ? SLAB_T : 0),
                    ),
                    isoPt(origin, U_SHAFT, V_SHAFT, z1),
                    isoPt(origin, 0, V_SHAFT, z1),
                  ])}
                  fill="url(#isoStairGlass)"
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
                <polygon
                  points={pts([
                    isoPt(
                      origin,
                      U_SHAFT,
                      V_OFFICE,
                      z0 - (k === 0 ? SLAB_T : 0),
                    ),
                    isoPt(
                      origin,
                      U_SHAFT,
                      V_SHAFT,
                      z0 - (k === 0 ? SLAB_T : 0),
                    ),
                    isoPt(origin, U_SHAFT, V_SHAFT, z1),
                    isoPt(origin, U_SHAFT, V_OFFICE, z1),
                  ])}
                  fill="url(#isoStairGlass)"
                  stroke="#334155"
                  strokeWidth={1.3}
                  strokeLinejoin="round"
                />
              </g>
            );
          })}

          {/* Top Roof Parapet Cap */}
          <g stroke="#334155" strokeWidth={1.35} strokeLinejoin="round">
            {/* Stairwell + Elevator roof cap */}
            <polygon
              points={pts([
                isoPt(origin, 0, V_OFFICE - 34, roofZ),
                isoPt(origin, U_SHAFT, V_OFFICE - 34, roofZ),
                isoPt(origin, U_SHAFT, V_SHAFT, roofZ),
                isoPt(origin, 0, V_SHAFT, roofZ),
              ])}
              fill="#f8fafc"
            />
            {/* Back-left & back-right wall top coping */}
            <polygon
              points={pts([
                isoPt(origin, -4, -4, roofZ),
                isoPt(origin, 0, 0, roofZ),
                isoPt(origin, 0, V_OFFICE - 34, roofZ),
                isoPt(origin, -4, V_OFFICE - 34, roofZ),
              ])}
              fill="#f1f5f9"
            />
            <polygon
              points={pts([
                isoPt(origin, -4, -4, roofZ),
                isoPt(origin, U, -4, roofZ),
                isoPt(origin, U, 0, roofZ),
                isoPt(origin, 0, 0, roofZ),
              ])}
              fill="#f8fafc"
            />
          </g>

          {/* 3D Glowing Indigo Selection Collar around Selected Floor Slab */}
          {(() => {
            const zSel = selectedK * FLOOR_H;
            const collarPts = pts([
              isoPt(origin, U_SHAFT, V_OFFICE, zSel + 1),
              isoPt(origin, U + 3, V_OFFICE + 3, zSel + 1),
              isoPt(origin, U + 3, -2, zSel + 1),
            ]);
            const collarLowPts = pts([
              isoPt(origin, U_SHAFT, V_OFFICE, zSel - SLAB_T - 1),
              isoPt(origin, U + 3, V_OFFICE + 3, zSel - SLAB_T - 1),
              isoPt(origin, U + 3, -2, zSel - SLAB_T - 1),
            ]);
            return (
              <g filter="url(#isoSelectGlow)" pointerEvents="none">
                <polyline
                  points={collarPts}
                  fill="none"
                  stroke="rgba(99, 102, 241, 0.25)"
                  strokeWidth={8}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <polyline
                  points={collarPts}
                  fill="none"
                  stroke="#4644ce"
                  strokeWidth={2.4}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <polyline
                  points={collarLowPts}
                  fill="none"
                  stroke="#4644ce"
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </g>
            );
          })()}
        </svg>

        {/* Floating Indigo "进入办公区 →" Pill anchored to Selected Floor's right corner */}
        {selectedFloorItem && (
          <button
            type="button"
            className="iso-enter-floor-btn"
            style={{
              left: `${((enterAnchor[0] + 14) / svgW) * 100}%`,
              top: `${(enterAnchor[1] / svgH) * 100}%`,
            }}
            onClick={() => (onEnter ?? onRoom)(selectedFloorItem.room.id)}
          >
            <span>进入办公区</span>
            <span aria-hidden="true">→</span>
          </button>
        )}
      </div>
    </div>
  );
});
