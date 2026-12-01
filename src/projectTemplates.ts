export type ProjectTemplateId = string;
export type StarterText = string | Record<string, string>;
export type StarterManifest = {
  schemaVersion: number;
  id: string;
  order?: number;
  name: StarterText;
  description: StarterText;
  nextStep: StarterText;
  httpPreference: string;
  php: boolean;
  node: boolean;
  inheritEngines?: boolean;
  readmePath: string | null;
  database: {
    enabled: boolean;
    engines: string[];
    defaultEngine: string;
    // Starter-owned hints; the core falls back to neutral wording.
    sqliteHint?: StarterText;
    missing?: StarterText;
  };
  projectRoot: string;
  webRoot: string | null;
  settings: Record<string, string>;
  directories: string[];
  // Editable configuration files relative to the base directory or a configured root.
  applicationFiles?: string[];
  // Starter-owned texts for __KEY__ tokens in the package files (JSON-suffixed keys become JSON string literals).
  messages: Record<string, StarterText>;
  // Optional toast after a project is created from this starter; {domain} is substituted.
  createdMessage?: StarterText;
  // Manifest-driven one-click installer; absent means the starter has no button.
  install?: StarterInstall;
  nodeToolsDisabled?: boolean;
  nodeTools?: {
    minVersion: [number, number];
    dependency: string;
    configFiles: string[];
    portLabel: StarterText;
    runtimeHint: StarterText;
    actions: { id: string; labelKey: string; script: string; outputDir?: string; console?: boolean }[];
  };
};
export type ProjectStarterDocument = {
  manifest: StarterManifest;
  assets: Record<string, string>;
  revision: string | null;
  builtin: boolean;
};
// The optional one-click installer declared by the starter author: texts, phases
// and engine commands all come from the package, the core stays generic.
export type StarterInstall = {
  title: StarterText;
  pending: StarterText;
  button: StarterText;
  hint: StarterText;
  unsaved: StarterText;
  done: StarterText;
  log: StarterText;
  backup: StarterText;
  phases: Record<string, StarterText>;
  createProject: string;
  archive?: {
    release?: { url: string; path: string[] };
    url: string;
    checksumUrl?: string;
    sha256ByPhpVersion?: Record<string, string>;
    maxArchiveBytes: number;
    extract: { fromDir: string; to: string; requiredFiles: string[] };
  };
  scripts: boolean;
  then: string[][];
  payload: { composerName?: string; files: string[] };
  envSource?: string;
  env: Record<string, string>;
  envSqlite: Record<string, string>;
  envServer: Record<string, string>;
  sqliteDir?: string;
  sqliteFallback: boolean;
  keep: string[];
  console: string[][];
  consoleWithDb: string[][];
  randomHex: Record<string, number>;
  configFiles: { template: string; to: string }[];
  configPatches: { template: string; to: string }[];
  setup?: {
    databaseHint: StarterText;
    done: StarterText;
    invalidInput: StarterText;
    fields: {
      id: string;
      label: StarterText;
      kind: 'text' | 'identifier' | 'email' | 'password';
      minLength: number;
      maxLength: number;
      maxBytes?: number;
    }[];
    drivers: Record<string, string>;
    command: string[];
    request: Record<string, unknown>;
    resultFile: string;
  };
};
export type StarterEntry = { id: string; document: ProjectStarterDocument | null; error: unknown };
export type ProjectTemplate = {
  id: string;
  name?: StarterText;
  description?: StarterText;
  nextStep?: StarterText;
  php: boolean;
  node: boolean;
  inheritEngines?: boolean;
  projectRoot: string;
  webRoot: string | null;
  directories: string[];
  files: { path: string; source: string }[];
  settings: Record<string, string>;
  starter?: ProjectStarterDocument;
};
const manifests = import.meta.glob<StarterManifest>(
  '../src-tauri/resources/{starters,builtin-starters}/*/starter.json',
  {
    eager: true,
    import: 'default',
  },
);
const assets = import.meta.glob<string>('../src-tauri/resources/{starters,builtin-starters}/**/*', {
  eager: true,
  query: '?raw',
  import: 'default',
  exhaustive: true,
});
// Starter manifests omit empty collections (Rust fills them with defaults on read);
// documents built straight from JSON need the same shape for the editor and installers.
const withInstallDefaults = (install: StarterInstall): StarterInstall => ({
  ...install,
  phases: install.phases ?? {},
  // biome-ignore lint/suspicious/noThenProperty: the Composer step list is named "then" by the starter manifest
  then: install.then ?? [],
  payload: install.payload ?? { files: [] },
  env: install.env ?? {},
  envSqlite: install.envSqlite ?? {},
  envServer: install.envServer ?? {},
  keep: install.keep ?? [],
  console: install.console ?? [],
  consoleWithDb: install.consoleWithDb ?? [],
  randomHex: install.randomHex ?? {},
  configFiles: install.configFiles ?? [],
  configPatches: install.configPatches ?? [],
});
const packages = Object.entries(manifests)
  .sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id, 'en'))
  .map(([path, manifest]): ProjectStarterDocument => {
    const prefix = path.slice(0, -'starter.json'.length);
    return {
      manifest: {
        ...manifest,
        settings: manifest.settings ?? {},
        directories: manifest.directories ?? [],
        messages: manifest.messages ?? {},
        install: manifest.install && withInstallDefaults(manifest.install),
      },
      assets: Object.fromEntries(
        Object.entries(assets)
          .filter(([asset]) => asset.startsWith(prefix) && asset !== path)
          .map(([asset, value]) => [asset.slice(prefix.length), value]),
      ),
      revision: null,
      builtin: path.startsWith('../src-tauri/resources/builtin-starters/'),
    };
  });
