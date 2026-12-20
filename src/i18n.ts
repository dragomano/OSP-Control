import { createContext, useContext } from 'react';
import enJson from '../src-tauri/resources/locales/en.json';
import { isDesktopApp } from './ospanel';
import { displayProjectDomain } from './projectDomain';

export type Dict = Record<string, string>;
// A dictionary file contains _meta, plain strings and objects of CLDR forms.
export type RawDict = Record<string, string | Record<string, string>>;
export type LocaleInfo = { code: string; name: string };
export type LocaleDirection = 'ltr' | 'rtl';
type Locale = { dict: Dict; dir: LocaleDirection };
export type Translator = (key: string, vars?: Record<string, string | number>) => string;

// User-maintained locale files may still use the keys from before the shared translations.
const previousLocaleKeys: Record<string, readonly string[]> = {
  'addons.action.install': ['services.phpInstall'],
  'addons.primarySwitchRequired': ['addons.go.primaryProtected'],
  'addons.system.unmanaged': ['addons.rust.systemUnmanaged'],
  'common.all': ['projects.filterAll', 'services.filterAll', 'menu.icons.all'],
  'common.checkAgain': ['diag.rerun', 'services.checkAgain'],
  'common.checking': ['appUpdates.checking', 'updates.checking', 'diag.running'],
  'common.configure': ['settings.sourcesConfigure', 'workspace.configure'],
  'common.database': ['projectDb.title', 'dockerExport.database', 'starter.tab.database'],
  'common.modified': ['profiles.changed', 'dockerExport.fileEdited'],
  'common.name': ['menu.name', 'starter.name'],
  'common.node': ['addons.nodeTitle', 'projectApplication.node'],
  'common.notInstalled': ['phpComponents.missing', 'nodeManager.source.missing'],
  'common.openFileFailed': ['projects.toastFileOpenFailed', 'configs.toastFileFailed'],
  'common.openFolderFailed': [
    'projects.toastFolderFailed',
    'configs.toastFolderFailed',
    'settings.backupsOpenFolderFailed',
  ],
  'common.openTerminal': ['workspace.openTerminal'],
  'common.osPanel': ['nav.machine', 'hosts.panelSource'],
  'common.refresh': ['mail.refresh', 'profiles.reload'],
  'common.retry': ['settings.storageRetry', 'settings.backupsRetry'],
  'diag.path.missing': ['diag.projectRoot.missing', 'diag.webRoot.missing', 'diag.tlsFile.missing'],
  'diag.path.ok': ['diag.projectRoot.ok', 'diag.webRoot.ok', 'diag.tlsFile.ok'],
  'diag.path.outside': ['diag.projectRoot.outside', 'diag.webRoot.outside', 'diag.tlsFile.outside'],
  'diag.path.unreadable': [
    'diag.projectRoot.unreadable',
    'diag.webRoot.unreadable',
    'diag.tlsFile.unreadable',
  ],
  'diag.path.unresolved': [
    'diag.projectRoot.unresolved',
    'diag.webRoot.unresolved',
    'diag.tlsFile.unresolved',
  ],
  'err.projectTagsSaveFailed': ['projects.tagsSaveFailed'],
  'err.updateBusy': ['err.phpBusy'],
  'err.updateChanged': ['err.phpChanged'],
  'err.updateFailed': ['err.phpFailed'],
  'err.updateMetadata': ['err.phpMetadata'],
  'err.updateRecovery': ['err.phpRecovery'],
  'err.updateState': ['err.phpState'],
  'projectApplication.start': ['menu.caption.launch'],
  'projects.create': ['tray.createProject'],
  'projects.domainLabel': ['mail.projectDomain', 'settings.backupsKindProject'],
  'settings.backupsCreate': ['configs.backup'],
  'starter.phase.installing': ['phpComponents.installing'],
  'tasks.list': ['diag.title.tasks'],
  'updates.phase.preparing': ['appUpdates.phase.prepare'],
};

