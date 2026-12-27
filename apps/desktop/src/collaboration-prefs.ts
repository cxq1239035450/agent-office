import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  normalizeCollaborationPrefs,
  normalizeAlertPreferences,
} from '@agent-office/shared';

/** Only the main process chooses the profile directory. No renderer-supplied path is opened. */
export function desktopCollaborationPrefs(profile: string) {
  return profileFile(
    profile,
    'collaboration.json',
    normalizeCollaborationPrefs,
  );
}

export function desktopAlertPreferences(profile: string) {
  return profileFile(profile, 'notifications.json', normalizeAlertPreferences);
}

function profileFile<T>(
  profile: string,
  name: string,
  normalize: (value: unknown) => T,
) {
  const file = join(profile, name);
  const limit = 1024 * 1024;
  return {
    read() {
      try {
        if (statSync(file).size > limit) return null;
        return normalize(JSON.parse(readFileSync(file, 'utf8')));
      } catch {
        return null;
      }
    },
    save(prefs: unknown) {
      try {
        const contents = JSON.stringify(normalize(prefs));
        if (Buffer.byteLength(contents) > limit) return false;
        writeFileSync(file + '.tmp', contents, { mode: 0o600 });
        renameSync(file + '.tmp', file);
        return true;
      } catch {
        return false;
      }
    },
  };
}
