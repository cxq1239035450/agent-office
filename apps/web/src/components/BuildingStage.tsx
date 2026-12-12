import type { ComponentProps, Dispatch, SetStateAction } from "react";
import { Building } from "./Building";

const MIN_ZOOM = 0.7;
const MAX_ZOOM = 1.4;

type Props = Omit<ComponentProps<typeof Building>, "zoom"> & {
  /** 缩放由父组件持有，在办公区与大楼视图之间来回切换时保留用户的缩放比例。 */
  zoom: number;
  onZoomChange: Dispatch<SetStateAction<number>>;
};

/** 大楼总览舞台：缩放工具条 + 2.5D 大楼。 */
export function BuildingStage({ zoom, onZoomChange, ...buildingProps }: Props) {
  return (
    <section className="studio-building-stage">
      <div className="studio-building-tools">
        <div className="zoom-controls">
          <button
            aria-label="缩小大楼"
            disabled={zoom <= MIN_ZOOM}
            onClick={() =>
              onZoomChange((n) => Math.max(MIN_ZOOM, +(n - 0.1).toFixed(1)))
            }
          >
            −
          </button>
          <button aria-label="重置缩放" onClick={() => onZoomChange(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button
            aria-label="放大大楼"
            disabled={zoom >= MAX_ZOOM}
            onClick={() =>
              onZoomChange((n) => Math.min(MAX_ZOOM, +(n + 0.1).toFixed(1)))
            }
          >
            +
          </button>
        </div>
      </div>
      <Building zoom={zoom} {...buildingProps} />
    </section>
  );
}