// Plural forms live in a dictionary file as a nested object under the family key:
//
//   "settings.sourcesCount": { "one": "{count} address", "other": "{count} addresses" }
//
// The app works with a flat map, so a family is flattened into "<key>.<form>"
// entries — the names the old flat files used. A file written in the old flat
// style is therefore still read correctly: its "<key>.<form>" keys are plain
// strings and stay as they are. The flat map is what makes the lookup, the
// fallback and the file check work the same for both formats.
export function flattenDict(raw: unknown): Dict {
  const dict: Dict = {};

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return dict;

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === '_meta' || key === 'lang.code' || key === 'lang.name') continue;
    if (typeof value === 'string') {
      dict[key] = value;
      continue;
    }

    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;

    for (const [form, text] of Object.entries(value as Record<string, unknown>)) {
      if (typeof text === 'string') dict[`${key}.${form}`] = text;
    }
  }

  for (const [key, previous] of Object.entries(previousLocaleKeys)) {
    for (const oldKey of previous) {
      if (dict[oldKey] === undefined) continue;
      dict[key] ??= dict[oldKey];
      delete dict[oldKey];
    }
  }

  return dict;
}

function readLocale(raw: Record<string, unknown>): Locale & { name?: string } {
  const metadata = raw._meta;
  const meta = metadata && typeof metadata === 'object' ? (metadata as Record<string, unknown>) : null;
  const name = [meta?.name, raw['lang.name']].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  return {
    dict: flattenDict(raw),
    dir: meta?.dir === 'rtl' ? 'rtl' : 'ltr',
    name: name?.trim(),
  };
}

// English is the desktop fallback. Browser demos have their own dictionaries.
const demoLocales =
  import.meta.env.DEV || import.meta.env.VITE_UI_WORKSHOP === '1'
    ? import.meta.glob<RawDict>(
        ['../src-tauri/resources/locales/*.json', '!../src-tauri/resources/locales/en.json'],
        { eager: true, import: 'default' },
      )
    : {};
export const BASE_LANG = 'en';
const initialBaseLocale = readLocale(enJson);
const EMBEDDED = new Map([
  [BASE_LANG, initialBaseLocale],
  ...Object.entries(demoLocales).map(
    ([path, raw]) => [path.slice(path.lastIndexOf('/') + 1, -'.json'.length), readLocale(raw)] as const,
  ),
]);
export const embeddedLocale = (lang: string): Locale =>
  EMBEDDED.get(lang) ?? EMBEDDED.get(BASE_LANG) ?? initialBaseLocale;
export const embeddedDict = (lang: string): Dict => embeddedLocale(lang).dict;
// Dictionaries known before files are loaded from the locales folder — the basis of the startup language choice.
export const EMBEDDED_LANGS = [...EMBEDDED.keys()];
export const LOCALES_UPDATED_EVENT = 'osp-locales-updated';

if (import.meta.hot) {
  // Keep mounted translators and demo state alive when source dictionaries change.
  import.meta.hot.accept(
    [
      '../src-tauri/resources/locales/en.json',
      '../src-tauri/resources/locales/ar.json',
      '../src-tauri/resources/locales/ru.json',
      '../src-tauri/resources/locales/be.json',
      '../src-tauri/resources/locales/es.json',
      '../src-tauri/resources/locales/uk.json',
    ],
    (modules) => {
      const languages = ['en', 'ar', 'ru', 'be', 'es', 'uk'];
      modules.forEach((module, index) => {
        if (!module) return;
        const lang = languages[index];
        EMBEDDED.set(lang, readLocale(module.default));
      });
      window.dispatchEvent(new Event(LOCALES_UPDATED_EVENT));
    },
  );
}

// A missing file is normal, including en.json when using the built-in fallback.
export async function loadLocaleDict(
  lang: string,
): Promise<Locale & { fileUsed: boolean; broken?: boolean }> {
  if (!isDesktopApp()) {
    const { dict, dir } = embeddedLocale(lang);
    return { dict, dir, fileUsed: false };
  }

  const { invoke } = await import('@tauri-apps/api/core');
  const raw = await invoke<string | null>('read_locale', { lang });
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const { dict, dir } = readLocale(parsed as Record<string, unknown>);
        return { dict, dir, fileUsed: true };
      }
    } catch {
      // Fall back to the embedded base locale for malformed JSON.
    }
  }
  return {
    dict: embeddedDict(BASE_LANG),
    dir: 'ltr',
    fileUsed: false,
    ...(raw !== null && { broken: true }),
  };
}

