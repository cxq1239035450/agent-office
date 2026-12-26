import type { RoomConfig } from "@agent-office/shared";
import { Check, ChevronDown, MessageSquareText } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useUiPrefs } from "../store/uiPrefs";

/** Three connected cells, shared by the trigger and the assignment list. */
export function HiveIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      fill="none"
    >
      <path d="M12 1.6 17 4.5v5.8l-5 2.9-5-2.9V4.5zM7 10.3l-5 2.9V19l5 2.9 5-2.9v-5.8m5-2.9 5 2.9V19l-5 2.9-5-2.9" />
    </svg>
  );
}

export function specialistCount(room: RoomConfig) {
  return room.agents.filter(
    (a) => a.roleType === "worker" && a.id !== room.leadAgentId,
  ).length;
}

export function useHiveMode(room: RoomConfig | null) {
  const preferred = useUiPrefs((s) => room && s.hive[room.id]);
  return Boolean(room && specialistCount(room) >= 2 && preferred !== false);
}

export function HiveModeMenu({
  room,
  preview = false,
}: {
  room: RoomConfig;
  preview?: boolean;
}) {
  const active = useHiveMode(room);
  const setHive = useUiPrefs((s) => s.setHive);
  const count = specialistCount(room);
  const label = active ? "蜂巢模式" : "常规模式";
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className="hive-trigger"
          data-active={active}
          aria-label={`协作方式：${label}`}
          title={`${label} · 切换主管的派单方式`}
        >
          {active ? (
            <HiveIcon />
          ) : (
            <MessageSquareText size={16} aria-hidden="true" />
          )}
          <span>{label}</span>
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="policy-popover hive-menu"
          aria-label="协作方式"
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          loop
        >
          <DropdownMenu.Label className="policy-popover-head">
            {preview ? "只读预览" : room.name} · {count} 位专员
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup
            value={active ? "hive" : "normal"}
            onValueChange={(value) => {
              if (!preview) setHive(room.id, value === "hive");
            }}
          >
            {(["hive", "normal"] as const).map((value) => (
              <DropdownMenu.RadioItem
                value={value}
                key={value}
                className="hive-option"
                disabled={preview || (value === "hive" && count < 2)}
              >
                {value === "hive" ? (
                  <HiveIcon />
                ) : (
                  <MessageSquareText size={17} aria-hidden="true" />
                )}
                <span>
                  <strong>{value === "hive" ? "蜂巢模式" : "常规模式"}</strong>
                  <small>
                    {value === "normal"
                      ? "主管根据任务自行决定是否分派。"
                      : count < 2
                        ? "请先在工作区添加至少两名专员。"
                        : "独立任务批量派发，有依赖的任务按序执行。主管收齐回执后汇总。"}
                  </small>
                </span>
                <DropdownMenu.ItemIndicator>
                  <Check size={16} aria-hidden="true" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
