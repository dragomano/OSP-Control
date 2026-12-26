// Reuse the real browser adapter with synthetic backup and update records for UI review.
export * from '../ospanel';
export { requestAppConfirm as askConfirm } from '../ospanel';
export { getProjectActivity } from './projects';

import { APP_VERSION } from '../brand';
import {
  NODE_PACKAGE_MANAGERS,
  type NodePackageManager,
  type NodePackageManagerAction,
  type NodePackageManagerDetails,
  type NodePackageManagerRelease,
  nodePackageManagerScript,
} from '../nodePackageManagers';
import {
  type AddonsState,
  type AppUpdate,
  type BackupEntry,
  type BackupKind,
  type ConsolePhp,
  type ConsoleRuntime,
  type ConsoleRuntimeId,
  createProject as createBrowserProject,
  type DockerImportPreview,
  type DockerImportProgress,
  type DownloadProgress,
  type deleteProject as deleteBrowserProject,
  discoverOsPanel as discoverBrowserPanel,
  fetchLogTail as fetchBrowserLogTail,
  fetchOverviewMetrics as fetchBrowserMetrics,
  type fetchModuleRamHistory as fetchBrowserRamHistory,
  type findProjectLogSource as findBrowserProjectLogSource,
  type GoVersionAction,
  type GoVersions,
  getGlobalProjectEngines as getBrowserGlobalProjectEngines,
  getProjectModuleOptions as getBrowserProjectModuleOptions,
  getProjectSettings as getBrowserProjectSettings,
  type ImportedDockerProject,
  listLogSources as listBrowserLogSources,
  listModuleProfiles,
  type MailInbox,
  type MailMessage,
  type ModulePort,
  type ModuleUpdate,
  type ModuleUpdateProgress,
  type NodeRelease,
  type NodeVersionAction,
  type OsPanelProject,
  type OsPanelService,
  type PhpComponent,
  type PhpComponents,
  type PhpComponentUpdateProgress,
  type PythonAction,
  type PythonVersions,
  type RustAction,
  type RustAddon,
  type RustReleases,
  readProjectWorkspace as readBrowserProjectWorkspace,
  readProjectFile,
  refreshService as refreshBrowserService,
  runStarterNodeAction as runBrowserStarterNodeAction,
  type SystemRuntime,
  type SystemRuntimeId,
  type SystemRuntimeUpdate,
} from '../ospanel';
import { normalizeProjectDomain } from '../projectDomain';
import type { RuntimeAddon } from '../projectTemplates';
import { projectDomains, projectLogSource } from '../projectWorkspace';
import { demoText } from './localization';
import { demoNodeReleases, getDemoNodeVersions, updateDemoNodeVersions } from './nodeVersions';
import { getDemoProjects } from './projects';

const nodeEngine = (version: string) => `Node-${version}`;
const waitForDemoOperation = (ms: number) =>
  import.meta.env.VITE_UI_WORKSHOP === '1' ? wait(ms) : Promise.resolve();

const addedDemoProjects = new Map<string, OsPanelProject>();
const deletedDemoProjects = new Set<string>();
const creatingDemoDomains = new Set<string>();

async function listDemoProjects(): Promise<OsPanelProject[]> {
  const examples = await getDemoProjects();
  return [
    ...examples.filter(({ domain }) => !deletedDemoProjects.has(domain)),
    ...addedDemoProjects.values(),
  ];
}

function projectExists(domain: string) {
  return Object.assign(new Error('err.projectExists'), { params: { domain } });
}

