import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SavedMainView } from '../App';
import { applyColorTheme, colorThemeId, colorThemeIsLight } from '../colorThemes';
import {
  applyDocumentLocale,
  BASE_LANG,
  embeddedDict,
  embeddedLocale,
  errorText,
  loadLocaleDict,
  loadLocaleSelection,
  makeTranslator,
} from '../i18n';
import type { OsPanelMenuDocument } from '../menu';
import {
  discoverOsPanel,
  openInBrowser,
  openProjectConsole,
  openProjectFolder,
  refreshService,
  restartOsPanel,
  startOsPanel,
  waitForPanelReady,
} from '../ospanel';
import { mergePanelProjects, projectEdits } from '../projectSnapshot';
import { initializeSettings, settingsStorage } from '../settingsStorage';
import { applyAccentTheme, applyFont } from '../theme';
import { trackWindowOperation, useWindowIdle } from '../windowIdle';
import {
  TRAY_REQUEST,
  TRAY_RESULT,
  TRAY_STATE,
  type TrayAppState,
  type TrayRequest,
  type TrayResult,
} from './bridge';
import { type TrayAction, TrayPanel } from './TrayPanel';

export const initialTrayState: TrayAppState = {
  panel: 'loading',
  busy: false,
  pendingServices: [],
  services: [],
  projects: [],
  installation: null,
  appearance: {
    lang: BASE_LANG,
    light: matchMedia('(prefers-color-scheme: light)').matches,
    accent: 'blue',
    colorTheme: 'default',
    font: 'dm-sans',
  },
};

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(name, args);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error)
      throw Object.assign(new Error(String(error.code)), {
        params: 'params' in error ? error.params : undefined,
      });
    throw error;
  }
}

const requestState = () => emitTo('main', TRAY_REQUEST, { type: 'refresh' } satisfies TrayRequest);
type TrayContext = { mainAvailable: boolean; savedView: SavedMainView | null };
type StandaloneSource = { context: TrayContext; customPath: string | null };
type ProgramMenu = { path: string | null; document?: OsPanelMenuDocument; error?: unknown };

async function readStandaloneAppearance(): Promise<TrayAppState['appearance']> {
  const { lang } = await loadLocaleSelection(settingsStorage.getItem('ospanel.lang'));
  const colorTheme = colorThemeId(settingsStorage.getItem('ospanel.colorTheme'));
  const theme = settingsStorage.getItem('ospanel.theme');
  return {
    lang,
    colorTheme,
    light: colorThemeIsLight(
      colorTheme,
      theme === 'light' || theme === 'dark' ? theme : 'system',
      initialTrayState.appearance.light,
    ),
    accent: settingsStorage.getItem('ospanel.accent') ?? 'blue',
    font: settingsStorage.getItem('ospanel.font') ?? 'dm-sans',
  };
}

async function readStandaloneState(
  context: TrayContext,
): Promise<Pick<TrayAppState, 'panel' | 'services' | 'projects' | 'installation'>> {
  const snapshot = await discoverOsPanel();
  return {
    panel: !snapshot.detected ? 'notFound' : snapshot.panelRunning ? 'online' : 'offline',
    services: snapshot.services,
    projects: snapshot.projects
      ? mergePanelProjects(snapshot.projects, projectEdits(context.savedView?.projectEdits))
      : [],
    installation: snapshot.path,
  };
}