// Language name for the UI: from the embedded dictionary, otherwise the code itself
// in upper case (a user file in the locales folder with its own code, if no name is defined).
export function langDisplayName(code: string): string {
  return EMBEDDED.get(code)?.name ?? code.toUpperCase();
}

// Desktop lists English and the valid files currently in locales/.
export async function loadLocaleList(): Promise<LocaleInfo[]> {
  if (!isDesktopApp()) {
    return [...EMBEDDED.keys()].map((code) => ({ code, name: langDisplayName(code) }));
  }

  const { invoke } = await import('@tauri-apps/api/core');

  return invoke<LocaleInfo[]>('list_locales');
}

export async function loadLocaleSelection(saved: string | null) {
  const locales = await loadLocaleList().catch(() => undefined);
  const available = locales?.map(({ code }) => code);
  const lang =
    saved && (!available || available.includes(saved))
      ? saved
      : (preferredLang(available ?? EMBEDDED_LANGS) ?? BASE_LANG);
  return { lang, locales };
}

export function makeTranslator(dict: Dict, fallback: Dict): Translator {
  return (key, vars) => {
    let text = dict[key] ?? fallback[key] ?? key;

    if (vars) {
      for (const [name, value] of Object.entries(vars)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }

    return text;
  };
}

// Plural forms live in dictionaries as a nested object under the family key; in the
// flat map they are <key>.one/.few/.many/.other (CLDR suffixes).
// The category is chosen by Intl.PluralRules, not by a manual denominator check: uk/pl/cs/lt
// have their own category sets, Arabic has six (zero/one/two/few/many/other), and any such
// locale is picked up from the locales folder without code changes. The objects are cached —
// plural() is called on every list render, and creating PluralRules is far costlier than a lookup.
const pluralRulesCache = new Map<string, Intl.PluralRules>();

function pluralRules(lang: string): Intl.PluralRules {
  const tag = localeTag(lang);
  const cached = pluralRulesCache.get(tag);

  if (cached) return cached;

  // A well-formed tag without plural data resolves to the engine's default locale, which
  // would take the categories of the system language. Keep the base language for such tags
  // instead — the base dictionary defines the categories the app can rely on.
  const supported = Intl.PluralRules.supportedLocalesOf([tag]).length > 0;
  const rules = new Intl.PluralRules(supported ? tag : BASE_LANG);

  pluralRulesCache.set(tag, rules);

  return rules;
}

export function pluralSuffix(lang: string, count: number): string {
  return pluralRules(lang).select(count);
}

// Form lookup order: the exact plural category → the language's other categories → neutral
// many/other. The singular one is not put in the tail: "5 Datei" from the form for 1 is worse
// than a neutral form or the base key. Neutral suffixes come last, for dictionaries where
// some of the language's categories are untranslated.
function pluralCandidates(lang: string, count: number): string[] {
  const categories = pluralRules(lang).resolvedOptions().pluralCategories;

  return [...new Set([pluralSuffix(lang, count), ...categories.filter((c) => c !== 'one'), 'many', 'other'])];
}

export type Plural = (key: string, count: number, vars?: Record<string, string | number>) => string;

// Search the own dictionary using pluralCandidates, then its unsuffixed key, before
// consulting the translator's fallback dictionary. Incomplete families may use another
// non-singular category of the same language before neutral many/other forms.
// An own unsuffixed value also keeps dictionaries without plural families usable.
export function makePlural(t: Translator, lang: string, own?: Dict): Plural {
  return (key, count, vars) => {
    const allVars = { ...vars, count };

    if (own) {
      for (const suffix of pluralCandidates(lang, count)) {
        const candidate = `${key}.${suffix}`;

        if (own[candidate] !== undefined) return t(candidate, allVars);
      }

      if (own[key] !== undefined) return t(key, allVars);
    }

    for (const suffix of pluralCandidates(lang, count)) {
      const candidate = `${key}.${suffix}`;
      const text = t(candidate, allVars);

      if (text !== candidate) return text;
    }

    return t(key, allVars);
  };
}

// The plural forms a language actually needs: its own CLDR categories, restricted to
// the six known suffixes. German lives on one/other, Russian requires one/few/many,
// Arabic adds zero/two — demanding the fixed Russian-style set from every dictionary
// would force translators to invent forms their language never uses. Exported so the
// parity tests validate dictionaries by the same rule the app applies at runtime.
export function requiredPluralSuffixes(lang: string): string[] {
  const known = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);

  return pluralRules(lang)
    .resolvedOptions()
    .pluralCategories.filter((category) => known.has(category));
}