async function checkDemoDomain(domain: string): Promise<void> {
  const projects = await listDemoProjects();
  for (const project of projects) {
    if (project.domain === domain) throw projectExists(domain);
    const content = await readProjectFile(project, 'project.ini');
    for (const { domain: owner, values } of projectDomains(content, project.domain)) {
      if (owner === domain) throw projectExists(domain);
      const configured = values.server_aliases;
      const aliases =
        configured === undefined || configured.toLowerCase() === 'auto' ? 'www.{host}' : configured;
      for (const token of aliases.split(/\s+/)) {
        const alias = token
          .replace(/^['"]|['"]$/g, '')
          .toLowerCase()
          .replace(/\{host\}/g, owner);
        const wildcard = alias.startsWith('*.');
        const host = normalizeProjectDomain(wildcard ? alias.slice(2) : alias);
        if (host && (wildcard ? domain.endsWith(`.${host}`) : domain === host)) {
          throw projectExists(domain);
        }
      }
    }
  }
}

export const createProject: typeof createBrowserProject = async (params) => {
  const domain = normalizeProjectDomain(params.domain);
  if (!domain) throw new Error('err.invalidDomain');
  if (creatingDemoDomains.has(domain)) throw projectExists(domain);
  creatingDemoDomains.add(domain);
  try {
    await checkDemoDomain(domain);
    const project = await createBrowserProject({ ...params, domain });
    addedDemoProjects.set(domain, { ...project, type: project.http });
    return project;
  } finally {
    creatingDemoDomains.delete(domain);
  }
};

const demoWebLogs = new Map([
  [
    'domains/php.test_access.log',
    ['[2026-10-05 12:41:55] GET /index.php 200', '[2026-10-05 12:42:01] GET /assets/app.css 200'],
  ],
  ['domains/php.test_error.log', ['[2026-10-05 12:42:03] [error] File not found: /favicon.ico']],
]);

export const listLogSources: typeof listBrowserLogSources = async () => [
  ...(await listBrowserLogSources()),
  { name: 'domains/php.test_access.log', label: 'php.test access', domain: true },
  { name: 'domains/php.test_error.log', label: 'php.test error', domain: true },
];

export const findProjectLogSource: typeof findBrowserProjectLogSource = async (project, target) =>
  projectLogSource(await listLogSources(), project.path, target) ?? null;

export const fetchLogTail: typeof fetchBrowserLogTail = async (source, maxLines) =>
  demoWebLogs.get(source) ?? fetchBrowserLogTail(source, maxLines);

let demoConsolePhp: ConsolePhp = { configured: false, selected: null, active: null, conflict: null };

export async function getConsolePhp(): Promise<ConsolePhp> {
  return demoConsolePhp;
}

export async function setConsolePhp(name: string | null): Promise<ConsolePhp> {
  demoConsolePhp = { configured: name !== null, selected: name, active: name, conflict: null };
  return demoConsolePhp;
}

const consoleVersions: Partial<Record<ConsoleRuntimeId, string>> = {};

export async function getConsoleRuntime(runtime: ConsoleRuntimeId): Promise<ConsoleRuntime> {
  const selected = consoleVersions[runtime] ?? null;
  return { configured: selected !== null, selected, conflict: null };
}

export async function setConsoleRuntime(
  runtime: ConsoleRuntimeId,
  version: string | null,
): Promise<ConsoleRuntime> {
  if (version === null) {
    delete consoleVersions[runtime];
  } else {
    const installed = {
      go: demoGo.installed,
      nvm: Object.values(getDemoNodeVersions().installed),
      python: demoPython.installed,
      rust: demoRust.installed,
    }[runtime];
    if (!installed.includes(version)) throw new Error('err.consoleRuntimeMissing');
    consoleVersions[runtime] = version;
  }
  return getConsoleRuntime(runtime);
}

let demoRust: RustAddon = {
  ready: false,
  installed: [],
  toolchainVersions: {},
  primary: null,
  buildTools: false,
  system: { version: '1.94.0', canUpdate: true, canMakePrimary: true },
  systemPrimary: false,
};

export async function getRustAddon(): Promise<RustAddon> {
  return demoRust;
}

const demoTrackingVersions: Record<string, string> = {
  stable: '1.96.0',
  beta: '1.97.0-beta.1',
  nightly: '1.98.0-nightly',
};

export async function getRustReleases(): Promise<RustReleases> {
  const releases: RustReleases = {};
  for (const name of demoRust.installed) {
    const release = demoTrackingVersions[name.split('-')[0]];
    if (release) releases[name] = { version: release, update: demoRust.toolchainVersions[name] !== release };
  }
  return releases;
}

async function demoDownload(onProgress?: (progress: DownloadProgress | null) => void) {
  if (import.meta.env.VITE_UI_WORKSHOP !== '1') return;
  const total = 8_000_000;
  for (const received of [0, 2_000_000, 4_000_000, 6_000_000, total]) {
    onProgress?.({ received, total });
    await wait(300);
  }
  onProgress?.(null);
  await wait(600);
}

export async function changeRustAddon(
  action: RustAction,
  toolchain = 'stable',
  onProgress?: (progress: DownloadProgress | null) => void,
): Promise<RustAddon> {
  const native = (channel: string) => `${channel}-x86_64-pc-windows-msvc`;
  switch (action) {
    case 'bootstrap':
      await demoDownload(onProgress);
      demoRust = {
        ...demoRust,
        ready: true,
        installed: [native('stable')],
        primary: native('stable'),
        toolchainVersions: { [native('stable')]: '1.95.0' },
      };
      break;
    case 'install':
      await waitForDemoOperation(1400);
      demoRust = {
        ...demoRust,
        installed: [...new Set([...demoRust.installed, native(toolchain)])],
        toolchainVersions: {
          ...demoRust.toolchainVersions,
          [native(toolchain)]: demoTrackingVersions[toolchain] ?? toolchain,
        },
      };
      break;
    case 'primary':
      demoRust = { ...demoRust, primary: toolchain, systemPrimary: false };
      break;
    case 'remove':
      demoRust = {
        ...demoRust,
        installed: demoRust.installed.filter((name) => name !== toolchain),
        toolchainVersions: Object.fromEntries(
          Object.entries(demoRust.toolchainVersions).filter(([name]) => name !== toolchain),
        ),
      };
      break;
    case 'update': {
      await waitForDemoOperation(1400);
      const releases = await getRustReleases();
      demoRust = {
        ...demoRust,
        toolchainVersions: {
          ...demoRust.toolchainVersions,
          ...Object.fromEntries(Object.entries(releases).map(([name, release]) => [name, release.version])),
        },
      };
      break;
    }
    case 'updateSystem':
      await waitForDemoOperation(2200);
      demoRust = { ...demoRust, system: { version: '1.95.0', canUpdate: true, canMakePrimary: true } };
      break;
    case 'primarySystem':
      if (demoRust.system?.version !== toolchain) throw new Error('err.rustSystemUnavailable');
      demoRust = { ...demoRust, systemPrimary: true };
      break;
    case 'clearSystemPrimary':
      demoRust = { ...demoRust, systemPrimary: false };
      break;
  }
  return demoRust;
}

export async function openRustAddon(_terminal: boolean): Promise<void> {}

export async function openAddonTerminal(_runtime: SystemRuntimeId): Promise<void> {}

const demoSystem: Record<SystemRuntimeId, SystemRuntime> = {
  go: { version: '1.26.1', updater: 'msi', herd: false, canMakePrimary: true, primary: false },
  node: { version: '24.2.0', updater: 'nvm', herd: false, canMakePrimary: true, primary: false },
};
let demoHerd: SystemRuntime = {
  version: '24.4.0',
  updater: null,
  herd: true,
  canMakePrimary: true,
  primary: false,
  herdActiveVersion: '24.2.0',
};

export async function getSystemRuntime(runtime: SystemRuntimeId): Promise<SystemRuntime[]> {
  return runtime === 'node' ? [demoSystem.node, demoHerd] : [demoSystem.go];
}

export async function updateSystemRuntime(
  runtime: SystemRuntimeId,
  installedVersion: string,
  onProgress?: (progress: DownloadProgress | null) => void,
): Promise<SystemRuntimeUpdate> {
  const version = runtime === 'go' ? '1.26.2' : '24.4.0';
  if (demoSystem[runtime].version !== installedVersion) throw new Error('err.systemRuntimeUnavailable');
  if (demoSystem[runtime].version === version) return 'current';
  if (runtime === 'go') await demoDownload(onProgress);
  else await waitForDemoOperation(1000);
  demoSystem[runtime] = { ...demoSystem[runtime], version };
  return 'updated';
}

export async function setSystemNodePrimary(enabled: boolean, version: string, herd: boolean): Promise<void> {
  const selected = herd ? demoHerd : demoSystem.node;
  if (selected.version !== version || (!enabled && !selected.primary))
    throw new Error('err.systemRuntimeUnavailable');
  demoSystem.node = { ...demoSystem.node, primary: enabled && !herd };
  demoHerd = { ...demoHerd, primary: enabled && herd };
  if (enabled) updateDemoNodeVersions((state) => ({ ...state, primaryBranch: null }));
}

export async function setSystemGoPrimary(enabled: boolean, version: string): Promise<void> {
  if (enabled && demoSystem.go.version !== version) throw new Error('err.systemRuntimeUnavailable');
  demoSystem.go = { ...demoSystem.go, primary: enabled };
  demoGo = { ...demoGo, systemPrimary: enabled };
}

const demoComposePath = 'C:\\Projects\\example-site\\development.yaml';
const demoNodeComposePath = 'C:\\Projects\\example-node\\development.yml';
const demoComposeProjects = new Map<string, boolean>();
const demoPhpComponents = new Map<string, string>();
let cancelDemoImport: (() => void) | undefined;

const phpComponentVersions = {
  composer: ['2.9.5', '2.11.3'],
  xdebug: ['3.4.7', '3.5.3'],
  imagick: ['3.8.0', '3.8.1'],
  apcu: ['5.1.27', '5.1.28'],
  pcov: ['1.0.11', '1.0.12'],
} satisfies Record<PhpComponent, [string, string]>;

export async function listPhpComponents(name: string): Promise<PhpComponents> {
  const { services } = await discoverOsPanel();
  const service = services.find((item) => item.name === name);
  if (!service) throw new Error('err.phpComponentLayout');
  const profile = service.profile ?? 'default';
  const freshRuntime = installablePhpReleases.has(name);
  return {
    profile,
    running: service.status === 'running',
    items: (Object.keys(phpComponentVersions) as PhpComponent[]).map((id) => {
      const missing = (freshRuntime && id !== 'composer') || (name === 'PHP-8.3' && id === 'pcov');
      const version =
        demoPhpComponents.get(`${name}/${id === 'composer' ? profile : ''}/${id}`) ??
        (missing ? null : phpComponentVersions[id][0]);
      return { id, version, present: version !== null };
    }),
  };
}

export async function checkPhpComponentUpdate(
  name: string,
  component: PhpComponent,
  profile: string,
): Promise<string | null> {
  const key = `${name}/${component === 'composer' ? profile : ''}/${component}`;
  return demoPhpComponents.has(key) ? null : phpComponentVersions[component][1];
}

export async function updatePhpComponent(
  name: string,
  component: PhpComponent,
  profile: string,
  onProgress: (progress: PhpComponentUpdateProgress) => void,
  install = false,
): Promise<string | null> {
  const key = `${name}/${component === 'composer' ? profile : ''}/${component}`;
  if (demoPhpComponents.has(key)) return null;
  onProgress({ phase: 'preparing' });
  const { running, items } = await listPhpComponents(name);
  if (install === items.find((item) => item.id === component)?.present)
    throw new Error('err.phpComponentChanged');
  if (component === 'composer') {
    onProgress({ phase: 'download' });
    await waitForDemoOperation(1000);
  } else {
    await demoDownload((progress) =>
      onProgress({ phase: 'download', ...progress, total: progress?.total ?? undefined }),
    );
  }
  const restart = !install && component !== 'composer' && running;
  if (restart) {
    onProgress({ phase: 'stopping' });
    await wait(250);
    await refreshService(name, 'stop');
  }
  onProgress({ phase: 'install' });
  await wait(600);
  const version = phpComponentVersions[component][1];
  demoPhpComponents.set(key, version);
  if (restart) {
    onProgress({ phase: 'starting' });
    await wait(250);
    await refreshService(name, 'start');
  }
  return version;
}

export async function pickDockerComposeFile(): Promise<string> {
  return demoNodeComposePath;
}

export async function previewDockerImport(
  path: string,
  sourceDirectory?: string,
): Promise<DockerImportPreview> {
  const node = path === demoNodeComposePath;
  if (!node && path !== demoComposePath) throw new Error('err.dockerImportFile');
  return {
    revision: 'demo-compose',
    domain: node ? 'example-node.test' : 'example-site.test',
    source: sourceDirectory ?? (node ? 'C:\\Projects\\example-node' : 'C:\\Projects\\example-site'),
    databaseEngine: null,
    webRoot: 'public',
    httpEngine: 'Nginx',
    phpEngine: node ? 'auto' : 'PHP-8.4',
    phpUnavailable: false,
    nodeEngine: 'auto',
    backendPort: node ? 3000 : null,
    startCommand: node ? 'npm run start' : null,
  };
}

export async function importDockerProject(
  path: string,
  domain: string,
  revision: string,
  onProgress: (progress: DockerImportProgress) => void,
  sourceDirectory?: string,
): Promise<ImportedDockerProject> {
  const preview = await previewDockerImport(path, sourceDirectory);
  if (revision !== preview.revision) throw new Error('err.dockerImportChanged');
  if (cancelDemoImport) throw new Error('err.dockerImportBusy');
  const canonical = normalizeProjectDomain(domain);
  if (!canonical) throw new Error('err.invalidDomain');
  await checkDemoDomain(canonical);
  if (cancelDemoImport) throw new Error('err.dockerImportBusy');
  onProgress({ phase: 'copying', bytes: 256 * 1024, total: 512 * 1024 });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(resolve, 1200);
      cancelDemoImport = () => {
        window.clearTimeout(timer);
        reject(new Error('err.dockerImportCancelled'));
      };
    });
  } finally {
    cancelDemoImport = undefined;
  }
  onProgress({ phase: 'publishing', bytes: 512 * 1024, total: 512 * 1024 });
  const project = await createProject({
    domain: canonical,
    httpEngine: preview.httpEngine,
    phpEngine: preview.phpEngine,
  });
  const hasPackageJson = !!preview.startCommand;
  demoComposeProjects.set(project.path, hasPackageJson);
  return { ...project, dependencyDirectories: ['.'], startCommand: preview.startCommand, hasPackageJson };
}

