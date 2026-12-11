import { useEffect, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { applyColorTheme, colorThemeId, colorThemeIsLight } from '../colorThemes';
import { applyDocumentLocale, BASE_LANG, embeddedDict, embeddedLocale, makeTranslator } from '../i18n';
import { discoverOsPanel, isDesktopApp } from '../ospanel';
import { applyAccentTheme, applyFont } from '../theme';
import type { TrayAppState } from './bridge';
import { DesktopTray, initialTrayState } from './DesktopTray';
import { TrayPanel } from './TrayPanel';
import '../styles.css';
import '../components/ui/styles.css';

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
    ...initialTrayState,
    appearance: {
      ...initialTrayState.appearance,
      lang: demoOptions.get('lang') ?? BASE_LANG,
      colorTheme: palette,
      light: colorThemeIsLight(
        palette,
        theme === 'dark' || theme === 'light' ? theme : 'system',
        initialTrayState.appearance.light,
      ),
      font: 'segoe',
    },
  });
  const { appearance } = state;
  const { dict, dir } = embeddedLocale(appearance.lang);
  useLayoutEffect(() => {
    applyAccentTheme(appearance.accent);
    applyColorTheme(appearance.colorTheme, appearance.light, appearance.accent);
    applyFont(appearance.font);
    applyDocumentLocale(appearance.lang, dir);
  }, [appearance, dir]);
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
        t={makeTranslator(dict, embeddedDict(BASE_LANG))}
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
