import { settingsStorage } from './settingsStorage';

export const BACKUP_EXCLUSIONS_KEY = 'ospanel.backupExcludedFolders';
export const DEFAULT_BACKUP_EXCLUSIONS = ['node_modules', 'vendor'];

export function validBackupFolder(path: string): boolean {
  return path
    .split('/')
    .every(
      (name) =>
        !!name &&
        name === name.trim() &&
        name.length <= 255 &&
        !/[<>:"\\|?*]/.test(name) &&
        ![...name].some((character) => character.charCodeAt(0) < 32) &&
        !/[. ]$/.test(name) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name),
    );
}

export function readBackupExclusions(): string[] {
  const stored = settingsStorage.getItem(BACKUP_EXCLUSIONS_KEY);
  if (stored === null) return [...DEFAULT_BACKUP_EXCLUSIONS];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((name) => typeof name === 'string' && validBackupFolder(name))
    )
      throw new Error();
    return parsed;
  } catch {
    throw new Error('err.settingsInvalid');
  }
}
