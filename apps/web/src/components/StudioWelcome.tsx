import { Character } from "./Character";
import { Icon } from "./Icon";

interface Props {
  onCreate: () => void;
  onPreview: () => void;
}

/** 尚未创建任何工作区时办公区画布的引导页。 */
export function StudioWelcome({ onCreate, onPreview }: Props) {
  return (
    <section className="studio-welcome">
      <Character id="lead" size={96} />
      <h2>从一个本地文件夹开始</h2>
      <p className="studio-welcome-sub">
        创建一个工作区，为你的项目配置专属主管与专员团队
      </p>
      <div className="studio-welcome-actions">
        <button className="btn btn-emerald" onClick={onCreate}>
          <Icon name="plus" />
          新建工作区
        </button>
        <button className="btn" onClick={onPreview}>
          查看示例团队
        </button>
      </div>
    </section>
  );
}
