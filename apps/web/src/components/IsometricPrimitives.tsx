import { CHARACTER_PRESETS } from "@agent-office/shared";

/**
 * Shared 2.5D Isometric projection & architectural vector furniture primitives
 * (30° true isometric: u -> down-right, v -> down-left, z -> up)
 */

export const COS30 = 0.8660254;
export const SIN30 = 0.5;

export interface IsoOrigin {
  cx: number;
  cy: number;
}

export function isoPt(
  o: IsoOrigin,
  u: number,
  v: number,
  z = 0,
): [number, number] {
  return [o.cx + (u - v) * COS30, o.cy + (u + v) * SIN30 - z];
}

export function pts(list: ReadonlyArray<[number, number]>): string {
  return list.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
}

/** Sleek cylindrical planter + layered green foliage */
export function IsoPlant({
  x,
  y,
  scale = 1,
}: {
  x: number;
  y: number;
  scale?: number;
}) {
  return (
    <g
      transform={`translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale})`}
      stroke="#233039"
      strokeWidth={1.1}
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <ellipse
        cx={0}
        cy={2}
        rx={13}
        ry={6}
        fill="rgba(33, 27, 36, 0.24)"
        stroke="none"
      />
      <path
        d="M -8 -9 L -6.5 1 C -6.5 3.5, 6.5 3.5, 6.5 1 L 8 -9 Z"
        fill="#c29473"
      />
      <path d="M-7 -8L-6 0Q-5 2 0 2V-8Z" fill="#efc5a0" stroke="none" />
      <ellipse cx={0} cy={-9} rx={8.6} ry={3.9} fill="#efcead" />
      <ellipse cx={0} cy={-9} rx={6.8} ry={2.6} fill="#4c3d3d" stroke="none" />
      <path
        d="M0 -9L-2 -33 M0 -13L9 -26 M0 -18L-12 -25"
        fill="none"
        stroke="#294c3b"
        strokeWidth="2"
      />
      <path d="M-1 -17Q-14 -18 -17 -30Q-2 -30 -1 -17Z" fill="#5c9a73" />
      <path d="M0 -15Q1 -33 13 -34Q13 -20 0 -15Z" fill="#3f8568" />
      <path d="M-1 -21Q-10 -31 -4 -41Q5 -33 -1 -21Z" fill="#80b989" />
      <path d="M0 -10Q-5 -24 -17 -18Q-12 -9 0 -10Z" fill="#3a7b5d" />
      <path d="M0 -10Q4 -24 16 -21Q13 -11 0 -10Z" fill="#6aa978" />
      <path
        d="M-1 -22L-3 -34 M-2 -18L-11 -25 M1 -16L9 -28 M2 -11L11 -18 M-2 -11L-11 -16"
        stroke="#23523e"
        fill="none"
        opacity=".78"
      />
    </g>
  );
}

/**
 * Isometric workstation: chair (-u,-v) -> seated upper-body sprite -> tabletop -> front-right monitor(s).
 * Positioned so the character's head, face, shoulders, badge, and arms are 100% unobstructed.
 */
