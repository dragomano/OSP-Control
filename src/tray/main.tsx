import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { applyColorTheme, colorThemeId, colorThemeIsLight } from '../colorThemes';
import {
  BASE_LANG,
  type Dict,
  embeddedDict,
  errorText,
  loadLocaleDict,
  localeTag,
  makeTranslator,
} from '../i18n';
import type { OsPanelMenuDocument } from '../menu';
import { discoverOsPanel, isDesktopApp } from '../ospanel';
import { applyAccentTheme, applyFont } from '../theme';
import {
  TRAY_REQUEST,
  TRAY_RESULT,
  TRAY_STATE,
  type TrayAppState,
  type TrayRequest,
  type TrayResult,
} from './bridge';
import { type TrayAction, TrayPanel } from './TrayPanel';
import '../styles.css';
import '../components/ui/styles.css';

const initial: TrayAppState = {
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

function DesktopTray() {
  const [state, setState] = useState(initial);
  const [session, setSession] = useState(0);
  const [menu, setMenu] = useState<OsPanelMenuDocument>();
  const [menuFailure, setMenuFailure] = useState<unknown>();
  const [locale, setLocale] = useState<{ lang: string; dict: Dict }>();
  const requests = useRef(new Map<string, (result: TrayResult) => void>());
  const { appearance, installation } = state;
  const t = makeTranslator(
    locale?.lang === appearance.lang ? locale.dict : embeddedDict(appearance.lang),
    embeddedDict(BASE_LANG),
  );

  useLayoutEffect(() => {
    applyAccentTheme(appearance.accent);
    applyColorTheme(appearance.colorTheme, appearance.light, appearance.accent);
    applyFont(appearance.font);
    document.documentElement.lang = localeTag(appearance.lang);
  }, [appearance]);

  useEffect(() => {
    const webview = getCurrentWebviewWindow();
    const unlisten: (() => void)[] = [];
    let active = true;
    let received = false;
    let interval: number | undefined;
    const open = () => {
      setSession((previous) => previous + 1);
      void requestState().catch(() => {});
    };
    const subscribe = async () => {
      const offState = await webview.listen<TrayAppState>(TRAY_STATE, ({ payload }) => {
        received = true;
        window.clearInterval(interval);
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
      void requestState().catch(() => {});
      if (!received) interval = window.setInterval(() => void requestState().catch(() => {}), 900);
    };
    void subscribe().catch(() => {});
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', open);
      for (const off of unlisten) off();
    };
  }, []);

  // The root menu is read again each time the popup opens, including after a save or restore.
  // The installation may also change while OSPanel Control stays open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the popup session triggers a fresh read
  useEffect(() => {
    let active = true;
    setMenu(undefined);
    setMenuFailure(undefined);
    if (installation)
      void command<OsPanelMenuDocument>('list_tray_programs', { customPath: installation }).then(
        (document) => {
          if (active) setMenu(document);
        },
        (error) => {
          if (active) setMenuFailure(error);
        },
      );
    return () => {
      active = false;
    };
  }, [installation, session]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: focus reloads user-edited dictionaries
  useEffect(() => {
    let active = true;
    const lang = appearance.lang;
    void loadLocaleDict(lang)
      .then(({ dict }) => {
        if (active) setLocale({ lang, dict });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [appearance.lang, session]);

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
        customPath: installation,
      });
      await command('tray_window_action', { action: 'hide' });
      return;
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

  return (
    <TrayPanel
      key={session}
      state={state}
      programs={menu?.items ?? []}
      programsError={menuFailure ? errorText(t, menuFailure, 'tray.programsFailed') : undefined}
      run={run}
      t={t}
    />
  );
}

const demoPrograms = [
  { id: 'firefox', fields: { caption: 'Firefox Browser', icon: 'firefox-browser' } },
  { id: 'cent', fields: { caption: 'Cent Browser', icon: 'chrome' } },
  { id: 'editor', fields: { caption: 'Visual Studio Code', icon: 'code' } },
  { id: 'database', fields: { caption: 'DBeaver', icon: 'database' } },
  { id: 'git', fields: { caption: 'Git GUI', icon: 'code-branch' } },
];
const demoOptions = new URLSearchParams(window.location.search);

function TrayDemo() {
  const palette = colorThemeId(demoOptions.get('palette'));
  const theme = demoOptions.get('theme');
  const [state, setState] = useState<TrayAppState>({
    ...initial,
    appearance: {
      ...initial.appearance,
      lang: demoOptions.get('lang') ?? BASE_LANG,
      colorTheme: palette,
      light: colorThemeIsLight(
        palette,
        theme === 'dark' || theme === 'light' ? theme : 'system',
        initial.appearance.light,
      ),
      font: 'segoe',
    },
  });
  const { appearance } = state;
  useLayoutEffect(() => {
    applyAccentTheme(appearance.accent);
    applyColorTheme(appearance.colorTheme, appearance.light, appearance.accent);
    applyFont(appearance.font);
    document.documentElement.lang = localeTag(appearance.lang);
  }, [appearance]);
  useEffect(() => {
    void discoverOsPanel().then((snapshot) => {
      setState((current) => ({
        ...current,
        panel: demoOptions.get('panel') === 'offline' ? 'offline' : 'online',
        services: snapshot.services,
        projects: snapshot.projects ?? [],
        installation: snapshot.path,
      }));
    });
  }, []);
  return (
    <div className="tray-demo">
      <TrayPanel
        state={state}
        programs={demoPrograms}
        t={makeTranslator(embeddedDict(appearance.lang), embeddedDict(BASE_LANG))}
        run={async (action) => {
          if (action.type === 'module')
            setState((current) => ({
              ...current,
              services: current.services.map((service) =>
                service.name === action.name
                  ? { ...service, status: action.action === 'stop' ? 'stopped' : 'running' }
                  : service,
              ),
            }));
          if (action.type === 'panel') setState((current) => ({ ...current, panel: 'online' }));
          return undefined;
        }}
      />
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Root element #root not found');
if (isDesktopApp()) document.addEventListener('contextmenu', (event) => event.preventDefault());
createRoot(root).render(isDesktopApp() ? <DesktopTray /> : <TrayDemo />);
