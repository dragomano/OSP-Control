export type ProjectTemplateId = string;
export type StarterText = string | Record<string, string>;
export const RUNTIME_ADDONS = ['go', 'python', 'rust'] as const;
export type RuntimeAddon = (typeof RUNTIME_ADDONS)[number];
export type StarterDatabase = {
  enabled: boolean;
  required?: boolean;
  engines: string[];
  defaultEngine: string;
  sqliteHint?: StarterText;
  missing?: StarterText;
};
export type ExampleTool = {
  installButton: StarterText;
  updateButton: StarterText;
  recipe: string;
  executable: string;
  versionPrefix: string;
};
export type ExampleInstaller = {
  title: StarterText;
  button: StarterText;
  ready: StarterText;
  recipe: string;
  directory: string;
  executable: string;
  environmentDirectory?: string;
  arguments?: string[];
  buildArguments?: string[];
  webRoot: string;
  previousWebRoot?: string;
  healthPath?: string;
  tool?: ExampleTool;
  settings: Record<string, string>;
};
export type ScaffoldExample = {
  id: string;
  label: StarterText;
  description?: StarterText;
  nextStep?: StarterText;
  database?: StarterDatabase;
  installer?: ExampleInstaller;
};
export type StarterManifest = {
  schemaVersion: number;
  id: string;
  domainAliases?: string[];
  order?: number;
  name: StarterText;
  description: StarterText;
  nextStep: StarterText;
  httpPreference: string;
  php: boolean;
  node: boolean;
  inheritEngines?: boolean;
  requiredAddons?: RuntimeAddon[];
  examples?: ScaffoldExample[];
  readmePath: string | null;
  database: StarterDatabase;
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
    minPatch?: number;
    evenMajorsOnly?: boolean;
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
export type ComposerProjectVariant = {
  package: string;
  repository?: string;
  version?: string;
  label?: StarterText;
  hint?: StarterText;
};
export type ComposerProjectVariants = {
  label?: StarterText;
  baseLabel?: StarterText;
  items: ComposerProjectVariant[];
};
export type NodeScaffoldTemplate = {
  id: string;
  preset: string;
  label: StarterText;
  packages?: string[];
  files?: Record<string, string>;
};
export type NodeScaffold = {
  initializer: string;
  outputDir: string;
  label: StarterText;
  templates: NodeScaffoldTemplate[];
  initializerFlags?: string[];
  customTemplate?: { label: StarterText; hint: StarterText; invalid: StarterText };
  options?: {
    label: StarterText;
    command: string[];
    flags?: string[];
    items: { id: string; label: StarterText }[];
  };
};

export function customScaffoldPreset(value: string): string | undefined {
  if (value.length > 256) return;
  if (/^[a-z0-9][a-z0-9_-]{0,47}$/.test(value)) return value;
  const repositoryPath = value.replace(/^https:\/\/github\.com\//, '');
  const match = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9_.-]*)(?:#([a-z0-9][a-z0-9_./-]*))?$/i.exec(
    repositoryPath,
  );
  if (!match) return;
  const [, owner, repo, ref] = match;
  const repository = repo.replace(/\.git$/, '');
  if (
    [repository, ...(ref?.split('/') ?? [])].some(
      (part) => !/^[a-z0-9]/i.test(part) || part.includes('..') || part.endsWith('.'),
    )
  )
    return;
  return `${owner}/${repository}${ref ? `#${ref}` : ''}`;
}
export const composerProjectSelection = ({ package: name, version }: ComposerProjectVariant) =>
  version ? `${name}:${version}` : name;

export function composerProjectRepository(value: string | undefined): URL | null {
  if (
    typeof value !== 'string' ||
    !value.startsWith('https://') ||
    value.length > 512 ||
    !/^[ -~]+$/.test(value)
  )
    return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function validComposerProjectVariant(item: ComposerProjectVariant): boolean {
  return (
    typeof item?.package === 'string' &&
    item.package.length <= 128 &&
    /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(item.package) &&
    (item.version == null ||
      (typeof item.version === 'string' && /^[\da-z][\da-z._/-]{0,127}$/i.test(item.version))) &&
    (item.repository == null || composerProjectRepository(item.repository) !== null)
  );
}

// The optional one-click installer declares package-specific texts, phases and engine commands.
export type StarterInstall = {
  title: StarterText;
  pending: StarterText;
  button: StarterText;
  hint: StarterText;
  unsaved: StarterText;
  done: StarterText;
  log?: StarterText;
  backup: StarterText;
  phases: Record<string, StarterText>;
  createProject: string;
  phpVersions?: string[];
  phpMinVersion?: string;
  projectVariants?: ComposerProjectVariants;
  nodeScaffold?: NodeScaffold;
  nodeBuildScript?: string;
  pnpmAllowedBuilds?: string[];
  archive?: {
    release?: { url: string; path: string[] };
    url: string;
    checksumUrl?: string;
    sha256?: string;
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
    packageScript?: boolean;
    command: string[];
    request: Record<string, unknown>;
    resultFile: string;
  };
};
export type StarterEntry = { id: string; document: ProjectStarterDocument | null; error: unknown };
export type ProjectTemplate = Pick<StarterManifest, 'id' | 'domainAliases'> & {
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
  exampleInstaller?: ExampleInstaller;
  database?: StarterDatabase;
};
const builtinManifests = import.meta.glob<StarterManifest>(
  '../src-tauri/resources/builtin-starters/*/starter.json',
  { eager: true, import: 'default' },
);
const builtinAssets = import.meta.glob<string>('../src-tauri/resources/builtin-starters/**/*', {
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
function starterDocuments(
  manifests: Record<string, StarterManifest>,
  assets: Record<string, string>,
  builtin: boolean,
): ProjectStarterDocument[] {
  return Object.entries(manifests)
    .sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id, 'en'))
    .map(([path, manifest]) => {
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
        builtin,
      };
    });
}
// Desktop builds read editable packages through the native catalog.
export const DEFAULT_STARTERS =
  import.meta.env.DEV || import.meta.env.VITE_UI_WORKSHOP === '1'
    ? starterDocuments(
        import.meta.glob<StarterManifest>('../src-tauri/resources/starters/*/starter.json', {
          eager: true,
          import: 'default',
        }),
        import.meta.glob<string>('../src-tauri/resources/starters/**/*', {
          eager: true,
          query: '?raw',
          import: 'default',
          exhaustive: true,
        }),
        false,
      )
    : [];