export const readProjectWorkspace: typeof readBrowserProjectWorkspace = async (project) => {
  const workspace = await readBrowserProjectWorkspace(project);
  const node = demoComposeProjects.get(project.path);
  return node === undefined
    ? workspace
    : { ...workspace, hasPackageJson: node, hasComposerJson: !node, nodeScripts: node ? ['start'] : [] };
};

export async function cancelDockerImport(): Promise<boolean> {
  if (!cancelDemoImport) return false;
  cancelDemoImport();
  return true;
}

export async function restoreDockerDependencies(): Promise<void> {}

export async function listMonospaceFonts(): Promise<string[]> {
  return ['Cascadia Code', 'Consolas', 'Courier New', 'Fira Code', 'Intel One Mono', 'JetBrains Mono'];
}

const demoManagerVersions: Record<NodePackageManager, string> = {
  npm: '11.6.2',
  pnpm: '10.19.0',
  yarn: '4.10.3',
  bun: '1.3.2',
  deno: '2.5.6',
};
const demoManagedTools = new Map<NodePackageManager, string>([['bun', '1.3.2']]);
let demoPnpmVersion = '10.18.3';

export async function getNodePackageManagerDetails(): Promise<NodePackageManagerDetails[]> {
  return NODE_PACKAGE_MANAGERS.map((manager) => {
    const version = demoManagedTools.get(manager);
    if (version) return { manager, source: 'managed', version };
    if (manager === 'pnpm') return { manager, source: 'external', version: demoPnpmVersion };
    if (manager === 'npm') return { manager, source: 'bundled', version: demoManagerVersions.npm };
    return { manager, source: 'missing', version: null };
  });
}

