import { Character } from "./Character";
import { Icon } from "./Icon";

interface Props {
  onCreate: () => void;
  onPreview: () => void;
  onOpenLan?: () => void;
}

/** 尚未创建任何工作区时办公区画布的引导页。 */
export function StudioWelcome({ onCreate, onPreview, onOpenLan }: Props) {
  return (
    <section className="studio-welcome">
      <Character id="lead" size={96} />
      <h2>从一个本地项目目录开始</h2>
      <p className="studio-welcome-sub">
        1 个项目文件夹对应 1 间协作工作室：主管统筹拆单，专员在独立 Git Worktree
        并行编码，支持常驻终端与局域网手机遥控
      </p>
      <div className="studio-welcome-actions">
        <button type="button" className="btn btn-emerald" onClick={onCreate}>
          <Icon name="plus" size={15} />
          新建工作区
        </button>
        <button type="button" className="btn" onClick={onPreview}>
          查看示例团队
        </button>
        {onOpenLan && (
          <button type="button" className="btn" onClick={onOpenLan}>
            <Icon name="smartphone" size={15} />
            手机局域网连接
          </button>
        )}
      </div>
    </section>
  );
}