export function DesktopTray() {
  const [state, setState] = useState<TrayAppState>();
  const [standaloneSource, setStandaloneSource] = useState<StandaloneSource>();
  const [session, setSession] = useState(0);
  const [programMenu, setProgramMenu] = useState<ProgramMenu>();
  const [locale, setLocale] = useState<ReturnType<typeof embeddedLocale> & { lang: string }>();
  const [running, setRunning] = useState(false);
  const actionInFlight = useRef(false);
  const context = useRef<TrayContext | null>(null);
  const requests = useRef(new Map<string, (result: TrayResult) => void>());
  const { appearance } = state ?? initialTrayState;
  const programPath = standaloneSource ? standaloneSource.customPath : (state?.installation ?? undefined);
  const currentMenu = programMenu?.path === programPath ? programMenu : undefined;
  const lang = state?.appearance.lang;
  const localized = locale?.lang === lang ? locale : undefined;
  const dir = localized?.dir;
  useWindowIdle(true, () => (actionInFlight.current ? undefined : null));

  useLayoutEffect(() => {
    applyAccentTheme(appearance.accent);
    applyColorTheme(appearance.colorTheme, appearance.light, appearance.accent);
    applyFont(appearance.font);
  }, [appearance]);
  useLayoutEffect(() => {
    if (lang && dir) applyDocumentLocale(lang, dir);
  }, [lang, dir]);

  useEffect(() => {
    const webview = getCurrentWebviewWindow();
    const unlisten: (() => void)[] = [];
    let active = true;
    let received = false;
    let interval: number | undefined;
    let refreshId = 0;
    const refresh = async (canRequestMain = true) => {
      const id = ++refreshId;
      const source = await command<TrayContext | null>('tray_context').catch(() => null);
      if (!active || id !== refreshId) return;
      context.current = source;
      if (source?.mainAvailable && canRequestMain) {
        await requestState();
        if (active && id === refreshId && !received && interval === undefined) {
          interval = window.setInterval(() => void requestState().catch(() => {}), 900);
        }
      } else {
        window.clearInterval(interval);
        interval = undefined;
        await trackWindowOperation(async () => {
          await initializeSettings();
          if (!active || id !== refreshId) return;
          const appearance = await readStandaloneAppearance();
          if (!active || id !== refreshId) return;
          setState((current) => ({ ...(current ?? initialTrayState), appearance }));
          setStandaloneSource(
            source && !source.mainAvailable
              ? { context: source, customPath: settingsStorage.getItem('ospanel.path') }
              : undefined,
          );
        });
      }
    };
    const open = () => {
      setSession((previous) => previous + 1);
      void refresh().catch(() => {});
    };
    const subscribe = async () => {
      const offState = await webview.listen<TrayAppState>(TRAY_STATE, ({ payload }) => {
        if (!context.current?.mainAvailable) return;
        received = true;
        window.clearInterval(interval);
        interval = undefined;
        setStandaloneSource(undefined);
        setState(payload);
      });
      if (!active) return offState();
      unlisten.push(offState);
      const offResult = await webview.listen<TrayResult>(TRAY_RESULT, ({ payload }) => {
        requests.current.get(payload.id)?.(payload);
      });
      if (!active) return offResult();
      unlisten.push(offResult);
      window.addEventListener('focus', open);
      await refresh();
    };
    void subscribe().catch(() => {
      if (active && !received) void refresh(false).catch(() => {});
    });
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', open);
      for (const off of unlisten) off();
    };
  }, []);

  // The root menu is read again each time the popup opens, including after a save or restore.
  // Keep the current list visible while refreshing the same installation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the popup session triggers a fresh read
  useEffect(() => {
    if (programPath === undefined) return;
    let active = true;
    void command<OsPanelMenuDocument>('list_tray_programs', { customPath: programPath ?? undefined }).then(
      (document) => {
        if (active) setProgramMenu({ path: programPath, document });
      },
      (error) => {
        if (!active) return;
        const missing = error instanceof Error && error.message === 'err.ospanelNotFound';
        setProgramMenu({ path: programPath, error: missing ? undefined : error });
      },
    );
    return () => {
      active = false;
    };
  }, [programPath, session]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focus reloads user-edited dictionaries
  useEffect(() => {
    if (!lang) return;
    let active = true;
    void loadLocaleDict(lang)
      .then(({ dict, dir }) => {
        if (active) setLocale({ lang, dict, dir });
      })
      .catch(() => {
        if (active) {
          setLocale((current) => (current?.lang === lang ? current : { lang, ...embeddedLocale(lang) }));
        }
      });
    return () => {
      active = false;
    };
  }, [lang, session]);

  const menuReady = localized !== undefined && (programPath === undefined || currentMenu !== undefined);
  useEffect(() => {
    // Read the local menu and dictionary before starting the slower panel discovery.
    const source = standaloneSource?.context;
    if (!menuReady || !source || context.current !== source) return;
    let active = true;
    void trackWindowOperation(() => readStandaloneState(source))
      .then((snapshot) => {
        if (active && context.current === source)
          setState((current) => current && { ...current, ...snapshot });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [menuReady, standaloneSource]);

  if (!state || !localized || !menuReady) return null;
  const t = makeTranslator(localized.dict, embeddedDict(BASE_LANG));
  const menu = currentMenu?.document;
  const menuFailure = currentMenu?.error;

  const runStandalone = async (action: Exclude<TrayAction, { type: 'window' | 'program' }>) => {
    if (action.type === 'panel') {
      if (action.action === 'restart') await restartOsPanel();
      else await startOsPanel(state.installation ?? undefined);
      if (!(await waitForPanelReady())) throw new Error('err.panelNotReady');
    } else if (action.type === 'module') {
      await refreshService(action.name, action.action);
    } else {
      const project = state.projects.find(({ domain }) => domain === action.domain);
      if (!project) return t('projects.empty');
      if (action.action === 'settings') {
        await command('tray_window_action', { action: 'project_settings', domain: project.domain });
        return;
      }
      if (action.action === 'browser')
        await openInBrowser(`${project.ssl ? 'https' : 'http'}://${project.domain}`);
      if (action.action === 'folder') await openProjectFolder(project.path);
      if (action.action === 'console') await openProjectConsole(project.domain);
      await command('tray_window_action', { action: 'hide' });
      return;
    }
    const source = context.current;
    if (source && !source.mainAvailable) {
      const snapshot = await readStandaloneState(source);
      if (context.current === source) setState((current) => current && { ...current, ...snapshot });
    }
  };

  const run = async (action: TrayAction): Promise<string | undefined> => {
    if (action.type === 'window') {
      await command('tray_window_action', { action: action.action });
      return;
    }
    if (action.type === 'program') {
      if (!menu) throw new Error('err.operationNotAllowed');
      await command('open_tray_program', {
        id: action.id,
        revision: menu.revision,
        customPath: programPath ?? undefined,
      });
      await command('tray_window_action', { action: 'hide' });
      return;
    }
    if (!context.current?.mainAvailable && (await command<boolean>('begin_standalone_tray_action'))) {
      try {
        return await runStandalone(action);
      } finally {
        await command('end_standalone_tray_action');
      }
    }
    const id = crypto.randomUUID();
    const result = await new Promise<TrayResult>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        requests.current.delete(id);
        reject(new Error('tray.actionFailed'));
      }, 60_000);
      requests.current.set(id, (response) => {
        window.clearTimeout(timeout);
        requests.current.delete(id);
        resolve(response);
      });
      void emitTo('main', TRAY_REQUEST, { type: 'action', id, action } satisfies TrayRequest).catch(
        (error) => {
          window.clearTimeout(timeout);
          requests.current.delete(id);
          reject(error);
        },
      );
    });
    if (result.error) return result.error;
    if (action.type === 'project')
      await command('tray_window_action', { action: action.action === 'settings' ? 'show' : 'hide' });
  };

  const perform = async (action: TrayAction) => {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    setRunning(true);
    try {
      return await run(action);
    } finally {
      actionInFlight.current = false;
      setRunning(false);
    }
  };

  return (
    <TrayPanel
      key={session}
      state={running ? { ...state, busy: true } : state}
      programs={menu?.items ?? []}
      programsError={menuFailure ? errorText(t, menuFailure, 'tray.programsFailed') : undefined}
      run={perform}
      t={t}
    />
  );
}