export async function getNodePackageManagerReleases(): Promise<NodePackageManagerRelease[]> {
  return NODE_PACKAGE_MANAGERS.map((manager) => ({
    manager,
    version: demoManagerVersions[manager],
    failed: false,
  }));
}

export async function changeNodePackageManager(
  manager: NodePackageManager,
  action: NodePackageManagerAction,
  release?: string,
  onProgress?: (progress: DownloadProgress | null) => void,
): Promise<string | null> {
  if (action === 'remove' && demoManagedTools.delete(manager)) return null;
  if (action !== 'remove' && release && release === demoManagerVersions[manager]) {
    if (manager !== 'pnpm') await demoDownload(onProgress);
    else await waitForDemoOperation(1000);
    if (manager === 'pnpm') demoPnpmVersion = release;
    else demoManagedTools.set(manager, release);
    return release;
  }
  throw new Error('err.nodeManagerOperation');
}

export async function getNodePackageManagers() {
  return (await getNodePackageManagerDetails())
    .filter(({ source }) => source !== 'missing')
    .map(({ manager }) => manager);
}

export const runStarterNodeAction: typeof runBrowserStarterNodeAction = async (
  project,
  starterId,
  actionId,
) => {
  const result = await runBrowserStarterNodeAction(project, starterId, actionId);
  const { listProjectStarters } = await import('../projectStarters');
  const starter = (await listProjectStarters()).find(({ id }) => id === starterId)?.document;
  const action = starter?.manifest.nodeTools?.actions.find((item) => item.id === actionId);
  if (action?.outputDir) {
    const workspace = await readProjectWorkspace(project);
    const engine = projectDomains(workspace.content, project.domain).find(
      ({ domain }) => domain === project.domain,
    )?.values.node_engine;
    const activeEngine = !engine || engine === 'auto' ? (await getGlobalProjectEngines()).nodeEngine : engine;
    result.stdout = [
      `> ${nodePackageManagerScript(workspace.nodePackageManager ?? 'npm', action.script, activeEngine)}`,
      '- building client + server bundles...',
      '- rendering pages...',
      ...Array.from({ length: 20 }, (_, index) => `  ${action.outputDir}/guide/chapter-${index + 1}.html`),
      'build complete.',
    ].join('\n');
  }
  return result;
};

const demoGoReleases = ['1.26.2', '1.25.9'];
let demoGo: GoVersions = { primary: '1.25.5', installed: ['1.25.5'], systemPrimary: false };

export async function getGoVersions(): Promise<GoVersions> {
  return { ...demoGo, activeVersion: demoGo.systemPrimary ? demoSystem.go.version : demoGo.primary };
}

export async function getGoReleases(): Promise<string[]> {
  return demoGoReleases;
}

export async function changeGoVersion(
  action: GoVersionAction,
  version: string,
  primary: string,
  onProgress?: (progress: DownloadProgress | null) => void,
) {
  const installed = demoGo.installed.includes(version);
  if (
    demoGo.primary !== primary ||
    (version === primary && !(action === 'primary' && demoGo.systemPrimary)) ||
    (action === 'install' ? installed || !demoGoReleases.includes(version) : !installed)
  )
    throw new Error('err.goChanged');

  if (action === 'install') {
    await demoDownload(onProgress);
    demoGo = { ...demoGo, installed: [...demoGo.installed, version] };
  } else if (action === 'primary') {
    demoGo = { ...demoGo, primary: version, systemPrimary: false };
    demoSystem.go = { ...demoSystem.go, primary: false };
  } else {
    demoGo = { ...demoGo, installed: demoGo.installed.filter((item) => item !== version) };
  }
}

export async function getAddons(): Promise<AddonsState> {
  const { installed, primaryBranch } = getDemoNodeVersions();
  return {
    addons: [
      { name: 'Go', version: demoGo.primary, docs: { english: 'https://go.dev/doc/', russian: null } },
      { name: 'Libwebp', version: '1.6.0', docs: { english: null, russian: null } },
      {
        name: 'MongoShell',
        version: '2.5.10',
        docs: { english: 'https://addon.example/mongosh/', russian: null },
      },
      {
        name: 'MongoTools',
        version: '100.14.0',
        docs: { english: 'https://addon.example/mongotools/', russian: null },
      },
      { name: 'NVM', version: '1.1.12', docs: { english: 'https://addon.example/nvm/', russian: null } },
      ...(demoPython.primary
        ? [
            {
              name: 'Python',
              version: demoPython.primary,
              docs: { english: 'https://docs.python.org/3/', russian: 'https://docs.python.org/ru/3.15/' },
            },
          ]
        : []),
      ...(demoRust.ready
        ? [
            {
              name: 'Rust',
              version: demoRust.primary?.match(/^\d+\.\d+\.\d+/)?.[0] ?? '1.95.0',
              docs: { english: 'https://doc.rust-lang.org/book/', russian: 'https://doc.rust-lang.ru/book/' },
            },
          ]
        : []),
    ],
    nvmAvailable: true,
    installed: Object.values(installed).filter((version) => version !== undefined),
    primary: primaryBranch ? (installed[primaryBranch] ?? null) : null,
  };
}

