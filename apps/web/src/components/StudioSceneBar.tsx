import type { RoomConfig } from "@agent-office/shared";
import { Icon } from "./Icon";

export const STUDIO_ZOOM_MIN = 70;
export const STUDIO_ZOOM_MAX = 180;
const STEP = 10;

/** Title and zoom controls above the 2D office. */
export function StudioSceneBar({
  room,
  zoom,
  onZoom,
}: {
  room: RoomConfig;
  zoom: number;
  onZoom: (next: number) => void;
}) {
  return (
    <div className="studio-scene-bar">
      <Icon name="folder" size={15} />
      <strong>{room.name}</strong>
      <span>{room.agents.length} 位成员</span>
      <div className="scene-controls" role="group" aria-label="办公区缩放">
        <button
          type="button"
          aria-label="缩小办公区"
          disabled={zoom <= STUDIO_ZOOM_MIN}
          onClick={() => onZoom(zoom - STEP)}
        >
          <Icon name="minus" size={14} />
        </button>
        <button
          type="button"
          aria-label="重置办公区缩放"
          title="适应窗口"
          onClick={() => onZoom(100)}
        >
          {zoom}%
        </button>
        <button
          type="button"
          aria-label="放大办公区"
          disabled={zoom >= STUDIO_ZOOM_MAX}
          onClick={() => onZoom(zoom + STEP)}
        >
          <Icon name="plus" size={14} />
        </button>
      </div>
    </div>
  );
}