// <family>.<suffix> for the six CLDR suffixes; the family itself may contain dots.
const PLURAL_FORM_RE = /^(.+)\.(zero|one|two|few|many|other)$/;

// Report gaps in user-supplied plural families before fallback hides a missing form.
// Required categories come from the dictionary's language (requiredPluralSuffixes). A family means
// two or more suffixes sharing a base: a lone "services.group.other" is a regular section key,
// not a word form, and demanding .one from it would be a false alarm.
export function missingPluralForms(dict: Dict, lang: string): string[] {
  const families = new Map<string, Set<string>>();

  for (const entry of Object.keys(dict)) {
    const match = PLURAL_FORM_RE.exec(entry);

    if (!match) continue;

    const [, base, suffix] = match;
    const present = families.get(base);

    if (present) present.add(suffix);
    else families.set(base, new Set([suffix]));
  }

  const required = requiredPluralSuffixes(lang);
  const missing: string[] = [];

  for (const [base, present] of families) {
    if (present.size < 2) continue;

    const absent = required.filter((suffix) => !present.has(suffix));

    if (absent.length > 0) missing.push(`${base} (${absent.join('/')})`);
  }

  return missing.sort();
}

export type LocaleIssues = {
  // Keys present in the base dictionary but absent from the own one: they silently
  // render English through the fallback, so the user cannot see the gap.
  missingKeys: string[];
  // Keys the base dictionary does not know: typos or leftovers that never translate.
  unknownKeys: string[];
  // Keys whose {var} names differ from the base one: substitution silently renders
  // a literal "{var}" or puts a value into the wrong spot.
  placeholderMismatches: string[];
  // Plural families with holes (see missingPluralForms).
  incompletePlurals: string[];
};