export const DEFAULT_STARTERS = packages.filter((document) => !document.builtin);
export const BUILTIN_STARTERS = packages.filter((document) => document.builtin);
export function starterTemplate(starter: ProjectStarterDocument): ProjectTemplate {
  const m = starter.manifest;
  return {
    ...m,
    starter,
    files: [
      { path: '.osp/project.ini', source: 'ini' },
      ...Object.keys(starter.assets)
        .filter((path) => path.startsWith('files/'))
        .map((path) => ({ path: path.slice(6), source: path })),
      ...['nginx', 'apache', 'caddy']
        .filter((engine) => `${engine}.conf` in starter.assets)
        .map((engine) => ({ path: `.osp/${engine}/{domain}.conf`, source: `${engine}.conf` })),
      ...(m.install ? [{ path: `.osp/${m.id}.json`, source: 'marker' }] : []),
    ],
  };
}
export const BUILTIN_TEMPLATES = BUILTIN_STARTERS.map(starterTemplate);
export const DEFAULT_TEMPLATE_ID = BUILTIN_TEMPLATES[0].id;
export const PROJECT_TEMPLATES = [...BUILTIN_TEMPLATES, ...DEFAULT_STARTERS.map(starterTemplate)];
export function compatibleStarterPhpEngines(template: ProjectTemplate, engines: string[]): string[] {
  const versions = Object.keys(template.starter?.manifest.install?.archive?.sha256ByPhpVersion ?? {});
  if (versions.length === 0) return engines;
  return engines.filter((module) => module.startsWith('PHP-') && versions.includes(module.slice(4)));
}

export function compatibleStarterNodeEngines(template: ProjectTemplate, engines: string[]): string[] {
  const minimum = template.starter?.manifest.nodeTools?.minVersion;
  if (!minimum) return engines;
  return engines.filter((engine) => {
    const [, major, minor] = /^Node-(\d+)\.(\d+)(?:\.|$)/.exec(engine) ?? [];
    return Number(major) > minimum[0] || (Number(major) === minimum[0] && Number(minor) >= minimum[1]);
  });
}

export function starterLanguage(language: string): string {
  const base = language.toLowerCase().split(/[-_]/)[0];
  return ['be', 'es', 'ru', 'uk'].includes(base) ? base : 'en';
}
export function starterFilePaths(template: ProjectTemplate, language: string): string[] {
  const locale = starterLanguage(language);
  return template.files.flatMap(({ path }) =>
    locale === 'en' && path.split('/').includes('__LANGUAGE__')
      ? []
      : [path.replace(/__LANGUAGE__/g, locale)],
  );
}
export function starterText(value: StarterText | undefined, lang: string): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  return value[lang] || value[lang.split(/[-_]/)[0]] || value.en || Object.values(value).find(Boolean) || '';
}
export function projectTemplate(id: string): ProjectTemplate {
  return PROJECT_TEMPLATES.find((template) => template.id === id) ?? PROJECT_TEMPLATES[0];
}
export function preferredTemplateEngine(options: string[], global = ''): string {
  if (options.includes(global)) return global;
  const numbers = (name: string) => (name.match(/\d+/g) ?? []).map(Number);
  return (
    [...options]
      .sort((a, b) => {
        const left = numbers(a),
          right = numbers(b);
        for (let index = 0; index < Math.max(left.length, right.length); index++) {
          const difference = (left[index] ?? 0) - (right[index] ?? 0);
          if (difference) return difference;
        }
        return a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0;
      })
      .pop() ?? ''
  );
}
export function preferredTemplateHttpEngine(
  template: string | ProjectTemplate,
  options: string[],
  global = '',
): string {
  const m = typeof template === 'string' ? projectTemplate(template) : template;
  const preference = m.starter?.manifest.httpPreference ?? 'any';
  const preferred = options.filter((engine) => engine.toLowerCase().startsWith(preference));
  return preferredTemplateEngine(preferred.length ? preferred : options, global);
}
