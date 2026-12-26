import type { ApprovalPolicy, RoomConfig } from '@agent-office/shared';

export function resolveApprovalPolicy(
  room?: Pick<RoomConfig, 'approvalPolicy'>,
): ApprovalPolicy {
  const policy = room?.approvalPolicy;
  if (policy === 'ask' || policy === 'auto' || policy === 'full_access') {
    return policy;
  }
  return 'auto';
}

/**
 * Adds an explicit ask-before-risk instruction when the workspace is in `ask` ("请求批准") mode
 * so headless CLI turns surface external file / network operations via `ask_user`.
 */
export function approvalPolicyPromptNotice(
  policy: ApprovalPolicy,
): string | undefined {
  if (policy !== 'ask') return undefined;
  return [
    '[权限策略: 请求批准]',
    '当前工作区处于「请求批准」模式：在编辑当前工作区之外的文件、发起外部网络请求或执行删除/发布等高风险系统命令前，必须先调用 `ask_user` 征得用户明确批准。',
  ].join('\n');
}