export function IsoWorkDesk({
  x,
  y,
  scale = 1,
  occupied = true,
  spriteId,
  active = false,
  executive = false,
  selected = false,
}: {
  x: number;
  y: number;
  scale?: number;
  occupied?: boolean;
  spriteId?: string;
  active?: boolean;
  executive?: boolean;
  selected?: boolean;
}) {
  const o: IsoOrigin = { cx: 0, cy: 0 };
  const halfLen = executive ? 30 : 24; // along v
  const halfWid = executive ? 14.5 : 12; // along u
  const deskH = 15;
  const topThick = 2.6;

  const p00 = isoPt(o, -halfWid, -halfLen, deskH);
  const p10 = isoPt(o, halfWid, -halfLen, deskH);
  const p11 = isoPt(o, halfWid, halfLen, deskH);
  const p01 = isoPt(o, -halfWid, halfLen, deskH);

  const b10 = isoPt(o, halfWid, -halfLen, deskH - topThick);
  const b11 = isoPt(o, halfWid, halfLen, deskH - topThick);
  const b01 = isoPt(o, -halfWid, halfLen, deskH - topThick);

  const s00 = isoPt(o, -halfWid - 2, -halfLen - 2, 0);
  const s10 = isoPt(o, halfWid + 3, -halfLen - 2, 0);
  const s11 = isoPt(o, halfWid + 3, halfLen + 3, 0);
  const s01 = isoPt(o, -halfWid - 2, halfLen + 3, 0);

  const legPositions: Array<[number, number]> = [
    [-halfWid + 2, -halfLen + 2],
    [halfWid - 2, -halfLen + 2],
    [halfWid - 2, halfLen - 2],
    [-halfWid + 2, halfLen - 2],
  ];

  const topFill = executive ? "#ffdaac" : "#f9fbfd";
  const sideLeftFill = executive ? "#caa071" : "#d9e2ec";
  const sideRightFill = executive ? "#ae805b" : "#b3c0cc";
  const strokeColor = "#293343";

  const chairPos = isoPt(o, -halfWid - 3, -4, 0);
  const spritePivot = isoPt(o, -halfWid - 1, -4, deskH);

  return (
    <g
      transform={`translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale})`}
    >
      {/* Ground shadow */}
      <polygon
        points={pts([s00, s10, s11, s01])}
        fill="rgba(38, 28, 36, 0.13)"
      />

      {/* Active working emerald floor ring */}
      {active && !selected && (
        <polygon
          points={pts([
            isoPt(o, -halfWid - 9, -halfLen - 6, 0),
            isoPt(o, halfWid + 6, -halfLen - 6, 0),
            isoPt(o, halfWid + 6, halfLen + 6, 0),
            isoPt(o, -halfWid - 9, halfLen + 6, 0),
          ])}
          fill="rgba(25, 149, 112, 0.14)"
          stroke="#199570"
          strokeWidth={1.5}
        />
      )}

      {/* Selected floor ring */}
      {selected && (
        <polygon
          points={pts([
            isoPt(o, -halfWid - 10, -halfLen - 7, 0),
            isoPt(o, halfWid + 7, -halfLen - 7, 0),
            isoPt(o, halfWid + 7, halfLen + 7, 0),
            isoPt(o, -halfWid - 10, halfLen + 7, 0),
          ])}
          fill="rgba(53, 120, 220, 0.17)"
          stroke="#3578dc"
          strokeWidth={2}
        />
      )}

      {/* 1. Rolling ergonomic chair base & backrest behind character */}
      <g
        transform={`translate(${chairPos[0].toFixed(1)}, ${chairPos[1].toFixed(1)})`}
      >
        <ellipse cx={0} cy={2} rx={8.5} ry={4.2} fill="rgba(15, 23, 42, 0.1)" />
        <line x1={0} y1={-7} x2={0} y2={1} stroke="#475569" strokeWidth={2} />
        <line x1={-6} y1={2} x2={6} y2={2} stroke="#475569" strokeWidth={1.5} />
        <line x1={-3} y1={0} x2={3} y2={4} stroke="#475569" strokeWidth={1.5} />
        <ellipse
          cx={0}
          cy={-8}
          rx={9}
          ry={4.8}
          fill="#64748b"
          stroke="#334155"
          strokeWidth={1.2}
        />
        <path
          d={
            occupied
              ? "M -8 -9 L -8 -23 C -8 -26, 2 -26, 2 -23 L 2 -9 Z"
              : "M -6 -9 L -6 -21 C -6 -23, 4 -24, 5 -21 L 5 -9 Z"
          }
          fill="#475569"
          stroke="#334155"
          strokeWidth={1.2}
        />
      </g>

      {/* 2. Seated character positioned cleanly at waist-level with the tabletop */}
      {/* The wrapper's local origin sits at the seat so CSS flinch animations pivot there. */}
      {occupied && spriteId && (
        <g transform={`translate(${spritePivot[0]}, ${spritePivot[1]})`}>
          <g className="iso-seated-sprite">
            <IsoSeatedSprite
              o={{ cx: -spritePivot[0], cy: -spritePivot[1] }}
              u={-halfWid - 1}
              v={-4}
              deskH={deskH}
              spriteId={spriteId}
              size={executive ? 64 : 58}
            />
          </g>
        </g>
      )}

      {/* 3. Executive front modesty panel */}
      {executive && (
        <polygon
          points={pts([
            isoPt(o, halfWid - 1.5, -halfLen + 2, deskH - topThick),
            isoPt(o, halfWid - 1.5, halfLen - 2, deskH - topThick),
            isoPt(o, halfWid - 1.5, halfLen - 2, 3),
            isoPt(o, halfWid - 1.5, -halfLen + 2, 3),
          ])}
          fill="#996c47"
          stroke={strokeColor}
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
      )}

      {/* 4. Slender steel desk legs */}
      {legPositions.map(([lu, lv], idx) => {
        const top = isoPt(o, lu, lv, deskH - topThick);
        const bot = isoPt(o, lu, lv, 0);
        return (
          <line
            key={idx}
            x1={top[0]}
            y1={top[1]}
            x2={bot[0]}
            y2={bot[1]}
            stroke="#374356"
            strokeWidth={2.4}
            strokeLinecap="round"
          />
        );
      })}

      {/* 5. Desk bevels + tabletop */}
      <polygon
        points={pts([p01, p11, b11, b01])}
        fill={sideLeftFill}
        stroke={strokeColor}
        strokeWidth={1.2}
        strokeLinejoin="round"
      />
      <polygon
        points={pts([p11, p10, b10, b11])}
        fill={sideRightFill}
        stroke={strokeColor}
        strokeWidth={1.2}
        strokeLinejoin="round"
      />
      <polygon
        points={pts([p00, p10, p11, p01])}
        fill={topFill}
        stroke={strokeColor}
        strokeWidth={1.3}
        strokeLinejoin="round"
      />

      {/* Keyboard, desk mat and mouse lie on the tabletop's projected plane. */}
      {occupied && (
        <g
          transform={`matrix(${COS30} ${SIN30} ${-COS30} ${SIN30} -2 -${deskH + 1})`}
        >
          <rect x="-6" y="-15" width="11" height="26" rx="1.2" fill="#6f7986" />
          <rect x="-4" y="-7" width="6" height="16" rx=".6" fill="#273445" />
          <path
            d="M-2.5 -6V8M-.5 -6V8"
            stroke="#bac4cf"
            strokeWidth="1"
            strokeDasharray="1.3 .7"
          />
          <ellipse
            cx="-1.6"
            cy="-11.5"
            rx="2.5"
            ry="1.8"
            fill="#e9e4d8"
            stroke="#3e5062"
            strokeWidth=".6"
          />
        </g>
      )}

      {/* 6. Monitor(s) placed along the front-right (+u) edge so they never block the character */}
      {executive ? (
        <>
          <IsoMonitor
            o={o}
            u={halfWid - 3.5}
            v={-9}
            z={deskH}
            active={active}
            dark
          />
          <IsoMonitor
            o={o}
            u={halfWid - 3.5}
            v={8}
            z={deskH}
            active={active}
            dark
          />
        </>
      ) : (
        <IsoMonitor
          o={o}
          u={halfWid - 3.2}
          v={4.5}
          z={deskH}
          active={active}
          dark={false}
        />
      )}

      {/* 7. Coffee mug accent on left-front corner of desk */}
      {occupied && (
        <g
          transform={`translate(${isoPt(o, 2, halfLen - 6, deskH)[0].toFixed(1)}, ${isoPt(o, 2, halfLen - 6, deskH)[1].toFixed(1)})`}
        >
          <path
            d="M1 -4C6 -5 6 0 1 -1"
            fill="none"
            stroke="#394350"
            strokeWidth="1.1"
          />
          <rect
            x={-2.3}
            y={-4.6}
            width={4.6}
            height={4.6}
            rx={1}
            fill={active ? "#e48f5b" : "#acc2ce"}
            stroke="#334155"
            strokeWidth={1}
          />
          <ellipse
            cy="-4.6"
            rx="2.3"
            ry="1"
            fill="#654136"
            stroke="#fff3e0"
            strokeWidth=".6"
          />
        </g>
      )}
    </g>
  );
}