export const BUILTIN_STARTERS = starterDocuments(builtinManifests, builtinAssets, true);
export function starterTemplate(starter: ProjectStarterDocument, exampleId?: string): ProjectTemplate {
  const m = starter.manifest;
  const index = m.examples?.findIndex((example) => example.id === exampleId) ?? -1;
  const example = m.examples?.[Math.max(0, index)];
  const filesPrefix = index > 0 ? `examples/${example?.id}/files/` : 'files/';
  return {
    ...m,
    starter,
    description: example?.description ?? m.description,
    nextStep: example?.nextStep ?? m.nextStep,
    exampleInstaller: example?.installer,
    database: example?.database ?? m.database,
    webRoot: example?.installer ? `{base_dir}\\${example.installer.webRoot.replace(/\//g, '\\')}` : m.webRoot,
    settings: { ...m.settings, ...example?.installer?.settings },
    files: [
      { path: '.osp/project.ini', source: 'ini' },
      ...Object.keys(starter.assets)
        .filter((path) => path.startsWith(filesPrefix))
        .map((path) => ({ path: path.slice(filesPrefix.length), source: path })),
      ...['nginx', 'apache', 'caddy']
        .filter((engine) => `${engine}.conf` in starter.assets)
        .map((engine) => ({ path: `.osp/${engine}/{domain}.conf`, source: `${engine}.conf` })),
      ...(m.install ? [{ path: `.osp/${m.id}.json`, source: 'marker' }] : []),
    ],
  };
}
export const BUILTIN_TEMPLATES = BUILTIN_STARTERS.map((starter) => starterTemplate(starter));
export const DEFAULT_TEMPLATE_ID = BUILTIN_TEMPLATES[0].id;
export const PROJECT_TEMPLATES = [
  ...BUILTIN_TEMPLATES,
  ...DEFAULT_STARTERS.map((starter) => starterTemplate(starter)),
];
export function projectTemplateForDomain(
  domain: string | null,
  templates: readonly Pick<ProjectTemplate, 'id' | 'domainAliases'>[],
): ProjectTemplateId {
  if (!domain) return DEFAULT_TEMPLATE_ID;

  let matchedId = '';
  let matchByAlias: { id: string; length: number } | undefined;
  for (const { id, domainAliases } of templates) {
    if (id.length > matchedId.length && domain.includes(id)) matchedId = id;
    if (matchedId) continue;

    for (const alias of domainAliases ?? []) {
      if (alias.length > (matchByAlias?.length ?? 0) && domain.includes(alias)) {
        matchByAlias = { id, length: alias.length };
      }
    }
  }
  return matchedId || matchByAlias?.id || DEFAULT_TEMPLATE_ID;
}

export function missingRuntimeAddon(
  manifest: StarterManifest | undefined,
  available: readonly RuntimeAddon[] = [],
): RuntimeAddon | undefined {
  return manifest?.requiredAddons?.find((addon) => !available.includes(addon));
}

export function starterPhpVersions(template: ProjectTemplate): string[] {
  const install = template.starter?.manifest.install;
  return install?.phpVersions?.length
    ? install.phpVersions
    : Object.keys(install?.archive?.sha256ByPhpVersion ?? {});
}

export function compatibleStarterPhpEngines(template: ProjectTemplate, engines: string[]): string[] {
  const minimum = template.starter?.manifest.install?.phpMinVersion;
  if (minimum) {
    const [minMajor, minMinor] = minimum.split('.').map(Number);
    return engines.filter((module) => {
      const [, major, minor] = /^PHP-(\d{1,2})\.(\d{1,2})$/.exec(module) ?? [];
      return Number(major) > minMajor || (Number(major) === minMajor && Number(minor) >= minMinor);
    });
  }
  const versions = starterPhpVersions(template);
  if (versions.length === 0) return engines;
  return engines.filter((module) => module.startsWith('PHP-') && versions.includes(module.slice(4)));
}

export function compatibleStarterNodeEngines(template: ProjectTemplate, engines: string[]): string[] {
  const tools = template.starter?.manifest.nodeTools;
  if (!tools) return engines;
  const [minMajor, minMinor] = tools.minVersion;
  return engines.filter((engine) => {
    const [, major, minor, patch] = /^Node-(\d+)\.(\d+)(?:\.(\d+))?(?:\.|$)/.exec(engine) ?? [];
    if (tools.evenMajorsOnly && Number(major) % 2 !== 0) return false;
    return (
      Number(major) > minMajor ||
      (Number(major) === minMajor &&
        (Number(minor) > minMinor ||
          (Number(minor) === minMinor && (tools.minPatch === undefined || Number(patch) >= tools.minPatch))))
    );
  });
}

export const STARTER_LANGUAGES = ['en', 'ru', 'be', 'es', 'uk', 'ar'];
export function starterLanguage(language: string): string {
  const base = language.toLowerCase().split(/[-_]/)[0];
  return STARTER_LANGUAGES.includes(base) ? base : 'en';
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