const demoPythonReleases = ['3.15.3', '3.14.11', '3.13.17', '3.12.10', '3.11.9'];
let demoPython: PythonVersions = { installed: ['3.14.9', '3.13.17'], primary: '3.14.9' };

export async function getPythonVersions(): Promise<PythonVersions> {
  return demoPython;
}

export async function getPythonReleases(): Promise<string[]> {
  return demoPythonReleases;
}

export async function changePythonVersion(
  action: PythonAction,
  target: string,
  primary: string | null,
  previous: string | null,
  onProgress?: (progress: DownloadProgress | null) => void,
): Promise<PythonVersions> {
  const installed = demoPython.installed.includes(target);
  const download = action === 'install' || action === 'update';
  if (
    primary !== demoPython.primary ||
    target === primary ||
    (download ? installed || !demoPythonReleases.includes(target) : !installed)
  )
    throw new Error('err.pythonChanged');

  if (download) {
    await demoDownload(onProgress);
    demoPython = {
      installed: [...demoPython.installed, target].sort((a, b) =>
        b.localeCompare(a, 'en', { numeric: true }),
      ),
      primary: !primary || (action === 'update' && previous === primary) ? target : primary,
    };
  } else if (action === 'primary') {
    demoPython = { ...demoPython, primary: target };
  } else {
    demoPython = { ...demoPython, installed: demoPython.installed.filter((item) => item !== target) };
  }
  return demoPython;
}

export async function openPythonTerminal(): Promise<void> {}

export async function getNodeReleases(): Promise<NodeRelease[]> {
  return demoNodeReleases.map(({ branch, available }) => ({
    branch: Number(branch),
    available,
    channel: 'lts',
  }));
}

export async function changeNodeVersion(action: NodeVersionAction, version: string, previous?: string) {
  const release = demoNodeReleases.find(({ branch }) => version.startsWith(`${branch}.`));
  if (!release) throw new Error('err.nodeChanged');
  const { branch, available } = release;
  const { installed, primaryBranch } = getDemoNodeVersions();
  const current = installed[branch];
  if (action === 'clearPrimary') {
    if (branch !== primaryBranch || current !== version) throw new Error('err.nodeChanged');
    updateDemoNodeVersions((state) => ({ ...state, primaryBranch: null }));
    return;
  }
  if (
    (action === 'install' && (current || version !== available)) ||
    (action === 'update' &&
      (!current || current !== previous || version !== available || version === current)) ||
    ((action === 'primary' || action === 'remove') && current !== version) ||
    (action === 'remove' && branch === primaryBranch)
  )
    throw new Error('err.nodeChanged');
  if (action === 'install' || action === 'update') await wait(450);
  if (action === 'update' && consoleVersions.nvm === previous) consoleVersions.nvm = version;
  if (action === 'primary') {
    demoSystem.node = { ...demoSystem.node, primary: false };
    demoHerd = { ...demoHerd, primary: false };
  }
  updateDemoNodeVersions((state) =>
    action === 'primary'
      ? { ...state, primaryBranch: branch }
      : { ...state, installed: { ...state.installed, [branch]: action === 'remove' ? undefined : version } },
  );
}

export async function getGlobalProjectEngines() {
  const engines = await getBrowserGlobalProjectEngines();
  const { installed, primaryBranch } = getDemoNodeVersions();
  const version = primaryBranch ? installed[primaryBranch] : undefined;
  return {
    ...engines,
    nodeEngine:
      demoSystem.node.primary || demoHerd.primary ? 'Node-system' : version ? nodeEngine(version) : '',
  };
}

export async function getProjectModuleOptions() {
  const options = await getBrowserProjectModuleOptions();
  const moduleStatuses = { ...options.moduleStatuses };
  const phpEngines = [...releaseServices.values()]
    .filter(({ kind }) => kind === 'runtime')
    .flatMap(({ name, status }) => {
      if (removedNames.has(name)) {
        delete moduleStatuses[name];
        return [];
      }
      moduleStatuses[name] = status;
      return [name];
    });
  const nodeEngines = Object.values(getDemoNodeVersions().installed)
    .filter((version) => version !== undefined)
    .map(nodeEngine)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const runtimeAddons: RuntimeAddon[] = [];
  if (demoPython.primary) runtimeAddons.push('python');
  if (demoGo.primary || demoGo.systemPrimary) runtimeAddons.push('go');
  if (demoRust.installed.length || demoRust.systemPrimary) runtimeAddons.push('rust');
  return { ...options, phpEngines, nodeEngines, moduleStatuses, runtimeAddons };
}

// Synthetic update data makes the complete release dialog reviewable without network or native writes.
export async function checkAppUpdate(): Promise<AppUpdate> {
  const [major, minor, patch] = APP_VERSION.split(/[.+-]/);
  return {
    version: `${major}.${minor}.${BigInt(patch) + 1n}`,
    notes: demoText('demo.releaseNotes'),
    publishedAt: '2026-11-17T10:00:00Z',
    size: 18600000,
    url: 'https://downloads.example/OSP_Control_preview.zip',
    sha256: '0'.repeat(64),
  };
}
export async function checkModuleUpdates(): Promise<ModuleUpdate[]> {
  return moduleReleases
    .filter(({ name }) => !removedNames.has(name))
    .map(({ name, installed, available }) => {
      const version = (releaseServices.get(name) ?? restoredServices.get(name))?.version ?? installed;
      const update = version === available ? null : available;
      return {
        name,
        installed: version,
        available: update,
        expected: update,
        error: null,
        recovery: false,
        requiresConfirmation: name === 'PocketBase' && update !== null,
      };
    });
}

