import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const desktop = () => Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
const browser = () => Reflect.deleteProperty(window, '__TAURI_INTERNALS__');

beforeEach(() => {
  vi.resetModules();
  invoke.mockReset();
  localStorage.clear();
  browser();
});
afterEach(browser);

describe('portable settings bridge', () => {
  it('persists first-launch defaults as part of native settings initialization', async () => {
    desktop();
    const defaults = { 'ospanel.colorTheme': 'snowflakes' };
    invoke
      .mockResolvedValueOnce({ values: {}, migrationNeeded: true })
      .mockResolvedValueOnce({ values: defaults, migrationNeeded: false });
    const { initializeSettings, settingsStorage } = await import('../src/settingsStorage');
    await initializeSettings(defaults);
    expect(invoke).toHaveBeenLastCalledWith('migrate_settings', { legacy: defaults });
    expect(settingsStorage.getItem('ospanel.colorTheme')).toBe('snowflakes');
  });

  it('leaves an existing installation on its fallback theme if it has no saved palette', async () => {
    desktop();
    invoke.mockResolvedValue({ values: {}, migrationNeeded: false });
    const { initializeSettings, settingsStorage } = await import('../src/settingsStorage');
    await initializeSettings({ 'ospanel.colorTheme': 'snowflakes' });
    expect(settingsStorage.getItem('ospanel.colorTheme')).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('load_settings', undefined);
  });

  it('keeps browser preferences in localStorage without calling native commands', async () => {
    const { initializeSettings, settingsStorage } = await import('../src/settingsStorage');
    await initializeSettings();
    settingsStorage.setItem('ospanel.theme', 'light');
    expect(settingsStorage.getItem('ospanel.theme')).toBe('light');
    expect(localStorage.getItem('ospanel.theme')).toBe('light');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('hydrates native values before UI reads and ignores stale localStorage', async () => {
    desktop();
    localStorage.setItem('ospanel.theme', 'light');
    localStorage.setItem('unrelated', 'keep');
    invoke.mockResolvedValue({ values: { 'ospanel.theme': 'dark' }, migrationNeeded: false });
    const { initializeSettings, settingsStorage } = await import('../src/settingsStorage');
    await initializeSettings();
    expect(settingsStorage.getItem('ospanel.theme')).toBe('dark');
    expect(localStorage.getItem('ospanel.theme')).toBeNull();
    expect(localStorage.getItem('unrelated')).toBe('keep');
    expect(invoke.mock.calls.map(([command]) => command)).toEqual(['load_settings']);
  });

  it('migrates preferences, flattening path-scoped menu and tag keys, leaving demo data alone', async () => {
    desktop();
    const tags = '{"version":1,"projects":{"api.test":["Client"]}}';
    localStorage.setItem('ospanel.lang', 'ru');
    localStorage.setItem('ospanel.path', 'X:\\TestPanel');
    localStorage.setItem('ospanel.projectTags.v1:x:/testpanel', tags);
    localStorage.setItem(
      'ospanel.projectTags.v1:c:/oldpanel',
      '{"version":1,"projects":{"old.test":["Old"]}}',
    );
    localStorage.setItem('ospanel.menuTree.x:/testpanel', '["Development"]');
    localStorage.setItem('ospanel.demoMenu', '{}');
    invoke
      .mockResolvedValueOnce({ values: {}, migrationNeeded: true })
      .mockImplementationOnce(async (_name, { legacy }) => ({ values: legacy, migrationNeeded: false }));
    const { initializeSettings, settingsStorage } = await import('../src/settingsStorage');
    await initializeSettings({ 'ospanel.colorTheme': 'snowflakes' });
    expect(invoke).toHaveBeenLastCalledWith('migrate_settings', {
      legacy: {
        'ospanel.lang': 'ru',
        'ospanel.path': 'X:\\TestPanel',
        'ospanel.projectTags': tags,
        'ospanel.menuTree': '["Development"]',
      },
    });
    expect(settingsStorage.getItem('ospanel.projectTags')).toBe(tags);
    expect(settingsStorage.getItem('ospanel.menuTree')).toBe('["Development"]');
    expect(localStorage.getItem('ospanel.lang')).toBeNull();
    expect(localStorage.getItem('ospanel.projectTags.v1:x:/testpanel')).toBeNull();
    expect(localStorage.getItem('ospanel.projectTags.v1:c:/oldpanel')).toBeNull();
    expect(localStorage.getItem('ospanel.menuTree.x:/testpanel')).toBeNull();
    expect(localStorage.getItem('ospanel.demoMenu')).toBe('{}');
  });

  it('retains migration sources on a write failure and retries migration before pending changes', async () => {
    desktop();
    localStorage.setItem('ospanel.lang', 'ru');
    invoke
      .mockResolvedValueOnce({ values: {}, migrationNeeded: true })
      .mockRejectedValueOnce({ code: 'err.settingsSaveFailed', params: { path: 'settings.toml' } });
    const { initializeSettings, settingsStorage, settingsFailure, flushSettings } = await import(
      '../src/settingsStorage'
    );
    await initializeSettings();
    expect(localStorage.getItem('ospanel.lang')).toBe('ru');
    expect(settingsFailure()?.message).toBe('err.settingsSaveFailed');
    settingsStorage.setItem('ospanel.theme', 'light');
    invoke
      .mockResolvedValueOnce({ values: {}, migrationNeeded: true })
      .mockResolvedValueOnce({ values: { 'ospanel.lang': 'ru' }, migrationNeeded: false })
      .mockResolvedValueOnce({
        values: { 'ospanel.lang': 'ru', 'ospanel.theme': 'light' },
        migrationNeeded: false,
      });
    expect(await flushSettings()).toBe(true);
    expect(settingsFailure()).toBeNull();
    expect(settingsStorage.getItem('ospanel.lang')).toBe('ru');
    expect(settingsStorage.getItem('ospanel.theme')).toBe('light');
    expect(localStorage.getItem('ospanel.lang')).toBeNull();
  });

  it('serializes rapid edits and preserves a newer edit while an earlier write is in flight', async () => {
    desktop();
    invoke.mockResolvedValueOnce({ values: {}, migrationNeeded: false });
    const { initializeSettings, settingsStorage, flushSettings } = await import('../src/settingsStorage');
    await initializeSettings();
    let finish: ((snapshot: unknown) => void) | undefined;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    settingsStorage.setItem('ospanel.theme', 'dark');
    await vi.waitFor(() => expect(finish).toBeDefined());
    settingsStorage.setItem('ospanel.theme', 'light');
    settingsStorage.setItem('ospanel.lang', 'uk');
    invoke.mockResolvedValueOnce({
      values: { 'ospanel.theme': 'light', 'ospanel.lang': 'uk' },
      migrationNeeded: false,
    });
    finish?.({ values: { 'ospanel.theme': 'dark' }, migrationNeeded: false });
    expect(await flushSettings()).toBe(true);
    expect(invoke).toHaveBeenLastCalledWith('save_settings', {
      updates: { 'ospanel.theme': 'light', 'ospanel.lang': 'uk' },
    });
    expect(settingsStorage.getItem('ospanel.theme')).toBe('light');
    expect(localStorage.getItem('ospanel.theme')).toBeNull();
  });

  it('reports malformed TOML and retries only after explicit action', async () => {
    desktop();
    invoke.mockRejectedValueOnce({ code: 'err.settingsInvalid', params: { path: 'settings.toml' } });
    const { initializeSettings, settingsStorage, settingsFailure, flushSettings } = await import(
      '../src/settingsStorage'
    );
    await initializeSettings();
    settingsStorage.setItem('ospanel.scale', '110');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(settingsFailure()?.params?.path).toBe('settings.toml');
    invoke.mockResolvedValue({ values: { 'ospanel.scale': '110' }, migrationNeeded: false });
    expect(await flushSettings()).toBe(true);
    expect(settingsFailure()).toBeNull();
  });

  it('keeps edits made while an explicit retry is reloading a repaired file', async () => {
    desktop();
    invoke.mockRejectedValueOnce({ code: 'err.settingsInvalid' });
    const { initializeSettings, settingsStorage, flushSettings } = await import('../src/settingsStorage');
    await initializeSettings();
    let finish: ((snapshot: unknown) => void) | undefined;
    invoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const retry = flushSettings();
    await vi.waitFor(() => expect(finish).toBeDefined());
    settingsStorage.setItem('ospanel.theme', 'light');
    invoke.mockResolvedValueOnce({
      values: { 'ospanel.lang': 'en', 'ospanel.theme': 'light' },
      migrationNeeded: false,
    });
    finish?.({ values: { 'ospanel.lang': 'en' }, migrationNeeded: false });
    expect(await retry).toBe(true);
    expect(settingsStorage.getItem('ospanel.theme')).toBe('light');
    expect(invoke).toHaveBeenLastCalledWith('save_settings', { updates: { 'ospanel.theme': 'light' } });
  });
});