// Sorted placeholder names retain duplicates: compare both names and occurrence counts, not order.
const placeholderNames = (value: string): string[] =>
  [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();

// Structural check of a user locale file against the base dictionary. Every category
// degrades the UI silently — missing keys fall back to English, a renamed {var} stays
// literal, a holey plural family shows a form for the wrong number — so the caller
// turns the result into a user-facing warning instead of parsing the dictionary ad hoc.
// Plural forms are judged by the CLDR categories of lang, the language of the file: the
// base key set is the union of the shipped languages' needs, so a .few key is optional
// in a German file, and an item.zero form is legitimate in an Arabic one.
export function localeIssues(own: Dict, base: Dict, lang: string): LocaleIssues {
  const baseKeys = new Set(Object.keys(base));
  const ownKeys = new Set(Object.keys(own));
  const required = requiredPluralSuffixes(lang);
  const missingKeys: string[] = [];
  const placeholderMismatches: string[] = [];

  for (const key of Object.keys(base)) {
    const form = PLURAL_FORM_RE.exec(key);

    if (form && !required.includes(form[2])) continue;
    if (!ownKeys.has(key)) {
      missingKeys.push(key);
      continue;
    }

    const expected = placeholderNames(base[key]);
    const actual = placeholderNames(own[key]);

    if (expected.length !== actual.length || expected.some((name, index) => name !== actual[index])) {
      placeholderMismatches.push(key);
    }
  }

  const unknownKeys = Object.keys(own)
    .filter((key) => {
      if (baseKeys.has(key)) return false;

      const form = PLURAL_FORM_RE.exec(key);

      // A category of the language itself on a family the base dictionary knows is a
      // legitimate form, not a typo; on an unknown family it stays a suspicious key.
      if (form && required.includes(form[2])) {
        const familyPrefix = `${form[1]}.`;

        return !Object.keys(base).some((baseKey) => baseKey.startsWith(familyPrefix));
      }

      return true;
    })
    .sort();

  return {
    // Sorted: the output must not depend on the JSON key order of either file.
    missingKeys: missingKeys.sort(),
    unknownKeys,
    placeholderMismatches: placeholderMismatches.sort(),
    incompletePlurals: missingPluralForms(own, lang),
  };
}

// Adapter and Rust command errors are err.* codes in message (+ optional params).
// Unknown implementation messages must use the caller's localized fallback instead of leaking raw text.
export function errorText(t: Translator, error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return t(fallback);

  let params = (error as Error & { params?: Record<string, string> }).params;
  if (params?.domain) params = { ...params, domain: displayProjectDomain(params.domain) };
  if (params?.rollbackCause?.startsWith('err.')) {
    const rollbackParams = Object.fromEntries(
      Object.entries(params)
        .filter(([key]) => key.startsWith('rollback.'))
        .map(([key, value]) => [key.slice('rollback.'.length), value]),
    );
    const rollbackError = Object.assign(new Error(params.rollbackCause), { params: rollbackParams });
    params = { ...params, rollbackCause: errorText(t, rollbackError, fallback) };
  }
  if (params?.cause?.startsWith('err.')) {
    const { cause, ...causeParams } = params;
    const causeError = Object.assign(new Error(cause), { params: causeParams });
    params = { ...params, cause: errorText(t, causeError, fallback) };
  }
  const translated = t(error.message, params);

  return translated === error.message ? t(fallback) : translated;
}

// Locale tag for Intl: codes from locales may use "_", BCP-47 requires "-".
// Only the syntax is checked here: Intl services cover locales differently, and consulting
// one service's coverage for the tag breaks the others. Chromium, for example, has plural
// data for Belarusian but no date data — DateTimeFormat.supportedLocalesOf(['be']) is empty
// while PluralRules reports one/few/many/other, so a DateTimeFormat check used to demote
// the tag to English and make the dictionary's few/many forms look like stray keys.
// A malformed code falls back to the base language.
export function localeTag(lang: string): string {
  try {
    return Intl.getCanonicalLocales(lang.replace(/_/g, '-'))[0] ?? BASE_LANG;
  } catch {
    return BASE_LANG;
  }
}

// System languages: the Tauri webview is a browser engine, so navigator.languages
// returns the OS language along with the user's preference order. No need to know
// anything about Windows or the specific OS locale: the list arrives ready-made.
export function systemLangs(): string[] {
  if (typeof navigator === 'undefined') return [];

  const list =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? [...navigator.languages]
      : [navigator.language].filter((code): code is string => Boolean(code));

  return list.filter((code) => typeof code === 'string' && code.length > 0);
}

// Prefer an exact available language tag (normalizing the input separator), then
// its primary language: ru-BE matches ru only when no exact regional dictionary exists.
export function matchLang(tag: string, available: string[]): string | undefined {
  const normalized = tag.replace('_', '-');
  const exact = available.find((code) => code.toLowerCase() === normalized.toLowerCase());

  if (exact) return exact;

  const primary = normalized.split('-')[0].toLowerCase();

  return available.find((code) => code.toLowerCase() === primary);
}

// Return the first available match in system preference order, or null.
// The caller, not this function, chooses the fallback when no dictionary matches.
export function preferredLang(available: string[]): string | null {
  for (const tag of systemLangs()) {
    const hit = matchLang(tag, available);

    if (hit) return hit;
  }

  return null;
}

export function applyDocumentLocale(lang: string, dir: LocaleDirection) {
  document.documentElement.lang = localeTag(lang);
  document.documentElement.dir = dir;
}

export function horizontalKeyStep(key: string, dir: LocaleDirection = 'ltr') {
  const step = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
  return dir === 'rtl' && step !== 0 ? -step : step;
}

export type I18n = { lang: string; dir?: LocaleDirection; t: Translator; plural: Plural };
export const I18nContext = createContext<I18n>({
  lang: BASE_LANG,
  t: (key) => key,
  plural: (key) => key,
});
export const useI18n = () => useContext(I18nContext);
