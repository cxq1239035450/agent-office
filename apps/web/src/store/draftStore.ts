import { create } from 'zustand';

/** Keep private drafts in memory only. Shared views of one member use the same key. */
export function draftKey(
  roomId: string | undefined,
  agentId: string | undefined,
  broadcast: boolean,
  preview = false,
  goalId?: string | null,
) {
  if (preview) return 'preview';
  if (broadcast) return 'building:broadcast';
  if (!roomId || !agentId) return '';
  // null identifies the unsent "new goal" draft. undefined is general member chat.
  return JSON.stringify(
    goalId === undefined ? [roomId, agentId] : [roomId, agentId, goalId],
  );
}

const drafts = new Map<string, { text: string }>();
export const useDraftStore = create<{ key: string; prompt: string }>(() => ({
  key: '',
  prompt: '',
}));

export function selectDraft(key: string) {
  if (useDraftStore.getState().key !== key)
    useDraftStore.setState({ key, prompt: drafts.get(key)?.text ?? '' });
}

export const getDraftPrompt = (): string => useDraftStore.getState().prompt;
export function setDraftPrompt(prompt: string) {
  const { key } = useDraftStore.getState();
  if (key === 'preview') return;
  if (prompt) drafts.set(key, { text: prompt });
  else drafts.delete(key);
  useDraftStore.setState({ prompt });
}

/** The response may arrive after the user navigated or started another draft. */
export function clearDraftWhenAccepted(key: string, sentText: string) {
  const submitted = drafts.get(key);
  return () => {
    if (
      !submitted ||
      submitted.text.trim() !== sentText ||
      drafts.get(key) !== submitted
    )
      return;
    drafts.delete(key);
    if (useDraftStore.getState().key === key)
      useDraftStore.setState({ prompt: '' });
  };
}

export function forgetRoomDrafts(roomId: string) {
  for (const key of drafts.keys()) {
    if (key.startsWith('[') && JSON.parse(key)[0] === roomId)
      drafts.delete(key);
  }
}

/** Both prompt shortcuts insert text without replacing an unsent instruction. */
export function appendDraftPrompt(prompt: string) {
  const draft = getDraftPrompt();
  setDraftPrompt(draft.trim() ? `${draft}\n${prompt}` : prompt);
}
