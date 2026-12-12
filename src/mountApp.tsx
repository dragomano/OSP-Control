import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App, { type AppProps, type SavedMainView } from './App';
import { initialColorTheme } from './colorThemes';
import {
  BASE_LANG,
  EMBEDDED_LANGS,
  embeddedLocale,
  loadLocaleDict,
  loadLocaleSelection,
  preferredLang,
} from './i18n';
import { isDesktopApp } from './ospanel';
import { initializeSettings, settingsStorage } from './settingsStorage';
import './styles.css';
import './components/widgets/formControls.css';
import './projectTags.css';
import './components/ui/styles.css';

async function loadInitialLocale(): Promise<NonNullable<AppProps['initialLocale']>> {
  const saved = settingsStorage.getItem('ospanel.lang');
  const { lang, locales } = await loadLocaleSelection(saved);
  const loaded = await loadLocaleDict(lang).catch(() => ({ ...embeddedLocale(lang), fileUsed: false }));
  if (lang !== (saved ?? preferredLang(EMBEDDED_LANGS) ?? BASE_LANG)) {
    settingsStorage.setItem('ospanel.lang', lang);
  }
  return { lang, locales, loaded };
}

export async function mountApp(props?: Omit<AppProps, 'initialLocale'>): Promise<void> {
  // Keep the browser context menu available when inspecting the application outside the desktop shell.
  if (isDesktopApp()) document.addEventListener('contextmenu', (event) => event.preventDefault());
  const root = document.getElementById('root');
  if (!root) throw new Error('Root element #root not found');
  await initializeSettings({ 'ospanel.colorTheme': initialColorTheme() });
  const [restoredView, initialLocale] = isDesktopApp()
    ? await Promise.all([
        import('@tauri-apps/api/core')
          .then(({ invoke }) => invoke<SavedMainView | null>('take_main_view'))
          .catch(() => null),
        loadInitialLocale(),
      ])
    : [null, undefined];
  createRoot(root).render(
    <StrictMode>
      <App {...props} initialLocale={initialLocale} restoredView={restoredView ?? props?.restoredView} />
    </StrictMode>,
  );
}
