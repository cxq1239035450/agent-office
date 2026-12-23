import { create } from 'zustand';

interface DraftStore {
  prompt: string;
  setPrompt: (prompt: string) => void;
}

/**
 * Unsent composer text. Kept outside `App` state so each keystroke re-renders only the
 * composer; handlers that need the text read it with `getDraftPrompt()` without subscribing.
 */
export const useDraftStore = create<DraftStore>((set) => ({
  prompt: '',
  setPrompt: (prompt) => set({ prompt }),
}));

export const getDraftPrompt = (): string => useDraftStore.getState().prompt;
export const setDraftPrompt = (prompt: string): void =>
  useDraftStore.getState().setPrompt(prompt);

/** Both prompt shortcuts insert text without replacing an unsent instruction. */
export function appendDraftPrompt(prompt: string) {
  const draft = getDraftPrompt();
  setDraftPrompt(draft.trim() ? `${draft}\n${prompt}` : prompt);
}
