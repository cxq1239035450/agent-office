import type { CollaborationStep } from '@agent-office/shared';

/** Parse only the last complete, bounded JSON envelope. Never execute its contents. */
export function collaborationMessage(
  text: string,
  tag: 'office-choice' | 'office-claim' | 'office-help',
): Record<string, unknown> | undefined {
  const prefix = '<' + tag + '>';
  const start = text.lastIndexOf(prefix);
  if (start < 0) return;
  const end = text.indexOf('</' + tag + '>', start + prefix.length);
  if (end < 0 || end - start > 2200) return;
  try {
    const data: unknown = JSON.parse(text.slice(start + prefix.length, end));
    if (data && typeof data === 'object' && !Array.isArray(data))
      return data as Record<string, unknown>;
  } catch {
    /* Unknown model output is ordinary text, never an instruction. */
  }
}

export function swarmText(message: string) {
  return message
    .replace(/<office-(claim|help)>[\s\S]{0,2200}?<\/office-\1>/g, '')
    .trim();
}

/** Capture the typed result before the UI summary and handoff report are shortened. */
export function readSwarmStep(
  step: CollaborationStep,
  output: string,
): CollaborationStep {
  if (step.kind === 'claim') {
    const id = collaborationMessage(output, 'office-claim')?.id;
    if (typeof id === 'number' && Number.isInteger(id) && id > 0 && id <= 8)
      return { ...step, claimId: id };
  }
  if (step.kind === 'assignment') {
    const request = collaborationMessage(output, 'office-help');
    const memberId = request?.memberId;
    const question = request?.question;
    if (
      typeof memberId === 'string' &&
      memberId.length <= 180 &&
      typeof question === 'string' &&
      question.trim()
    )
      return {
        ...step,
        help: { memberId, question: question.trim().slice(0, 400) },
      };
  }
  return step;
}
