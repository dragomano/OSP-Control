// Desktop preferences live in settings.toml; localStorage is only a migration source or browser fallback.
type Snapshot = { values: Record<string, string>; migrationNeeded: boolean };
type SettingsError = Error & { params?: Record<string, string> };
const EVENT = 'ospanel:settings-error';
export const CODE_FONT_KEY = 'ospanel.codeFont';
export const GITHUB_STAR_DISMISSED_KEY = 'ospanel.githubStarDismissed';
export const HIDDEN_NODE_PACKAGE_MANAGERS_KEY = 'ospanel.hiddenNodePackageManagers';
export const WINDOW_BACKDROP_KEY = 'ospanel.windowBackdrop';
const keys = new Set([
  'ospanel.lang',
  'ospanel.theme',
  WINDOW_BACKDROP_KEY,
  'ospanel.colorTheme',
  'ospanel.accent',
  'ospanel.font',
  CODE_FONT_KEY,
  'ospanel.scale',
  'ospanel.sidebar',
  'ospanel.notify',
  GITHUB_STAR_DISMISSED_KEY,
  'ospanel.autostartProjects',
  'ospanel.autostartPanel',
  'ospanel.path',
  'ospanel.checkAppUpdates',
  'ospanel.checkServiceUpdates',
  'ospanel.closeToTray',
  'ospanel.moduleUpdateSources',
  'ospanel.backupExcludedFolders',
  HIDDEN_NODE_PACKAGE_MANAGERS_KEY,
]);
export const MENU_TREE_KEY = 'ospanel.menuTree';
export const PROJECT_TAGS_KEY = 'ospanel.projectTags';
// Earlier releases scoped both keys by the installation path (`ospanel.menuTree.<path>` and
// `ospanel.projectTags.v1:<path>`); the flat names replace them.
const scopedKey = (key: string) => {
  if (key === MENU_TREE_KEY || key.startsWith(`${MENU_TREE_KEY}.`)) return MENU_TREE_KEY;
  if (key === PROJECT_TAGS_KEY || key.startsWith(`${PROJECT_TAGS_KEY}.`)) return PROJECT_TAGS_KEY;
  return key;
};
const scopeSuffix = (path: string | undefined) =>
  path
    ?.trim()
    .replace(/[\\/]+/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase() || 'default';
const scopeName = (name: string) => name.replace(/^v1:/, '');
const migratedKey = (key: string) => keys.has(key) || scopedKey(key) !== key;
let desktopValues: Record<string, string> | null = null;
let browserOverride: Pick<Storage, 'getItem' | 'setItem'> | undefined;
const pending: Record<string, string> = {};
let running: Promise<boolean> | null = null;
let failure: SettingsError | null = null;
let migrationPending = false;
let firstLaunchDefaults: Record<string, string> = {};

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    return await invoke<T>(name, args);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error)
      throw Object.assign(new Error(String(error.code)), {
        params: 'params' in error ? error.params : undefined,
      });
    throw error instanceof Error ? error : new Error(String(error));
  }
}
function report(error: SettingsError | null) {
  failure = error;
  window.dispatchEvent(new Event(EVENT));
}
function legacyValues(): Record<string, string> {
  const result: Record<string, string> = {};
  const scoped: Record<string, Record<string, string>> = { [MENU_TREE_KEY]: {}, [PROJECT_TAGS_KEY]: {} };
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key || !migratedKey(key)) continue;
    const value = localStorage.getItem(key);
    if (value === null) continue;
    const flat = scopedKey(key);
    if (flat === key) result[key] = value;
    else scoped[flat][key.slice(flat.length + 1)] = value;
  }
  // The path-scoped sources may hold one entry per installation; the selected one wins.
  const selected = scopeSuffix(result['ospanel.path']);
  for (const [flat, entries] of Object.entries(scoped)) {
    const names = Object.keys(entries).sort();
    const name =
      names.find((item) => scopeName(item) === selected) ??
      names.find((item) => scopeName(item) === 'default') ??
      names[0];
    if (name !== undefined) result[flat] = entries[name];
  }
  return result;
}
function clearLegacy(values: Record<string, string>) {
  // Never remove source data until the native migration has succeeded.
  try {
    const known = Object.keys(values);
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && migratedKey(key) && known.includes(scopedKey(key))) localStorage.removeItem(key);
    }
  } catch {
    /* A later launch can retry cleanup. */
  }
}

function migrateSettings(native: Record<string, string>): Promise<Snapshot> {
  const legacy = legacyValues();
  if (Object.keys(native).length === 0 && Object.keys(legacy).length === 0) {
    Object.assign(legacy, firstLaunchDefaults);
  }
  return command<Snapshot>('migrate_settings', { legacy });
}

export async function initializeSettings(defaults: Record<string, string> = {}): Promise<void> {
  if (!('__TAURI_INTERNALS__' in window)) {
    if (!browserOverride && Object.keys(defaults).length && Object.keys(legacyValues()).length === 0) {
      for (const [key, value] of Object.entries(defaults)) localStorage.setItem(key, value);
    }
    return;
  }
  firstLaunchDefaults = defaults;
  desktopValues = {};
  try {
    const snapshot = await command<Snapshot>('load_settings');
    desktopValues = snapshot.values;
    if (snapshot.migrationNeeded) {
      migrationPending = true;
      const migrated = await migrateSettings(snapshot.values);
      desktopValues = migrated.values;
      migrationPending = false;
    }
    clearLegacy(desktopValues);
    report(null);
  } catch (error) {
    report(error as SettingsError);
  }
}

export function setBrowserStorage(storage?: Pick<Storage, 'getItem' | 'setItem'>): void {
  browserOverride = storage;
}

export function browserStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  return browserOverride ?? window.localStorage;
}

export const settingsStorage = {
  getItem(key: string): string | null {
    return desktopValues === null ? browserStorage().getItem(key) : (desktopValues[key] ?? null);
  },
  setItem(key: string, value: string): void {
    if (desktopValues === null) {
      browserStorage().setItem(key, value);
      return;
    }
    if (desktopValues[key] === value) return;
    desktopValues[key] = value;
    pending[key] = value;
    // Queue edits in order. A persistent error banner retains failed edits for an explicit retry.
    if (!failure) void flushSettings();
  },
};

export function settingsFailure(): SettingsError | null {
  return failure;
}
export function subscribeSettingsFailure(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}

export function hasPendingSettings(): boolean {
  return running !== null || migrationPending || Object.keys(pending).length > 0;
}

export function flushSettings(): Promise<boolean> {
  if (running) return running;
  running = Promise.resolve().then(async () => {
    try {
      let native = desktopValues ?? {};
      if (failure) {
        const snapshot = await command<Snapshot>('load_settings');
        native = snapshot.values;
        desktopValues = { ...snapshot.values, ...pending };
        migrationPending = snapshot.migrationNeeded;
      }
      if (migrationPending) {
        const migrated = await migrateSettings(native);
        desktopValues = { ...migrated.values, ...pending };
        migrationPending = false;
        clearLegacy(migrated.values);
      }
      while (Object.keys(pending).length) {
        const updates = { ...pending };
        const snapshot = await command<Snapshot>('save_settings', { updates });
        for (const [key, value] of Object.entries(updates)) if (pending[key] === value) delete pending[key];
        desktopValues = { ...snapshot.values, ...pending };
      }
      report(null);
      return true;
    } catch (error) {
      report(error as SettingsError);
      return false;
    } finally {
      running = null;
    }
  });
  return running;
}