const phpReleases = [
  { name: 'PHP-7.4', installed: '7.4.32', available: '7.4.33', status: 'stopped' },
  { name: 'PHP-8.0', installed: '8.0.29', available: '8.0.30', status: 'stopped' },
  { name: 'PHP-8.1', installed: '8.1.31', available: '8.1.32', status: 'stopped' },
  { name: 'PHP-8.2', installed: '8.2.26', available: '8.2.27', status: 'stopped' },
  { name: 'PHP-8.3', installed: '8.3.14', available: '8.3.15', status: 'running' },
  { name: 'PHP-8.4', installed: '8.4.0', available: '8.4.1', status: 'running' },
] as const;
const databaseReleases = [
  { name: 'MySQL-8.4', installed: '8.4.7', available: '8.4.8', port: 3306, status: 'running' },
  { name: 'MariaDB-11.4', installed: '11.4.9', available: '11.4.10', port: 3306, status: 'stopped' },
  { name: 'PostgreSQL-17', installed: '17.7', available: '17.8', port: 5432, status: 'running' },
  { name: 'MongoDB-8.0', installed: '8.0.17', available: '8.0.38', port: 27017, status: 'running' },
  { name: 'PocketBase', installed: '0.36.1', available: '0.42.3', port: 8090, status: 'running' },
] as const;
const serviceReleases = [
  ...phpReleases.map((release) => ({ ...release, port: 9000, kind: 'runtime' as const })),
  ...databaseReleases.map((release) => ({ ...release, kind: 'database' as const })),
];
const moduleReleases = [{ name: 'Apache', installed: '2.4.62', available: '2.4.63' }, ...serviceReleases];

const releaseServices = new Map<string, OsPanelService>(
  serviceReleases.map(({ name, installed, port, status, kind }) => [
    name,
    {
      name,
      version: installed,
      port: `:${port}`,
      connection: { host: name, port },
      status,
      kind,
      detail: `svc.detail.${kind}`,
      moduleActions: kind === 'runtime' ? { browser: false, shell: status === 'running' } : undefined,
      profile: 'default',
    },
  ]),
);

const previewRemovedService: OsPanelService = {
  name: 'Nginx',
  version: '1.28.0',
  port: ':80',
  connection: { host: 'Nginx', port: 80 },
  status: 'stopped',
  kind: 'web',
  detail: 'svc.detail.web',
  profile: 'default',
};
const previewArchiveId = 'demo-module-nginx';
const installablePhpReleases = new Map([
  ['PHP-8.6', '8.6.0'],
  ['PHP-8.5', '8.5.13'],
]);
const removedNames = new Set([previewRemovedService.name]);
const archivedServices = new Map([[previewArchiveId, previewRemovedService]]);
const restoredServices = new Map([[previewRemovedService.name, previewRemovedService]]);

export async function discoverOsPanel() {
  const [panel, projects, phpProfiles] = await Promise.all([
    discoverBrowserPanel(),
    listDemoProjects(),
    Promise.all(
      phpReleases.map(async ({ name }) => [name, (await listModuleProfiles(name)).active] as const),
    ),
  ]);
  const installed = [
    ...panel.services.filter(({ name }) => name !== 'MySQL' && name !== 'PHP'),
    ...releaseServices.values(),
  ];
  const services = new Map(installed.map((service) => [service.name, service]));
  for (const [name, service] of restoredServices) services.set(name, service);
  for (const [name, profile] of phpProfiles) {
    const service = services.get(name);
    if (service) services.set(name, { ...service, profile });
  }
  const removedModules = new Map<string, string>();
  for (const { id, subject, kind } of backups) {
    if (kind === 'module' && subject && removedNames.has(subject) && !removedModules.has(subject)) {
      removedModules.set(subject, id);
    }
  }
  return {
    ...panel,
    projects,
    services: [...services.values()].filter(({ name }) => !removedNames.has(name)),
    removedModules: [...removedModules].map(([name, backupId]) => ({ name, backupId })),
    installablePhpModules: [...installablePhpReleases.keys()].filter(
      (name) => !services.has(name) || removedNames.has(name),
    ),
  };
}

const demoMail: MailMessage[] = [
  {
    id: 'welcome',
    subject: 'Welcome to WordPress',
    projectDomain: 'wordpress.test',
    from: 'WordPress <welcome@wordpress.test>',
    to: ['reader@example.test'],
    cc: [],
    bcc: [],
    receivedAt: '2026-11-26T12:35:00Z',
    text: 'Welcome aboard!\n\nYour WordPress account is ready. You can now write your first post.',
    html: `<div style="max-width:440px;margin:24px auto;padding:28px;border:1px solid #d6ded4;border-radius:12px;font:16px/1.5 system-ui,sans-serif;color:#203527">
      <p style="margin:0;color:#507259;font-weight:700">WordPress</p>
      <h1 style="margin:12px 0;font-size:26px">Welcome aboard!</h1>
      <p>Your WordPress account is ready. You can now write your first post.</p>
      <span style="display:inline-block;background:#295d3f;color:white;padding:8px 16px;border-radius:6px">Open your dashboard</span>
    </div>`,
  },
  {
    id: 'order',
    subject: 'Order #1042 confirmed',
    projectDomain: 'laravel.test',
    from: 'Laravel Store <orders@laravel.test>',
    to: ['customer@example.test'],
    cc: [],
    bcc: [],
    receivedAt: '2026-11-26T11:42:00Z',
    text: 'Thanks for your order.\n\nOrder #1042\n1 × Trail notebook',
    html: '',
  },
  {
    id: 'build',
    subject: 'Preview build is ready',
    from: 'Build notifications <builds@vite.test>',
    to: ['developer@example.test'],
    cc: [],
    bcc: [],
    receivedAt: '2026-11-26T10:15:00Z',
    text: 'The preview build finished successfully. All 12 checks passed.',
    html: '',
  },
];

async function demoMailSource() {
  const { services } = await discoverOsPanel();
  return services.find(({ name, status }) => name === 'Mailpit' && status === 'running')?.name;
}

const unreadMailIds = new Set(demoMail.map(({ id }) => id));

export async function getMailUnreadCount(): Promise<number> {
  return (await demoMailSource()) ? unreadMailIds.size : 0;
}

