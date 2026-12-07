export type AgentWorkbenchTab = "profile" | "abilities" | "memory" | "playbook";

const TAB_ORDER: AgentWorkbenchTab[] = [
  "profile",
  "abilities",
  "memory",
  "playbook",
];

interface Props {
  tab: AgentWorkbenchTab;
  /** 标签文案由父组件计算，以便带上未保存标记与计数。 */
  labels: Record<AgentWorkbenchTab, string>;
  onSelect: (tab: AgentWorkbenchTab) => void;
}

export function WorkbenchTabs({ tab, labels, onSelect }: Props) {
  return (
    <div className="memory-subtabs" role="tablist" aria-label="成员工作台分组">
      {TAB_ORDER.map((key) => (
        <button
          key={key}
          type="button"
          role="tab"
          aria-selected={tab === key}
          onClick={() => onSelect(key)}
        >
          {labels[key]}
        </button>
      ))}
    </div>
  );
}
