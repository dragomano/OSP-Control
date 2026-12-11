import { APP_NAME } from '../brand';
import ar from './locales/ar.json';
import be from './locales/be.json';
import en from './locales/en.json';
import es from './locales/es.json';
import ru from './locales/ru.json';
import uk from './locales/uk.json';

export const demoDicts: Record<string, typeof en> = { ru, en, uk, be, es, ar };
export const demoLanguages = Object.keys(demoDicts);
export const demoLang = (id: string | null) => (id && demoLanguages.includes(id) ? id : 'ru');
export const demoTitle = (lang: string) => `${APP_NAME} · ${demoDicts[demoLang(lang)]['demo.title']}`;
export const initialDemoLanguage = demoLang(new URLSearchParams(window.location.search).get('lang'));
export const demoText = (key: keyof typeof en) => demoDicts[initialDemoLanguage][key];
