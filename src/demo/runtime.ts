import { useEffect, useRef } from 'react';
import type { AppView } from '../App';
import { colorThemeId } from '../colorThemes';
import type { AddonsView } from '../components/pages/Addons';
import { navItems, type Page } from '../components/shared';
import { PROJECT_TAGS_KEY, projectTagKey } from '../projectTags';
import { demoLanguages, demoTitle, initialDemoLanguage } from './localization';
import projectTagColors from './projectTagColors.defaults.json';

const demoProjectTags: Record<string, (keyof typeof projectTagColors)[]> = {
  'astro.test': ['Landing page', 'Development'],
  'bitrix.test': ['Store', 'Client'],
  'cakephp.test': ['Development'],
  'codeigniter.test': ['Development'],
  'empty.test': ['Sandbox'],
  'flarum.test': ['Forum', 'Development'],
  'joomla.test': ['Client', 'Development'],
  'go.test': ['Backend', 'Prototype'],
  'hyde.test': ['Docs'],
  'laravel.test': ['Client', 'Development'],
  'node.test': ['Backend', 'API'],
  'php.test': ['Prototype'],
  'python.test': ['Backend', 'Development'],
  'rust.test': ['Development', 'Sandbox'],
  'smf.test': ['Forum', 'Maintenance'],
  'static.test': ['Landing page'],
  'symfony.test': ['API', 'Development'],
  'vitepress.test': ['Docs'],
  'vite.test': ['Development'],
  'wordpress.test': ['Blog', 'Client'],
  'yii3.test': ['Development', 'Prototype'],
};

export const demoPages: Page[] = [...navItems.map(({ id }) => id), 'backups', 'settings'];
const params = new URLSearchParams(window.location.search);
const themeParam = params.get('theme');
const values = new Map<string, string>([
  ['ospanel.lang', initialDemoLanguage],
  ['ospanel.colorTheme', colorThemeId(params.get('palette') ?? 'default')],
  ['ospanel.theme', themeParam === 'dark' || themeParam === 'light' ? themeParam : 'system'],
  ['ospanel.accent', 'blue'],
  ['ospanel.font', 'segoe'],
  ['ospanel.scale', '100'],
  ['ospanel.checkServiceUpdates', '1'],
  [
    PROJECT_TAGS_KEY,
    JSON.stringify({
      version: 1,
      projects: demoProjectTags,
      colors: Object.fromEntries(
        Object.entries(projectTagColors).map(([tag, color]) => [projectTagKey(tag), color]),
      ),
    }),
  ],
]);

// Every preview window owns its settings and discards them on reload.
export const demoStorage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => {
    values.set(key, value);
  },
  removeItem: (key: string) => {
    values.delete(key);
  },
};

export function initialDemoPage(): Page {
  const candidate = params.get('page');
  return demoPages.find((page) => page === candidate) ?? 'overview';
}

export function initialDemoAddonsView(): AddonsView {
  const addon = params.get('addon');
  return addon === 'go' || addon === 'node' || addon === 'python' || addon === 'rust' ? addon : 'addons';
}

export function DemoViewSync({ state }: { state: AppView }) {
  const current = useRef(state);
  current.current = state;
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (
        event.origin !== window.location.origin ||
        event.source !== window.parent ||
        event.data?.type !== 'osp-demo-control'
      )
        return;
      const message = event.data;
      if (demoPages.includes(message.page)) current.current.navigate(message.page);
      if (message.theme === 'light' || message.theme === 'dark') current.current.changeTheme(message.theme);
      if (demoLanguages.includes(message.lang)) current.current.changeLang(message.lang);
      if (typeof message.palette === 'string' && colorThemeId(message.palette) === message.palette)
        current.current.changePalette(message.palette);
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, []);
  useEffect(() => {
    document.title = demoTitle(state.lang);
  }, [state.lang]);
  useEffect(() => {
    const theme =
      state.theme === 'system'
        ? window.matchMedia('(prefers-color-scheme: light)').matches
          ? 'light'
          : 'dark'
        : state.theme;
    if (window.parent === window)
      window.history.replaceState(
        null,
        '',
        `?${new URLSearchParams({ page: state.page, theme: state.theme, lang: state.lang, palette: state.palette, ...(state.page === 'addons' && state.addonsView !== 'addons' ? { addon: state.addonsView } : {}) })}`,
      );
    if (window.parent !== window)
      window.parent.postMessage(
        { type: 'osp-demo-state', page: state.page, theme, palette: state.palette, lang: state.lang },
        window.location.origin,
      );
  }, [state.page, state.addonsView, state.theme, state.palette, state.lang]);
  return null;
}