function IsoMonitor({
  o,
  u,
  v,
  z,
  active,
  dark,
}: {
  o: IsoOrigin;
  u: number;
  v: number;
  z: number;
  active: boolean;
  dark: boolean;
}) {
  const standBase = isoPt(o, u + 1.4, v, z);
  const s0 = isoPt(o, u, v - 7, z + 2.5);
  const s1 = isoPt(o, u, v + 7, z + 2.5);
  const s2 = isoPt(o, u, v + 7, z + 12.8);
  const s3 = isoPt(o, u, v - 7, z + 12.8);

  const fill = dark ? "#1d304a" : "#354963";

  return (
    <g stroke="#1e2838" strokeWidth={1.2} strokeLinejoin="round">
      <line
        x1={standBase[0]}
        y1={standBase[1]}
        x2={standBase[0]}
        y2={standBase[1] - 4.5}
        stroke="#64748b"
        strokeWidth={1.8}
      />
      <ellipse
        cx={standBase[0]}
        cy={standBase[1]}
        rx={3.2}
        ry={1.6}
        fill="#94a3b8"
        stroke="#475569"
        strokeWidth={1}
      />
      <polygon points={pts([s0, s1, s2, s3])} fill={fill} />
      <g
        transform={`translate(${s2.join(" ")}) skewY(-30)`}
        opacity={active ? 1 : 0.53}
      >
        <path d="M1 1.5H11" stroke={active ? "#54d6aa" : "#8296b6"} />
        <path d="M2 4H7M4 6H10M4 8H6" stroke="#97cbef" strokeWidth=".95" />
        {active && (
          <path d="M8 4H10M7 8H9" stroke="#f8c78b" strokeWidth=".95" />
        )}
      </g>
    </g>
  );
}

/**
 * Upper-body sprite from /art/team-atlas.webp (5×3 grid) anchored at tabletop waist level
 * so head, face, shoulders, outfit, and hands sit naturally above the desk surface.
 */
export function IsoSeatedSprite({
  o,
  u,
  v,
  deskH,
  spriteId,
  size = 58,
}: {
  o: IsoOrigin;
  u: number;
  v: number;
  deskH: number;
  spriteId: string;
  size?: number;
}) {
  const index = Math.max(
    0,
    CHARACTER_PRESETS.findIndex((p) => p.id === spriteId),
  );
  const col = index % 5;
  const row = Math.floor(index / 5);
  const [tableBackX, tableBackY] = isoPt(o, u, v, deskH);
  const cropRatio = 0.7;
  const cropH = size * cropRatio;

  return (
    <svg
      x={tableBackX - size / 2}
      y={tableBackY - cropH + 3}
      width={size}
      height={cropH}
      viewBox="0 0 100 70"
      overflow="hidden"
    >
      <image
        href="/art/team-atlas.webp"
        x={-col * 100}
        y={-row * 100}
        width={500}
        height={300}
        preserveAspectRatio="none"
      />
    </svg>
  );
}