export async function listMail(page: number, query: string, projectDomain = ''): Promise<MailInbox> {
  const source = await demoMailSource();
  if (!source) return { status: 'disabled' };
  const pageSize = 30;
  const search = query.toLowerCase();
  const matches = demoMail.filter(
    ({ subject, from, to, text, projectDomain: messageDomain }) =>
      (!projectDomain || projectDomain === messageDomain) &&
      [subject, from, ...to, text].some((value) => value.toLowerCase().includes(search)),
  );
  const messages = matches.slice(page * pageSize, (page + 1) * pageSize);
  return { status: 'ready', source, messages, pageSize, total: matches.length };
}

export async function readMail(source: string, id: string): Promise<MailMessage> {
  const message = demoMail.find((item) => item.id === id);
  if (!message || source !== (await demoMailSource())) throw new Error('err.mailMessageMissing');
  unreadMailIds.delete(id);
  return message;
}

export async function deleteMail(source: string, id: string): Promise<void> {
  if (source !== (await demoMailSource())) throw new Error('err.mailMessageMissing');
  const index = demoMail.findIndex((message) => message.id === id);
  if (index === -1) throw new Error('err.mailMessageMissing');
  demoMail.splice(index, 1);
  unreadMailIds.delete(id);
}

export const fetchOverviewMetrics: typeof fetchBrowserMetrics = async () => {
  const [metrics, { projects, services }] = await Promise.all([fetchBrowserMetrics(), discoverOsPanel()]);
  const checkedPorts = services.filter(
    ({ port, status }) => /^:\d+$/.test(port) && (status === 'running' || status === 'warning'),
  );
  const openPorts: ModulePort[] = [];
  const unavailablePorts: ModulePort[] = [];
  for (const { name, port, status, kind, connection } of checkedPorts) {
    const results = status === 'running' ? openPorts : unavailablePorts;
    const address =
      kind === 'runtime' && connection ? `${connection.host}:${connection.port}` : `127.0.0.1${port}`;
    results.push({ module: name, address });
  }
  return {
    ...metrics,
    projectsTotal: projects.length,
    servicesTotal: services.length,
    servicesRunning: services.filter(({ status }) => status === 'running').length,
    portsOpen: openPorts.length,
    portsTotal: checkedPorts.length,
    portProblems: unavailablePorts.length,
    openPorts,
    unavailablePorts,
  };
};

export const fetchModuleRamHistory: typeof fetchBrowserRamHistory = async (installation, after) => {
  if (!installation) return { reset: true, samples: [] };
  const interval = 15_000;
  const last = Math.floor(Date.now() / interval);
  const known = after === null ? null : after / interval;
  const reset = known === null || known < last - 240 || known > last;
  const first = reset || known === null ? last - 240 : known + 1;
  const samples = Array.from({ length: last - first + 1 }, (_, index) => {
    const step = first + index;
    const phase = step % 240;
    const baseline = phase < 48 ? 440 : phase < 119 ? 730 : phase < 166 ? 1050 : phase < 203 ? 630 : 850;
    const spike = Math.max(0, 1 - Math.abs(phase - 151) / 12) * 210;
    const variation = 20 * Math.sin(step * 0.6) + 10 * Math.cos(step * 1.7);
    const bytes = Math.round((baseline + spike + variation) * 2 ** 20);
    const database = Math.round(bytes * (0.36 + spike / 1000));
    const php = Math.round(bytes * (0.31 - spike / 1400));
    const apache = Math.round(bytes * 0.13);
    const cpuPercent = Math.max(0, 1 + baseline / 240 + spike / 9 + 1.8 * Math.sin(step * 0.3));
    const dbCpu = cpuPercent * (0.32 + spike / 1000);
    const phpCpu = cpuPercent * (0.39 - spike / 1200);
    const apacheCpu = cpuPercent * 0.15;
    const addonRam = [
      { name: 'Python', bytes: Math.round((82 + 10 * Math.sin(step * 0.21)) * 2 ** 20) },
      { name: 'Go', bytes: Math.round((38 + spike / 6) * 2 ** 20) },
      { name: 'Rust', bytes: Math.round((96 + spike) * 2 ** 20) },
    ];
    const addonCpu = [
      { name: 'Python', percent: 0.45 + 0.3 * Math.sin(step * 0.3) },
      { name: 'Go', percent: 0.15 + spike / 160 },
      { name: 'Rust', percent: 0.1 + spike / 35 },
    ];
    return {
      timestamp: step * interval,
      modules: {
        bytes,
        cpuPercent,
        cpuByName: [
          { name: 'MySQL-8.4', percent: dbCpu },
          { name: 'PHP-8.3', percent: phpCpu },
          { name: 'Apache', percent: apacheCpu },
          { name: 'PostgreSQL-17', percent: cpuPercent - dbCpu - phpCpu - apacheCpu },
        ],
        ramByName: [
          { name: 'MySQL-8.4', bytes: database },
          { name: 'PHP-8.3', bytes: php },
          { name: 'Apache', bytes: apache },
          { name: 'PostgreSQL-17', bytes: bytes - database - php - apache },
        ],
      },
      addons: {
        bytes: addonRam.reduce((total, entry) => total + entry.bytes, 0),
        cpuPercent: addonCpu.reduce((total, entry) => total + entry.percent, 0),
        ramByName: addonRam,
        cpuByName: addonCpu,
      },
    };
  });
  return { reset, samples };
};

export const getProjectSettings: typeof getBrowserProjectSettings = async (domain) => {
  const project = (await getDemoProjects()).find((item) => item.domain === domain);
  if (!project) return getBrowserProjectSettings(domain);

  const content = await readProjectFile(project, 'project.ini');
  const values = projectDomains(content, domain).find((item) => item.domain === domain)?.values;
  return {
    domain,
    fileExists: content !== null,
    httpEngine: values?.http_engine ?? 'auto',
    phpEngine: values?.php_engine ?? '',
    nodeEngine: values?.node_engine ?? '',
    tlsEnabled: values?.tls_enabled === 'on' ? 'on' : values?.tls_enabled === 'off' ? 'off' : 'auto',
  };
};

