import { useState } from "react";
import type { ApprovalPolicy } from "@agent-office/shared";
import {
  Check,
  ChevronDown,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";

export interface ApprovalPolicyMeta {
  id: ApprovalPolicy;
  label: string;
  description: string;
  danger?: boolean;
}

export const APPROVAL_POLICY_OPTIONS: readonly ApprovalPolicyMeta[] = [
  {
    id: "ask",
    label: "请求批准",
    description: "编辑外部文件和使用互联网时始终询问",
  },
  {
    id: "auto",
    label: "帮我批准",
    description: "仅对检测到的风险操作请求批准",
  },
  {
    id: "full_access",
    label: "完全访问权限",
    description: "可不受限制地访问互联网和你电脑上的任何文件",
    danger: true,
  },
] as const;

export function approvalPolicyLabel(policy?: ApprovalPolicy): string {
  const target = policy ?? "auto";
  return (
    APPROVAL_POLICY_OPTIONS.find((item) => item.id === target)?.label ??
    "帮我批准"
  );
}

interface Props {
  value?: ApprovalPolicy;
  disabled?: boolean;
  saving?: boolean;
  onChange: (next: ApprovalPolicy) => void;
}

/**
 * Codex-style 3-tier operation approval policy selector rendered in the composer toolbar.
 * Full access requires an explicit local user selection and persists outside git-tracked files.
 */
export function ApprovalPolicyMenu({
  value = "auto",
  disabled,
  saving,
  onChange,
}: Props) {
  const [showLearnMore, setShowLearnMore] = useState(false);
  const current =
    APPROVAL_POLICY_OPTIONS.find((item) => item.id === value) ??
    APPROVAL_POLICY_OPTIONS[1];

  const TriggerIcon =
    current.id === "full_access"
      ? ShieldOff
      : current.id === "ask"
        ? ShieldAlert
        : ShieldCheck;

  return (
    <DropdownMenu.Root
      modal={false}
      onOpenChange={(open) => {
        if (!open) setShowLearnMore(false);
      }}
    >
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className={`dock-policy-trigger${current.danger ? " is-full-access" : ""}`}
          disabled={disabled || saving}
          aria-label={`操作批准策略：${current.label}`}
          title={`${current.label} · ${current.description}`}
        >
          <TriggerIcon size={14} aria-hidden="true" />
          <span>{current.label}</span>
          <ChevronDown size={12} className="dock-policy-caret" aria-hidden="true" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="policy-popover"
          aria-label="操作批准策略设置"
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          loop
        >
          <div className="policy-popover-head">
            <span>应如何批准 Agent 操作？</span>
            <button
              type="button"
              className="policy-learn-more"
              aria-expanded={showLearnMore}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setShowLearnMore((v) => !v);
              }}
            >
              {showLearnMore ? "收起说明" : "了解更多"}
            </button>
          </div>
          {showLearnMore && (
            <div className="policy-info-box" role="note">
              <p>
                <strong>请求批准</strong>：限制在工作区沙箱内运行，访问外部文件或网络前先通过审批卡片询问。
              </p>
              <p>
                <strong>帮我批准</strong>：默认工作区自动写入，仅对高风险动作触发审批确认。
              </p>
              <p>
                <strong>完全访问权限</strong>：为本机工作区授予无沙箱限制权限（授权保存在本机数据目录，随仓库检出不会自动开启）。独立质量复查始终保持只读。
              </p>
            </div>
          )}
          <DropdownMenu.RadioGroup
            value={current.id}
            onValueChange={(next) => {
              if (next !== current.id) {
                onChange(next as ApprovalPolicy);
              }
            }}
          >
            {APPROVAL_POLICY_OPTIONS.map((option) => {
              const selected = option.id === current.id;
              return (
                <DropdownMenu.RadioItem
                  key={option.id}
                  value={option.id}
                  className={`policy-option${option.danger ? " is-danger" : ""}${selected ? " is-selected" : ""}`}
                >
                  <div className="policy-option-copy">
                    <span className="policy-option-title">{option.label}</span>
                    <span className="policy-option-desc">
                      {option.description}
                    </span>
                  </div>
                  <span className="policy-option-check" aria-hidden="true">
                    {selected && <Check size={16} strokeWidth={2.2} />}
                  </span>
                </DropdownMenu.RadioItem>
              );
            })}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