export async function refreshService(name: string, action: 'start' | 'stop' | 'restart') {
  const service = releaseServices.get(name);
  if (!service) {
    const restored = restoredServices.get(name);
    const next: OsPanelService = restored
      ? { ...restored, status: action === 'stop' ? 'stopped' : 'running' }
      : await refreshBrowserService(name, action);
    restoredServices.set(name, next);
    return next;
  }
  const status = action === 'stop' ? 'stopped' : 'running';
  const next: OsPanelService = {
    ...service,
    status,
    profile: service.kind === 'runtime' ? (await listModuleProfiles(name)).active : service.profile,
    moduleActions:
      service.kind === 'runtime' ? { browser: false, shell: status === 'running' } : service.moduleActions,
  };
  releaseServices.set(name, next);
  return next;
}

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

export async function installPhpModule(
  name: string,
  _customPath: string | null,
  onProgress: (progress: ModuleUpdateProgress) => void,
) {
  const version = installablePhpReleases.get(name);
  if (!version) throw new Error('err.updateUnsupported');
  const total = 39_660_643;
  for (let step = 0; step <= 8; step++) {
    onProgress({ phase: 'download', received: Math.floor((step * total) / 8), total });
    await wait(300);
  }
  onProgress({ phase: 'install' });
  await wait(700);
  removedNames.delete(name);
  releaseServices.set(name, {
    name,
    version,
    port: ':9000',
    status: 'stopped',
    kind: 'runtime',
    detail: 'svc.detail.runtime',
    profile: 'default',
  });
  return version;
}

export async function installModuleUpdate(
  name: string,
  expected: string,
  _customPath: string | null,
  onProgress: (progress: ModuleUpdateProgress) => void,
  confirmedFrom?: string,
) {
  const release = moduleReleases.find((release) => release.name === name && release.available === expected);
  const service = (await discoverOsPanel()).services.find((service) => service.name === name);
  if (!service || !release) throw new Error('err.updateUnsupported');
  if (name === 'PocketBase' && confirmedFrom !== service.version) {
    throw new Error('err.updateConfirmationRequired');
  }
  const chunk = 4_000_000;
  const total = 6 * chunk;
  onProgress({ phase: 'download', received: 0, total });
  for (let received = chunk; received <= total; received += chunk) {
    await wait(350);
    onProgress({ phase: 'download', received, total });
  }
  await wait(350);
  onProgress({ phase: 'backup' });
  await wait(450);
  onProgress({ phase: 'install' });
  await wait(700);
  onProgress({ phase: 'verify' });
  await wait(450);

  const services = releaseServices.has(name) ? releaseServices : restoredServices;
  services.set(name, { ...(services.get(name) ?? service), version: release.available });
  return release.available;
}

let backups: BackupEntry[] = [
  {
    id: previewArchiveId,
    kind: 'module',
    subject: previewRemovedService.name,
    createdAt: 1768471300,
    sizeBytes: 22000000,
    files: 32,
  },
  {
    id: 'demo-config.zip',
    kind: 'config',
    subject: null,
    createdAt: 1768471200,
    sizeBytes: 124000,
    files: 8,
  },
  {
    id: 'demo-database.sql',
    kind: 'db',
    subject: 'MySQL-8.4',
    createdAt: 1768471000,
    sizeBytes: 2400000,
    files: 1,
  },
  {
    id: 'demo-project.zip',
    kind: 'project',
    subject: 'laravel.test',
    createdAt: 1768470800,
    sizeBytes: 18600000,
    files: 64,
  },
  { id: 'demo-menu.dat', kind: 'menu', subject: null, createdAt: 1768470600, sizeBytes: 8200, files: 1 },
];
export async function listBackups(): Promise<BackupEntry[]> {
  return structuredClone(backups);
}
async function addBackup(
  kind: BackupKind,
  subject: string | null = null,
  profile?: string,
): Promise<BackupEntry> {
  const entry = {
    id: `demo-${crypto.randomUUID()}`,
    kind,
    subject,
    profile,
    createdAt: Math.floor(Date.now() / 1000),
    sizeBytes: 24000,
    files: profile ? 6 : 1,
  };
  backups = [entry, ...backups];
  return entry;
}
export const createBackup = () => addBackup('config');
export const createMenuBackup = () => addBackup('menu');
export const createDbBackup = (module: string) =>
  addBackup(
    'db',
    module,
    module === 'PocketBase' || module.startsWith('MongoDB-')
      ? (releaseServices.get(module)?.profile ?? undefined)
      : undefined,
  );
export const createProjectBackup = (domain: string) => addBackup('project', domain);
export async function createAllProjectBackups(): Promise<BackupEntry[]> {
  const folders = new Map((await listDemoProjects()).map(({ path, domain }) => [path, domain]));
  return Promise.all(Array.from(folders.values(), createProjectBackup));
}
export const deleteProject: typeof deleteBrowserProject = async (domain) => {
  const canonical = normalizeProjectDomain(domain);
  if (!canonical) throw new Error('err.invalidDomain');
  deletedDemoProjects.add(canonical);
  addedDemoProjects.delete(canonical);
  return {};
};
export async function deleteBackup(id: string) {
  backups = backups.filter((entry) => entry.id !== id);
  archivedServices.delete(id);
}

export async function removeModule(name: string) {
  const service = (await discoverOsPanel()).services.find((service) => service.name === name);
  if (!service) throw new Error('err.serviceNotFound');
  if (service.status !== 'stopped') throw new Error('err.moduleRemoveRunning');
  const { id } = await addBackup('module', name);
  archivedServices.set(id, service);
  removedNames.add(name);
}

export async function restoreModule(id: string) {
  const service = archivedServices.get(id);
  if (!service) throw new Error('err.invalidBackupId');
  if (!removedNames.delete(service.name)) throw new Error('err.moduleRestoreFailed');
  if (releaseServices.has(service.name)) releaseServices.set(service.name, service);
  else restoredServices.set(service.name, service);
}

// Restoration remains an in-memory preview, including the automatic safety backup.
export async function restoreBackup() {
  await addBackup('config');
}
export async function restoreMenuBackup() {
  await addBackup('menu');
}
export async function restoreDbBackup(id: string) {
  const backup = backups.find((entry) => entry.id === id && entry.kind === 'db');
  if (!backup) throw new Error('err.invalidBackupId');
  await addBackup('db', backup.subject, backup.profile);
}
export async function restoreProjectBackup() {
  await addBackup('project', 'laravel.test');
}
