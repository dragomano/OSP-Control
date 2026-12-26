import type { HostsDocument, HostsSaveResult } from './hosts';
import type { OsPanelMenuDocument, OsPanelMenuItem, OsPanelMenuSaveResult } from './menu';
import type { ModuleProfiles, ProfileDocument, ProfileSave } from './moduleProfiles';
import type {
  NodePackageManager,
  NodePackageManagerAction,
  NodePackageManagerDetails,
  NodePackageManagerRelease,
} from './nodePackageManagers';
import type { DockerExportOptions, DockerExportPreview } from './projectDocker';
import { normalizeProjectDomain } from './projectDomain';
import { matchesProjectSearch, type ProjectTags, tagsForProject } from './projectTags';
import {
  BUILTIN_STARTERS,
  customScaffoldPreset,
  type ExampleTool,
  type ProjectTemplateId,
  projectTemplate,
  type RuntimeAddon,
  starterLanguage,
  starterTemplate,
  starterText,
} from './projectTemplates';
import {
  isProjectEnvironmentFile,
  type ProjectFileSave,
  type ProjectLogTarget,
  type ProjectWebSettings,
  type ProjectWorkspace,
  projectDomains,
  projectLogSource,
  projectOpeningUrl,
  type WorkspaceDatabase,
  type WorkspaceExampleInstaller,
} from './projectWorkspace';
import { browserStorage, flushSettings, settingsFailure, settingsStorage } from './settingsStorage';
import { trackWindowOperation } from './windowIdle';

export type ServiceStatus = 'running' | 'stopped' | 'warning' | 'unknown';
export type ModuleConnection = { host: string; port: number };
export type ProjectModuleStatuses = Record<string, ServiceStatus>;
export type DocumentationLinks = { english: string | null; russian: string | null };
export type DocumentationTopic =
  'installation' | 'sysprep' | 'vpn' | 'ssl' | 'projectsCli' | 'modules' | 'xdebug';

export type OsPanelService = {
  name: string;
  version: string;
  port: string;
  profile?: string | null;
  connection?: ModuleConnection;
  moduleActions?: { browser: boolean; shell: boolean };
  moduleDocs?: DocumentationLinks;
  status: ServiceStatus;
  detail: string;
  kind:
    | 'web'
    | 'runtime'
    | 'database'
    | 'cache'
    | 'dns'
    | 'profiler'
    | 'mail'
    | 'broker'
    | 'transfer'
    | 'security'
    | 'module';
};

export type OsPanelProject = {
  domain: string;
  path: string;
  php: string;
  type: string;
  ssl: boolean;
  // Raw per-project TLS state: 'on' | 'off' | 'auto'. 'auto' follows the panel's
  // global default, so the site may still be reachable over https.
  tls?: 'on' | 'off' | 'auto';
};

export type ProjectActivity = {
  domain: string;
  // Unix seconds, matching the other filesystem timestamps from Rust.
  modifiedAt: number | null;
  lastFile: string | null;
  status: 'ready' | 'partial' | 'empty' | 'unavailable';
};

export async function getProjectActivity(domains: string[]): Promise<ProjectActivity[]> {
  if (isTauri()) return invoke<ProjectActivity[]>('project_activity', { domains, ...customPathArgs() });
  const now = new Date();
  const times = [
    Math.floor(now.getTime() / 1000) - 12 * 60,
    Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 18, 10).getTime() / 1000),
    Math.floor(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6, 9, 24).getTime() / 1000),
  ];
  const files = ['resources/views/catalog.blade.php', 'index.html', 'src/routes.php'];
  return domains.map((domain) => {
    const index = mockSnapshot.projects?.findIndex((project) => project.domain === domain) ?? -1;
    return {
      domain,
      modifiedAt: index >= 0 ? times[index] : null,
      lastFile: index >= 0 ? files[index] : null,
      status: index >= 0 ? 'ready' : 'unavailable',
    };
  });
}

export function filterProjects(
  projects: OsPanelProject[],
  query: string,
  tags: ProjectTags = {},
): OsPanelProject[] {
  if (!query.trim()) return projects;
  return projects.filter((project) =>
    matchesProjectSearch(project, query, tagsForProject(tags, project.domain)),
  );
}

export function isEngineUnset(value: string): boolean {
  return /^[-—–\s]+$/.test(value);
}

export type OsPanelSnapshot = {
  detected: boolean;
  // The panel's HTTP API responds (the panel is running); detected is only the fact that an installation exists.
  panelRunning: boolean;
  version: string | null;
  path: string | null;
  checkedAt: string;
  services: OsPanelService[];
  removedModules?: RemovedModule[];
  installablePhpModules?: string[];
  projects?: OsPanelProject[];
  source: 'tauri' | 'mock';
};

export type RemovedModule = { name: string; backupId: string };

// Overview page metrics; zeros mean "no data" (the panel is off).
export type OverviewMetrics = {
  servicesRunning: number;
  servicesTotal: number;
  projectsTotal: number;
  ramBytes: number;
  portsOpen: number;
  portsTotal: number;
  portProblems: number;
  openPorts: ModulePort[];
  unavailablePorts: ModulePort[];
};

export type ModulePort = { module: string; address: string };

export type ProcessResourceUsage = {
  bytes: number | null;
  ramByName: { name: string; bytes: number }[];
  cpuPercent: number | null;
  cpuByName: { name: string; percent: number }[];
};

export type ModuleRamSample = {
  timestamp: number;
  modules: ProcessResourceUsage;
  addons: ProcessResourceUsage;
};

export type RamHistoryUpdate = { reset: boolean; samples: ModuleRamSample[] };

const mockSnapshot: OsPanelSnapshot = {
  detected: true,
  panelRunning: true,
  version: 'v6.5.1',
  path: 'C:\\OSPanel',
  checkedAt: new Date().toISOString(),
  source: 'mock',
  services: [
    // detail — translation keys (svc.detail.*), localized in the frontend via t().
    {
      name: 'Apache',
      version: '2.4.62',
      port: ':80',
      connection: { host: 'Apache', port: 80 },
      status: 'running',
      detail: 'svc.detail.web',
      kind: 'web',
    },
    {
      name: 'PHP',
      moduleActions: { browser: false, shell: true },
      moduleDocs: { english: 'https://php.example/manual/en/', russian: 'https://php.example/manual/ru/' },
      version: '8.3.14',
      port: ':9000',
      status: 'running',
      detail: 'svc.detail.runtime',
      kind: 'runtime',
    },
    {
      name: 'MySQL',
      moduleActions: { browser: false, shell: true },
      version: '8.0.40',
      port: ':3306',
      connection: { host: 'MySQL', port: 3306 },
      status: 'running',
      detail: 'svc.detail.database',
      kind: 'database',
    },
    {
      name: 'Redis',
      version: '7.2.6',
      port: ':6379',
      connection: { host: 'Redis', port: 6379 },
      status: 'warning',
      detail: 'svc.detail.cache',
      kind: 'cache',
    },
    {
      name: 'Bind',
      version: '9.17.15',
      port: ':53',
      connection: { host: 'localhost', port: 53 },
      status: 'stopped',
      detail: 'svc.detail.dns',
      kind: 'dns',
    },
    {
      name: 'Blackfire',
      version: '2.30.1',
      port: ':8307',
      connection: { host: 'localhost', port: 8307 },
      status: 'stopped',
      detail: 'svc.detail.profiler',
      kind: 'profiler',
    },
    {
      name: 'Mailpit',
      moduleActions: { browser: true, shell: false },
      version: '1.28.4',
      port: ':25',
      connection: { host: 'localhost', port: 25 },
      status: 'running',
      detail: 'svc.detail.mail',
      kind: 'mail',
    },
  ],
  // Demo projects for the browser mode only (in the desktop app the list comes from the panel).
  projects: [
    { domain: 'my-shop.test', path: 'C:\\OSPanel\\domains\\my-shop', php: '8.3', type: 'Laravel', ssl: true },
    { domain: 'landing.test', path: 'C:\\OSPanel\\domains\\landing', php: '8.2', type: 'Static', ssl: false },
    { domain: 'api.test', path: 'C:\\OSPanel\\domains\\api', php: '8.3', type: 'Node + PHP', ssl: true },
  ],
};

type TauriWindow = Window & { __TAURI_INTERNALS__?: unknown };
const isTauri = () => Boolean((window as TauriWindow).__TAURI_INTERNALS__);

// Rust returns errors as a { code, params } structure — we turn it into an Error
// whose message is an err.* key and whose params later go into t() (see errorText in i18n.ts).
type CommandRejection = { code: string; params?: Record<string, string> };

const isCommandRejection = (value: unknown): value is CommandRejection =>
  typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string';

function commandError(rejection: unknown): Error & { params?: Record<string, string> } {
  if (isCommandRejection(rejection)) {
    return Object.assign(new Error(rejection.code), { params: rejection.params });
  }

  return rejection instanceof Error ? rejection : new Error(String(rejection));
}

async function invokeNative<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const module = await import('@tauri-apps/api/core');
  try {
    return await module.invoke<T>(command, args);
  } catch (error) {
    throw commandError(error);
  }
}

function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return trackWindowOperation(() => invokeNative<T>(command, args));
}

export async function pickOsPanelDirectory(currentPath?: string, title?: string): Promise<string | null> {
  if (isTauri()) {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selected = await trackWindowOperation(() =>
      open({
        directory: true,
        multiple: false,
        title,
        defaultPath: currentPath || undefined,
      }),
    );

    return typeof selected === 'string' ? selected : null;
  }

  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.webkitdirectory = true;
    input.multiple = false;
    input.onchange = () => {
      const file = input.files?.[0];
      resolve(file ? file.webkitRelativePath.split('/')[0] : null);
    };
    input.addEventListener('cancel', () => resolve(null), { once: true });
    input.click();
  });
}

export async function pickDockerComposeFile(title: string): Promise<string | null> {
  if (!isTauri()) return null;
  const { open } = await import('@tauri-apps/plugin-dialog');
  return trackWindowOperation(() => open({ title, directory: false, multiple: false }));
}

export function isDesktopApp() {
  return isTauri();
}

export type WindowBackdrop = 'solid' | 'mica' | 'acrylic';

export async function setWindowBackdrop(backdrop: WindowBackdrop, dark: boolean): Promise<boolean> {
  if (!isTauri()) return true;
  try {
    // The preference is saved separately and can be reapplied when the window is recreated.
    await invokeNative('set_window_backdrop', { backdrop, dark });
    return true;
  } catch {
    return false;
  }
}

export async function listMonospaceFonts(): Promise<string[]> {
  return isTauri() ? invoke('list_monospace_fonts') : [];
}

let demoHosts: HostsDocument = {
  path: 'C:\\Windows\\System32\\drivers\\etc\\hosts',
  content: '# Windows hosts\n127.0.0.1 localhost\n::1 localhost\n',
  revision: 'browser-initial',
  encoding: 'UTF-8',
};

export async function readHosts(): Promise<HostsDocument> {
  return isTauri() ? invoke<HostsDocument>('read_hosts') : { ...demoHosts };
}

export async function writeHosts(content: string, expectedRevision: string): Promise<HostsSaveResult> {
  if (isTauri()) return invoke<HostsSaveResult>('write_hosts', { content, expectedRevision });
  if (expectedRevision !== demoHosts.revision) throw new Error('err.hostsConflict');
  demoHosts = { ...demoHosts, content, revision: crypto.randomUUID() };
  return { document: { ...demoHosts }, backupPath: null, dnsFlushed: true };
}

export async function flushHostsDns(): Promise<void> {
  if (isTauri()) await invoke('flush_hosts_dns');
}

export async function validateOsPanelPath(path: string): Promise<void> {
  if (isTauri()) return invoke('validate_ospanel_path', { customPath: path });
  // The browser preview has a single simulated installation and no filesystem access.
  if (path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() !== mockSnapshot.path?.toLowerCase()) {
    throw new Error('err.invalidOsPanelPath');
  }
}

export function persistOsPanelPath(path: string) {
  settingsStorage.setItem('ospanel.path', path);
}

// Custom installation path from the settings: passed to every command that resolves
// the OSPanel root (the Rust side validates it itself — resolve_installation).
const customPathArgs = () => ({ customPath: settingsStorage.getItem('ospanel.path') });

const browserMenu = (): OsPanelMenuItem[] => [
  {
    id: 'editor',
    fields: { caption: 'Visual Studio Code', category: 'Development', command: 'code.exe', icon: 'code' },
  },
  {
    id: 'terminal',
    fields: {
      caption: '{lang_open_in_console}',
      category: 'Development',
      command: 'wt.exe',
      icon: 'terminal',
    },
  },
  {
    id: 'database',
    fields: { caption: 'HeidiSQL', category: 'Database', command: 'heidisql.exe', icon: 'database' },
  },
  {
    id: 'project',
    fields: {
      caption: '{lang_open_in_explorer}',
      category: 'projects',
      command: 'explorer.exe "{project_root}"',
      icon: 'folder-closed',
      work_directory: '{project_root}',
    },
  },
  { id: 'options', fields: { caption: '{lang_options}', command: 'command_open_options', icon: 'tools' } },
];

function browserMenuDocument(): OsPanelMenuDocument {
  const content = browserStorage().getItem('ospanel.demoMenu');
  try {
    const stored = content ? (JSON.parse(content) as OsPanelMenuDocument) : null;
    if (stored && Array.isArray(stored.items) && typeof stored.revision === 'string') return stored;
  } catch {
    /* Ignore a broken browser-only draft. */
  }
  return { items: browserMenu(), revision: 'browser-initial' };
}

export async function readMenu(installationPath?: string | null): Promise<OsPanelMenuDocument> {
  return isTauri()
    ? invoke<OsPanelMenuDocument>(
        'read_menu',
        installationPath ? { customPath: installationPath } : customPathArgs(),
      )
    : browserMenuDocument();
}

export async function writeMenu(
  items: OsPanelMenuItem[],
  expectedRevision: string,
  installationPath?: string | null,
): Promise<OsPanelMenuSaveResult> {
  if (isTauri())
    return invoke<OsPanelMenuSaveResult>('write_menu', {
      items,
      expectedRevision,
      ...(installationPath ? { customPath: installationPath } : customPathArgs()),
    });
  if (browserMenuDocument().revision !== expectedRevision) throw new Error('err.menuConflict');
  const document = { items, revision: crypto.randomUUID() };
  browserStorage().setItem('ospanel.demoMenu', JSON.stringify(document));
  return { document, backupPath: null };
}

export async function discoverOsPanel(): Promise<OsPanelSnapshot> {
  const customPath = settingsStorage.getItem('ospanel.path');

  if (!isTauri()) {
    return {
      ...mockSnapshot,
      services: mockSnapshot.services.map((service) => ({
        ...service,
        profile: demoActiveProfiles.get(service.name) ?? 'default',
      })),
      path: customPath ?? mockSnapshot.path,
      checkedAt: new Date().toISOString(),
    };
  }

  return invoke<OsPanelSnapshot>('discover_ospanel', { customPath });
}

// Live panel status for the sidebar card: whether its HTTP API responds.
// A lightweight request without a full snapshot — suitable for periodic polling.
export async function panelOnline(): Promise<boolean> {
  if (!isTauri()) return mockSnapshot.panelRunning;

  return invoke<boolean>('panel_online', customPathArgs());
}

export type MailSummary = {
  id: string;
  subject: string;
  from: string;
  to: string[];
  receivedAt: string;
  projectDomain?: string;
};

export type MailMessage = MailSummary & { cc: string[]; bcc: string[]; html: string; text: string };

export type MailInbox =
  | { status: 'disabled' }
  | { status: 'ready'; source: string; messages: MailSummary[]; total: number; pageSize: number };

export async function listMail(page: number, query: string, projectDomain = ''): Promise<MailInbox> {
  if (!isTauri()) return { status: 'disabled' };
  return invoke<MailInbox>('list_mail', {
    ...customPathArgs(),
    page,
    query,
    projectDomain: projectDomain || null,
  });
}

export async function getMailUnreadCount(installation: string): Promise<number> {
  if (!isTauri()) return 0;
  return invoke<number>('mail_unread_count', { customPath: installation });
}

export async function readMail(source: string, id: string): Promise<MailMessage> {
  if (!isTauri()) throw new Error('err.mailMessageMissing');
  return invoke<MailMessage>('read_mail', { ...customPathArgs(), source, id });
}

export async function deleteMail(source: string, id: string): Promise<void> {
  if (!isTauri()) throw new Error('err.mailMessageMissing');
  await invoke('delete_mail', { ...customPathArgs(), source, id });
}

export async function refreshService(
  name: string,
  action: 'start' | 'stop' | 'restart',
): Promise<OsPanelService> {
  if (!isTauri()) {
    const service = mockSnapshot.services.find((item) => item.name === name);

    if (!service) throw new Error('err.serviceNotFound');

    return {
      ...service,
      profile: demoActiveProfiles.get(name) ?? 'default',
      status: action === 'stop' ? 'stopped' : 'running',
      moduleActions: action === 'stop' ? { browser: false, shell: false } : service.moduleActions,
    };
  }

  return invoke<OsPanelService>('service_action', { name, action, ...customPathArgs() });
}

export type PhpComponent = 'composer' | 'xdebug' | 'imagick' | 'apcu' | 'pcov';
export type PhpComponentUpdateProgress = {
  phase: 'preparing' | 'download' | 'stopping' | 'install' | 'starting' | 'rollback';
  received?: number;
  total?: number;
};
export type PhpComponents = {
  profile: string;
  running: boolean;
  items: { id: PhpComponent; version: string | null; present: boolean }[];
};

export async function listPhpComponents(name: string): Promise<PhpComponents> {
  return invoke('list_php_components', { name, ...customPathArgs() });
}

export async function checkPhpComponentUpdate(
  name: string,
  component: PhpComponent,
  profile: string,
): Promise<string | null> {
  return invoke('check_php_component_update', { name, component, profile, ...customPathArgs() });
}

export async function updatePhpComponent(
  name: string,
  component: PhpComponent,
  profile: string,
  onProgress: (progress: PhpComponentUpdateProgress) => void,
  install = false,
): Promise<string | null> {
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<PhpComponentUpdateProgress>();
  channel.onmessage = onProgress;
  return invoke('update_php_component', {
    name,
    component,
    profile,
    install,
    ...customPathArgs(),
    onProgress: channel,
  });
}

export type ModuleUpdate = {
  name: string;
  installed: string;
  available: string | null;
  expected: string | null;
  error: string | null;
  errorParams?: Record<string, string>;
  recovery: boolean;
  resume?: boolean;
  requiresConfirmation?: boolean;
};
export type AppUpdate = {
  version: string;
  notes: string;
  publishedAt: string;
  size: number;
  url: string;
  sha256: string;
};
export type AppUpdateProgress = {
  phase: 'prepare' | 'download' | 'verify' | 'restart';
  received: number;
  total: number;
};
export async function checkAppUpdate(): Promise<AppUpdate | null> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('check_app_update');
}
export async function appUpdateStartup(): Promise<string | null> {
  if (!isTauri()) return null;
  return invoke('app_update_startup');
}
export async function installAppUpdate(
  expected: string,
  onProgress: (progress: AppUpdateProgress) => void,
): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<AppUpdateProgress>();
  channel.onmessage = onProgress;
  return invoke('install_app_update', { expected, onProgress: channel });
}

export async function checkModuleUpdates(force = true): Promise<ModuleUpdate[]> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('check_module_updates', { ...customPathArgs(), force });
}
export type ModuleUpdateProgress = {
  phase: 'preparing' | 'download' | 'stopping' | 'backup' | 'install' | 'verify' | 'rollback';
  received?: number;
  total?: number;
  actualVersion?: string;
  declaredVersion?: string;
};
export async function installModuleUpdate(
  name: string,
  expected: string,
  customPath: string | null,
  onProgress: (progress: ModuleUpdateProgress) => void,
  confirmedFrom?: string,
): Promise<string> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<ModuleUpdateProgress>();
  channel.onmessage = onProgress;
  return invoke('install_module_update', { name, expected, customPath, confirmedFrom, onProgress: channel });
}
export async function recoverModuleUpdate(name: string, customPath: string | null): Promise<string> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('recover_module_update', { name, customPath });
}

export async function installPhpModule(
  name: string,
  customPath: string | null,
  onProgress: (progress: ModuleUpdateProgress) => void,
): Promise<string> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<ModuleUpdateProgress>();
  channel.onmessage = onProgress;
  return invoke('install_php_module', { name, customPath, onProgress: channel });
}

export async function fetchOverviewMetrics(): Promise<OverviewMetrics> {
  if (!isTauri()) {
    const running = mockSnapshot.services.filter((item) => item.status === 'running');
    const openPorts = running
      .filter(({ port }) => /^:\d+$/.test(port))
      .map(({ name, port }) => ({ module: name, address: `127.0.0.1${port}` }));

    return {
      servicesRunning: running.length,
      servicesTotal: mockSnapshot.services.length,
      projectsTotal: 3,
      ramBytes: 1_280_000_000,
      portsOpen: openPorts.length,
      portsTotal: openPorts.length,
      portProblems: 0,
      openPorts,
      unavailablePorts: [],
    };
  }

  return invoke<OverviewMetrics>('overview_metrics', customPathArgs());
}

export async function fetchModuleRamHistory(
  installationPath: string | null,
  after: number | null,
): Promise<RamHistoryUpdate> {
  return isTauri()
    ? invoke<RamHistoryUpdate>('module_ram_history', { installationPath, after })
    : { reset: true, samples: [] };
}

export function openDocumentation(
  lang: string,
  title: string,
  version?: string | null,
  topic?: DocumentationTopic,
) {
  return invoke<boolean>('open_documentation', { lang, title, version, topic });
}

export async function openInBrowser(url: string): Promise<void> {
  if (isTauri()) {
    await invoke('open_in_browser', { url });
    return;
  }

  if (!/^https?:\/\//i.test(url)) throw new Error('err.urlProtocolOnly');
  const popup = window.open(url, '_blank', 'noopener');

  if (popup === null) throw new Error('err.popupBlocked');
}

export async function openProjectInBrowser(project: OsPanelProject): Promise<void> {
  const [content, global] = isTauri()
    ? await Promise.all([
        readProjectFile(project, 'project.ini'),
        getGlobalProjectEngines().catch(() => null),
      ])
    : [demoProjectFiles.get(`${project.path}/project.ini`) ?? null, null];
  const values = projectDomains(content, project.domain).find(
    ({ domain }) => domain === project.domain,
  )?.values;
  await openInBrowser(projectOpeningUrl(project.domain, values ?? {}, project.ssl, global?.webDefaults));
}

export async function openProjectFolder(path: string): Promise<void> {
  if (isTauri()) {
    await invoke('open_folder', { path, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function openProjectConsole(domain: string): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('open_project_console', { domain, ...customPathArgs() });
}

export type ModuleOpenAction = 'console' | 'explorer' | 'browser' | 'shell';

export type ConsolePhp = {
  configured: boolean;
  selected: string | null;
  active: string | null;
  conflict: { path: string; revision: string | null } | null;
};

export async function getConsolePhp(installationPath?: string): Promise<ConsolePhp> {
  return invoke('get_console_php', { customPath: installationPath || customPathArgs().customPath });
}

export async function setConsolePhp(name: string | null): Promise<ConsolePhp> {
  return invoke('set_console_php', { name, ...customPathArgs() });
}

export async function clearConsolePhpConflict(revision: string): Promise<ConsolePhp> {
  return invoke('clear_console_php_conflict', { revision, ...customPathArgs() });
}

export async function openModule(name: string, action: ModuleOpenAction): Promise<void> {
  if (isTauri()) {
    await invoke('open_module', { name, action, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function openFileExternally(path: string): Promise<void> {
  if (isTauri()) {
    await invoke('open_file', { path, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function openProjectActivityFile(domain: string, file: string): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('open_project_activity_file', { domain, file, ...customPathArgs() });
}

// Opens the backups/ folder with dumps; the command validates the path itself (within_installation).
export async function openBackupsFolder(): Promise<void> {
  if (isTauri()) {
    await invoke('open_backups_folder', customPathArgs());
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function openPanelFolder(): Promise<void> {
  if (isTauri()) {
    await invoke('open_panel_folder', customPathArgs());
    return;
  }

  throw new Error('err.desktopOnly');
}

export type LogSource = {
  name: string;
  label: string;
  domain: boolean;
  projectPath?: string;
  php?: { domain: string; folder: string; files: string[] };
};
const demoPhpLog = 'project-php/php.test/php.test/public/.user.ini|php-errors.log';
// Module, database and project backups name their subject.
export type BackupKind = 'config' | 'db' | 'project' | 'menu' | 'module';
export type BackupEntry = {
  id: string;
  createdAt: number;
  sizeBytes: number;
  files: number;
  kind: BackupKind;
  subject: string | null;
  profile?: string;
  damaged?: boolean;
};

export async function listLogSources(): Promise<LogSource[]> {
  if (isTauri()) return invoke<LogSource[]>('list_log_sources', customPathArgs());

  return [
    { name: 'general.log', label: 'general.log', domain: false },
    { name: 'Apache.log', label: 'Apache.log', domain: false },
    { name: 'domains/example.test_error.log', label: 'example.test error', domain: true },
    {
      name: demoPhpLog,
      label: 'php.test php-errors.log',
      domain: true,
      projectPath: 'home/php.test/php-errors.log',
      php: { domain: 'php.test', folder: 'php.test', files: ['public/.user.ini'] },
    },
  ];
}

export async function findProjectLogSource(
  project: OsPanelProject,
  target: ProjectLogTarget,
): Promise<LogSource | null> {
  if (isTauri()) {
    return invoke<LogSource | null>('find_project_log_source', {
      ...customPathArgs(),
      baseDir: project.path,
      target,
    });
  }
  return projectLogSource(await listLogSources(), project.path, target) ?? null;
}

export async function fetchLogTail(source: string, maxLines = 300): Promise<string[]> {
  if (isTauri()) return invoke<string[]>('read_log_tail', { source, maxLines, ...customPathArgs() });

  if (source === demoPhpLog) {
    return [
      '[05-Oct-2026 12:41:57 UTC] PHP Warning: Undefined array key "page" in public/index.php on line 12',
    ];
  }
  return [
    '[2026-10-05 12:42:08] [info] Apache/2.4.62 started successfully',
    '[2026-10-05 12:42:08] [info] PHP 8.3.14 FPM pool ready',
    '[2026-10-05 12:41:57] [notice] Redis connection established',
    '[2026-10-05 12:39:14] [warn] Redis persistence is disabled',
    '[2026-10-05 12:35:02] [error] Virtual host my-shop.test failed to load',
  ];
}

// A null source clears the logs listed by the picker, including project PHP logs.
export async function clearLogs(source: string | null): Promise<number> {
  if (isTauri()) return invoke<number>('clear_logs', { source, ...customPathArgs() });

  throw new Error('err.desktopOnly');
}

export async function listBackups(verifyIntegrity = true): Promise<BackupEntry[]> {
  if (isTauri()) return invoke<BackupEntry[]>('list_backups', { ...customPathArgs(), verifyIntegrity });

  return [];
}

export async function createBackup(): Promise<BackupEntry> {
  if (isTauri()) return invoke<BackupEntry>('create_backup', customPathArgs());

  return {
    id: 'backup-mock',
    createdAt: Math.floor(Date.now() / 1000),
    sizeBytes: 0,
    files: 0,
    kind: 'config',
    subject: null,
  };
}

export async function restoreBackup(id: string): Promise<void> {
  if (isTauri()) {
    await invoke('restore_backup', { id, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function createMenuBackup(): Promise<BackupEntry> {
  if (isTauri()) return invoke<BackupEntry>('create_menu_backup', customPathArgs());

  throw new Error('err.desktopOnly');
}

export async function restoreMenuBackup(id: string): Promise<void> {
  if (isTauri()) {
    await invoke('restore_menu_backup', { id, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function createDbBackup(module: string): Promise<BackupEntry> {
  if (isTauri()) return invoke<BackupEntry>('create_db_backup', { module, ...customPathArgs() });

  return {
    id: `backup-mock-db-${module}`,
    createdAt: Math.floor(Date.now() / 1000),
    sizeBytes: 0,
    files: 1,
    kind: 'db',
    subject: module,
  };
}

export async function restoreDbBackup(id: string): Promise<void> {
  if (isTauri()) {
    await invoke('restore_db_backup', { id, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function createProjectBackup(domain: string, baseDir?: string): Promise<BackupEntry> {
  if (isTauri()) {
    if (!(await flushSettings())) throw settingsFailure() ?? new Error('err.settingsInvalid');
    return invoke<BackupEntry>('create_project_backup', { domain, baseDir, ...customPathArgs() });
  }

  return {
    id: `backup-mock-proj-${domain}`,
    createdAt: Math.floor(Date.now() / 1000),
    sizeBytes: 0,
    files: 1,
    kind: 'project',
    subject: domain,
  };
}

export async function createAllProjectBackups(): Promise<BackupEntry[]> {
  if (isTauri()) {
    if (!(await flushSettings())) throw settingsFailure() ?? new Error('err.settingsInvalid');
    return invoke<BackupEntry[]>('create_all_project_backups', customPathArgs());
  }

  const { projects = [] } = await discoverOsPanel();
  const folders = new Map(projects.map(({ path, domain }) => [path, domain]));
  return Promise.all(Array.from(folders.values(), (domain) => createProjectBackup(domain)));
}

export async function restoreProjectBackup(id: string): Promise<void> {
  if (isTauri()) {
    if (!(await flushSettings())) throw settingsFailure() ?? new Error('err.settingsInvalid');
    await invoke('restore_project_backup', { id, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function deleteBackup(id: string): Promise<void> {
  if (isTauri()) {
    await invoke('delete_backup', { id, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function removeModule(name: string): Promise<void> {
  return invoke('remove_module', { name, ...customPathArgs() });
}

export async function restoreModule(id: string): Promise<void> {
  return invoke('restore_module', { id, ...customPathArgs() });
}

export type ConfigFile = {
  name: string;
  service: string;
  path: string;
  sizeBytes: number;
  modifiedAt: number;
};

export async function listConfigs(): Promise<ConfigFile[]> {
  if (isTauri()) return invoke<ConfigFile[]>('list_configs', customPathArgs());

  return [
    {
      name: 'httpd-vhosts.conf',
      service: 'Apache',
      path: 'C:/OSPanel/config/Apache/httpd-vhosts.conf',
      sizeBytes: 4300,
      modifiedAt: Math.floor(Date.now() / 1000) - 700,
    },
    {
      name: 'php.ini',
      service: 'PHP-8.3',
      path: 'C:/OSPanel/config/PHP-8.3/php.ini',
      sizeBytes: 72704,
      modifiedAt: Math.floor(Date.now() / 1000) - 90000,
    },
    {
      name: 'my.ini',
      service: 'MySQL-8.0',
      path: 'C:/OSPanel/config/MySQL-8.0/my.ini',
      sizeBytes: 12300,
      modifiedAt: Math.floor(Date.now() / 1000) - 170000,
    },
  ];
}

export async function readConfigFile(path: string): Promise<string> {
  if (isTauri()) return invoke<string>('read_config', { path, ...customPathArgs() });

  return '# Demo config content (browser preview mode)';
}

// Browser previews use an isolated, synthetic profile store; desktop calls always use disk/API data.
const demoProfiles = new Map<string, Map<string, Record<string, string>>>();
const demoActiveProfiles = new Map<string, string>();
function browserProfiles(name: string) {
  let profiles = demoProfiles.get(name);
  if (!profiles) {
    profiles = new Map([
      [
        'default',
        {
          'settings.ini': '[main]\nip = 127.0.1.10\nlog_level = error\n',
          ...(/^PHP-\d+\.\d+$/.test(name)
            ? {
                'templates/php.ini': [
                  '[PHP]',
                  'extension_dir = "{root_dir}/modules/{module_name}/ext"   ; Directory containing the shared extension libraries for this PHP version',
                  'memory_limit = 256M',
                  'upload_max_filesize = 64M',
                  'post_max_size = 80M',
                  'max_input_vars = 1000',
                  'max_execution_time = 60',
                  'max_input_time = 120',
                  'display_errors = On',
                  '; display_startup_errors = Off',
                  'log_errors = On',
                  'file_uploads = On',
                  'expose_php = Off',
                  'error_reporting = E_ALL',
                  'extension = mbstring ; Multibyte strings',
                  'extension = openssl ; TLS and cryptography',
                  'extension = apcu ; User data cache',
                  '; extension = bz2 ; Bzip2 compression',
                  'extension = curl ; HTTP requests',
                  'extension = exif ; Image metadata',
                  'extension = fileinfo ; MIME detection',
                  '; extension = gd ; Image processing',
                  '; extension = imagick ; ImageMagick',
                  'extension = intl ; Internationalization',
                  '; extension = mongodb ; MongoDB driver',
                  'extension = mysqli ; MySQL driver',
                  '; extension = pcov ; Code coverage',
                  'extension = pdo_mysql ; MySQL (PDO)',
                  '; extension = pdo_pgsql ; PostgreSQL (PDO)',
                  'extension = pdo_sqlite ; SQLite (PDO)',
                  '; extension = redis ; Redis client',
                  'extension = zip ; ZIP archives',
                  'zend_extension = opcache ; Bytecode cache',
                  '; zend_extension = xdebug ; Debugger and profiler',
                  '[Date]',
                  'date.timezone = "{time_zone}"',
                  '[opcache]',
                  'opcache.enable = On',
                  '',
                ].join('\n'),
              }
            : { 'templates/example.conf': '# Example module template\n' }),
        },
      ],
    ]);
    demoProfiles.set(name, profiles);
  }
  return profiles;
}
export async function listModuleProfiles(name: string): Promise<ModuleProfiles> {
  if (isTauri()) return invoke('list_module_profiles', { name, ...customPathArgs() });
  // Preview profiles represent modules with factory and existing data so both creation paths are available.
  return {
    active: demoActiveProfiles.get(name) ?? 'default',
    online: true,
    factoryAvailable: true,
    factoryData: true,
    profiles: [...browserProfiles(name).keys()].map((name) => ({
      name,
      builtin: name === 'default',
      hasData: true,
    })),
  };
}
export async function readModuleProfile(name: string, profile: string): Promise<ProfileDocument> {
  if (isTauri()) return invoke('read_module_profile', { name, profile, ...customPathArgs() });
  const files = browserProfiles(name).get(profile);
  if (!files) throw new Error('err.profileMissing');
  return {
    path: `C:/OSPanel/config/${name}/${profile}`,
    phpExtensions:
      files['templates/php.ini'] !== undefined
        ? [
            'apcu',
            'bz2',
            'curl',
            'exif',
            'fileinfo',
            'gd',
            'imagick',
            'intl',
            'mbstring',
            'mysqli',
            'opcache',
            'openssl',
            'pcov',
            'pdo_mysql',
            'pdo_pgsql',
            'pdo_sqlite',
            'redis',
            'soap',
            'xdebug',
            'zip',
          ]
        : undefined,
    files: Object.entries(files).map(([name, content]) => ({ name, sizeBytes: content.length })),
  };
}
export async function readProfileFile(name: string, profile: string, file: string): Promise<string> {
  if (isTauri()) return invoke('read_profile_file', { name, profile, file, ...customPathArgs() });
  const content = browserProfiles(name).get(profile)?.[file];
  if (content === undefined) throw new Error('err.profileMissing');
  return content;
}
export async function saveProfileFile(
  name: string,
  profile: string,
  file: string,
  original: string,
  content: string,
): Promise<ProfileSave> {
  if (isTauri())
    return invoke('save_profile_file', { name, profile, file, original, content, ...customPathArgs() });
  const files = browserProfiles(name).get(profile);
  if (!files || files[file] !== original) throw new Error('err.profileConflict');
  files[file] = content;
  return { content, backupPath: `C:/OSPanel/backups/module-profiles/${name}/${profile}-example` };
}
export async function createModuleProfile(
  name: string,
  profile: string,
  source: string,
  factorySource: boolean,
  copyData: boolean,
): Promise<void> {
  if (isTauri())
    return invoke('create_module_profile', {
      name,
      profile,
      source,
      factorySource,
      copyData,
      ...customPathArgs(),
    });
  const profiles = browserProfiles(name);
  if ([...profiles.keys()].some((p) => p.toLowerCase() === profile.toLowerCase()))
    throw new Error('err.profileExists');
  const files = profiles.get(factorySource ? 'default' : source);
  if (!files) throw new Error('err.profileMissing');
  profiles.set(profile, { ...files });
}
export async function renameModuleProfile(name: string, profile: string, next: string): Promise<void> {
  if (isTauri()) return invoke('rename_module_profile', { name, profile, next, ...customPathArgs() });
  const profiles = browserProfiles(name),
    files = profiles.get(profile);
  if (!files) throw new Error('err.profileMissing');
  if (profiles.has(next)) throw new Error('err.profileExists');
  profiles.set(next, files);
  profiles.delete(profile);
}
export async function deleteModuleProfile(name: string, profile: string): Promise<string> {
  if (isTauri()) return invoke('delete_module_profile', { name, profile, ...customPathArgs() });
  browserProfiles(name).delete(profile);
  return `C:/OSPanel/backups/module-profiles/${name}/${profile}-example`;
}
export async function activateModuleProfile(name: string, profile: string): Promise<void> {
  if (isTauri()) return invoke('activate_module_profile', { name, profile, ...customPathArgs() });
  if (!browserProfiles(name).has(profile)) throw new Error('err.profileMissing');
  demoActiveProfiles.set(name, profile);
}

export interface AutostartReport {
  required: string[];
  started: string[];
  alreadyRunning: string[];
  unmatched: string[];
}

// Starts modules pinned in the projects' project.ini (start only, never stops).
export async function autostartFromProjects(): Promise<AutostartReport> {
  if (!isTauri()) return { required: [], started: [], alreadyRunning: [], unmatched: [] };

  return invoke<AutostartReport>('autostart_from_projects');
}

export async function setAutostart(enabled: boolean): Promise<void> {
  if (isTauri()) {
    await invoke('set_autostart', { enabled });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function autostartEnabled(): Promise<boolean> {
  if (isTauri()) return invoke<boolean>('autostart_enabled');

  return false;
}

// Minimize to tray instead of closing (the tray icon is created by Rust).
export async function setCloseToTray(enabled: boolean): Promise<void> {
  if (isTauri()) {
    await invoke('set_close_to_tray', { enabled });
    return;
  }

  throw new Error('err.desktopOnly');
}

export async function closeToTrayEnabled(): Promise<boolean> {
  if (isTauri()) return invoke<boolean>('close_to_tray_enabled');

  return false;
}

export type UserInfo = { name: string };

// Windows user name (sidebar card); in the browser — a static example.
export async function getUserInfo(): Promise<UserInfo> {
  if (isTauri()) return invoke<UserInfo>('get_user_info');

  return { name: 'Demo User' };
}

// In-app confirmation requests: askConfirm hands the question to the ConfirmDialog
// host mounted once in App, and the host resolves it with the user's answer. This
// replaces the native message box, whose warning icon always plays a system sound
// that cannot be muted through the dialog plugin. Overlapping callers queue up.
export type ConfirmRequest = {
  message: string;
  title: string;
  option?: string;
  resolve: (confirmed: boolean, checked?: boolean) => void;
};

let confirmHost: ((request: ConfirmRequest) => void) | null = null;

// The host registers on mount; its cleanup unregisters and declines everything
// still pending, so callers never wait on an unmounted dialog.
export function registerConfirmHost(handler: ((request: ConfirmRequest) => void) | null): void {
  confirmHost = handler;
}

export async function requestAppConfirm(message: string, title?: string): Promise<boolean> {
  const host = confirmHost;
  if (!host) return false;
  return new Promise<boolean>((resolve) => host({ message, title: title ?? '', resolve }));
}

export async function requestAppConfirmWithOption(
  message: string,
  title: string,
  option: string,
): Promise<boolean | null> {
  const host = confirmHost;
  if (!host) return null;
  return new Promise((resolve) =>
    host({ message, title, option, resolve: (confirmed, checked) => resolve(confirmed ? !!checked : null) }),
  );
}

export async function askConfirm(message: string, title?: string): Promise<boolean> {
  if (isTauri()) return requestAppConfirm(message, title);

  return window.confirm(message);
}

export type ProjectModuleOptions = {
  httpEngines: string[];
  phpEngines: string[];
  nodeEngines: string[];
  runtimeAddons?: RuntimeAddon[];
  nvmAvailable?: boolean;
  databaseEngines?: string[];
  moduleStatuses?: ProjectModuleStatuses;
};

// Per-project module version override; 'auto' — as in the global OSPanel settings.
export type ProjectModuleOverride = {
  httpEngine: string;
  phpEngine: string;
  nodeEngine: string;
  // 'on' | 'off' | 'auto' — per-project TLS toggle (tls_enabled in .osp/project.ini).
  tlsEnabled: string;
};

export type ProjectSettings = ProjectModuleOverride & {
  domain: string;
  fileExists: boolean;
};

const mockModuleOptions: ProjectModuleOptions = {
  httpEngines: ['Apache', 'Nginx', 'Caddy'],
  phpEngines: ['PHP-7.4', 'PHP-8.0', 'PHP-8.1', 'PHP-8.2', 'PHP-8.3', 'PHP-8.4'],
  nodeEngines: [],
  nvmAvailable: true,
  databaseEngines: ['MySQL-8.4', 'MariaDB-11.8', 'PostgreSQL-17'],
};

export async function getProjectModuleOptions(): Promise<ProjectModuleOptions> {
  if (isTauri()) return invoke<ProjectModuleOptions>('project_module_options', customPathArgs());

  const engines = [
    ...mockModuleOptions.httpEngines,
    ...mockModuleOptions.phpEngines,
    ...(mockModuleOptions.databaseEngines ?? []),
  ];
  return { ...mockModuleOptions, moduleStatuses: browserModuleStatuses(engines) };
}

function browserModuleStatuses(engines: string[]): ProjectModuleStatuses {
  return Object.fromEntries(
    engines.map((engine) => {
      const demoService = engine === 'PHP-8.3' ? 'PHP' : engine === 'MySQL-8.4' ? 'MySQL' : engine;
      return [
        engine,
        mockSnapshot.services.find((service) => service.name === demoService)?.status ?? 'stopped',
      ];
    }),
  );
}

export async function getProjectSettings(domain: string): Promise<ProjectSettings> {
  if (isTauri()) return invoke<ProjectSettings>('read_project_settings', { domain, ...customPathArgs() });

  const project = mockSnapshot.projects?.find((item) => item.domain === domain);

  return {
    domain,
    httpEngine: 'Apache',
    phpEngine: `PHP-${project?.php ?? '8.3'}`,
    nodeEngine: 'auto',
    tlsEnabled: project?.ssl ? 'on' : 'off',
    fileExists: true,
  };
}

// Global project engine values ("Settings → Projects" of the panel itself);
// an empty string means not set globally (no engine override for projects).
export type GlobalProjectEngines = {
  httpEngine: string;
  phpEngine: string;
  nodeEngine: string;
  webDefaults?: ProjectWebSettings;
};

export type AddonsState = {
  addons: { name: string; version: string | null; docs: DocumentationLinks }[];
  nvmAvailable: boolean;
  installed: string[];
  primary: string | null;
};

export type NodeRelease = { branch: number; available: string; channel: 'lts' | 'current' | 'eol' };
export type NodeVersionAction = 'install' | 'update' | 'primary' | 'clearPrimary' | 'remove';
export type GoVersions = {
  installed: string[];
  primary: string;
  systemPrimary: boolean;
  activeVersion?: string | null;
};
export type GoVersionAction = 'install' | 'primary' | 'remove';
export type PythonVersions = { installed: string[]; primary: string | null };
export type PythonAction = 'install' | 'update' | 'primary' | 'remove';
export type ConsoleRuntimeId = 'go' | 'nvm' | 'python' | 'rust';
export type ConsoleRuntime = {
  configured: boolean;
  selected: string | null;
  conflict: string | null;
};

export function getConsoleRuntime(runtime: ConsoleRuntimeId): Promise<ConsoleRuntime | null> {
  return invoke('get_console_runtime', { runtime, ...customPathArgs() });
}

export function setConsoleRuntime(
  runtime: ConsoleRuntimeId,
  version: string | null,
): Promise<ConsoleRuntime> {
  return invoke('set_console_runtime', { runtime, version, ...customPathArgs() });
}

export type SystemRuntimeId = 'go' | 'node';

export async function openAddonTerminal(runtime: SystemRuntimeId): Promise<void> {
  await invoke('open_addon_terminal', { runtime, ...customPathArgs() });
}

export type SystemRuntime = {
  version: string;
  updater: 'msi' | 'nvm' | null;
  herd: boolean;
  canMakePrimary: boolean;
  primary: boolean;
  herdActiveVersion?: string;
  herdPrimaryVersion?: string;
};
export type SystemRuntimeUpdate = 'current' | 'updated' | 'restartRequired';

export type DownloadProgress = { received: number; total: number | null };
type DownloadListener = (progress: DownloadProgress | null) => void;

async function downloadChannel(listener?: DownloadListener) {
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<DownloadProgress | null>();
  if (listener) channel.onmessage = listener;
  return channel;
}

export async function getSystemRuntime(runtime: SystemRuntimeId): Promise<SystemRuntime[]> {
  if (!isTauri()) return [];
  return invoke('get_system_runtime', { runtime, ...customPathArgs() });
}

export async function updateSystemRuntime(
  runtime: SystemRuntimeId,
  version: string,
  onProgress?: DownloadListener,
): Promise<SystemRuntimeUpdate> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('update_system_runtime', {
    runtime,
    version,
    ...customPathArgs(),
    onProgress: await downloadChannel(onProgress),
  });
}

export async function setSystemNodePrimary(enabled: boolean, version: string, herd: boolean): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('set_system_node_primary', { enabled, version, herd, ...customPathArgs() });
}

export async function setSystemGoPrimary(enabled: boolean, version: string): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('set_system_go_primary', { enabled, version, ...customPathArgs() });
}
export type RustAddon = {
  ready: boolean;
  installed: string[];
  toolchainVersions: Record<string, string>;
  primary: string | null;
  buildTools: boolean;
  system: { version: string; canUpdate: boolean; canMakePrimary: boolean } | null;
  systemPrimary: boolean;
};
export type RustAction =
  | 'bootstrap'
  | 'install'
  | 'primary'
  | 'remove'
  | 'update'
  | 'updateSystem'
  | 'primarySystem'
  | 'clearSystemPrimary';
export type RustReleases = Record<string, { version: string; update: boolean }>;

export async function getRustAddon(): Promise<RustAddon> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('get_rust_addon', customPathArgs());
}

export async function getRustReleases(): Promise<RustReleases> {
  if (!isTauri()) return {};
  return invoke('get_rust_releases', customPathArgs());
}

export async function changeRustAddon(
  action: RustAction,
  toolchain?: string,
  onProgress?: DownloadListener,
): Promise<RustAddon> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('change_rust_addon', {
    action,
    toolchain: toolchain ?? null,
    ...customPathArgs(),
    onProgress: await downloadChannel(onProgress),
  });
}

export async function openRustAddon(terminal: boolean): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('open_rust_addon', { terminal, ...customPathArgs() });
}

export async function getGoVersions(): Promise<GoVersions> {
  if (!isTauri()) throw new Error('err.goMissing');
  return invoke('get_go_versions', customPathArgs());
}

export async function getPythonVersions(): Promise<PythonVersions> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('get_python_versions', customPathArgs());
}

export async function getPythonReleases(): Promise<string[]> {
  if (!isTauri()) return [];
  return invoke('get_python_releases');
}

export async function changePythonVersion(
  action: PythonAction,
  target: string,
  primary: string | null,
  previous: string | null,
  onProgress?: DownloadListener,
): Promise<PythonVersions> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('change_python_version', {
    action,
    target,
    primary,
    previous,
    ...customPathArgs(),
    onProgress: await downloadChannel(onProgress),
  });
}

export async function openPythonTerminal(): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('open_python_terminal', customPathArgs());
}

export async function getGoReleases(): Promise<string[]> {
  if (!isTauri()) return [];
  return invoke('get_go_releases', customPathArgs());
}

export async function changeGoVersion(
  action: GoVersionAction,
  version: string,
  primary: string,
  onProgress?: DownloadListener,
) {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('change_go_version', {
    action,
    version,
    primary,
    ...customPathArgs(),
    onProgress: await downloadChannel(onProgress),
  });
}

export async function getAddons(): Promise<AddonsState> {
  if (isTauri()) return invoke<AddonsState>('get_addons', customPathArgs());
  return { addons: [], nvmAvailable: false, installed: [], primary: null };
}

export async function getNodePackageManagers(nodeEngine?: string): Promise<NodePackageManager[]> {
  return isTauri() ? invoke('get_node_package_managers', { ...customPathArgs(), nodeEngine }) : [];
}

export async function getNodePackageManagerDetails(): Promise<NodePackageManagerDetails[]> {
  return isTauri() ? invoke('get_node_package_manager_details', customPathArgs()) : [];
}

export async function getNodePackageManagerReleases(): Promise<NodePackageManagerRelease[]> {
  return isTauri() ? invoke('get_node_package_manager_releases', customPathArgs()) : [];
}

export async function changeNodePackageManager(
  manager: NodePackageManager,
  action: NodePackageManagerAction,
  release?: string,
  onProgress?: DownloadListener,
): Promise<string | null> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke('change_node_package_manager', {
    ...customPathArgs(),
    manager,
    action,
    release,
    onProgress: await downloadChannel(onProgress),
  });
}

export async function openAddonFolder(name: string): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('open_addon_folder', { name, ...customPathArgs() });
}

export async function getNodeReleases(): Promise<NodeRelease[]> {
  if (isTauri()) return invoke<NodeRelease[]>('get_node_releases');
  return [];
}

export async function changeNodeVersion(action: NodeVersionAction, version: string, previous?: string) {
  if (!isTauri()) throw new Error('err.desktopOnly');
  await invoke('change_node_version', { action, version, previous: previous ?? null, ...customPathArgs() });
}

export async function getGlobalProjectEngines(): Promise<GlobalProjectEngines> {
  if (isTauri()) return invoke<GlobalProjectEngines>('global_project_engines', customPathArgs());

  return { httpEngine: 'Apache', phpEngine: 'PHP-8.3', nodeEngine: '' };
}

export async function saveProjectSettings(
  domain: string,
  override: ProjectModuleOverride,
): Promise<ProjectSettings> {
  if (isTauri()) {
    return invoke<ProjectSettings>('write_project_settings', {
      domain,
      settings: override,
      ...customPathArgs(),
    });
  }

  return { domain, ...override, fileExists: true };
}

const demoProjectFiles = new Map<string, string>();
const demoExampleInstallers = new Map<
  string,
  { view: WorkspaceExampleInstaller; files: string[]; tool?: ExampleTool }
>();
const demoExampleTools = new Set<string>();
const demoProjectNodeManagers = new Map<string, NodePackageManager>();
const demoProjectDatabases = new Map<string, WorkspaceDatabase>();
const demoProjectMenus = new Map<string, OsPanelMenuDocument>();
const projectFileArgs = (project: Pick<OsPanelProject, 'domain' | 'path'>) => ({
  domain: project.domain,
  baseDir: project.path,
  ...customPathArgs(),
});

export async function previewProjectDocker(
  project: OsPanelProject,
  options: DockerExportOptions,
): Promise<DockerExportPreview> {
  if (isTauri()) return invoke('preview_project_docker', { ...projectFileArgs(project), options });
  const [{ previewDemoDocker }, workspace] = await Promise.all([
    import('./demo/projectDocker'),
    readProjectWorkspace(project),
  ]);
  return previewDemoDocker(project, options, workspace.content, workspace.database);
}

export async function exportProjectDocker(
  project: OsPanelProject,
  options: DockerExportOptions,
  revision: string,
  edits: Record<string, string>,
): Promise<string> {
  if (isTauri())
    return invoke('export_project_docker', { ...projectFileArgs(project), options, revision, edits });
  throw new Error('err.dockerExportDesktop');
}

export async function diagnoseProject(
  project: OsPanelProject,
  selectedDomain: string,
): Promise<import('./projectDiagnostics').ProjectDiagnosticReport> {
  const { taskDiagnostic } = await import('./projectDiagnostics');
  const request = isTauri()
    ? invoke<import('./projectDiagnostics').ProjectDiagnosticReport>('diagnose_project', {
        ...projectFileArgs(project),
        selectedDomain,
      })
    : Promise.resolve<import('./projectDiagnostics').ProjectDiagnosticReport>({
        domain: selectedDomain,
        checkedAt: Date.now(),
        checks: [
          {
            id: 'config',
            group: 'configuration',
            status: 'ok',
            title: 'diag.title.config',
            message: 'diag.config.ok',
            hint: null,
            params: {},
            evidence: '',
            tab: 'overview',
            filePath: null,
          },
          {
            id: 'api',
            group: 'runtime',
            status: 'ok',
            title: 'diag.title.api',
            message: 'diag.api.ok',
            hint: null,
            params: {},
            evidence: '',
            tab: null,
            filePath: null,
          },
          {
            id: 'module:PHP',
            group: 'runtime',
            status: 'ok',
            title: 'diag.title.module',
            message: 'diag.module.ok',
            hint: null,
            params: { name: `PHP-${project.php}` },
            evidence: '',
            tab: 'environment',
            filePath: null,
          },
          {
            id: 'webRoot',
            group: 'files',
            status: 'error',
            title: 'workspace.webRoot',
            message: 'diag.path.missing',
            hint: 'diag.hint.webRoot',
            params: {},
            evidence: `${project.path}\\public`,
            tab: 'web',
            filePath: null,
          },
          {
            id: 'dns',
            group: 'network',
            status: 'warning',
            title: 'diag.title.dns',
            message: 'diag.dns.mismatch',
            hint: 'diag.hint.dns',
            params: { domain: selectedDomain },
            evidence: '127.0.0.1',
            tab: null,
            filePath: null,
          },
          {
            id: 'http',
            group: 'network',
            status: 'skipped',
            title: 'diag.title.http',
            message: 'diag.connection.unknown',
            hint: null,
            params: {},
            evidence: '',
            tab: 'web',
            filePath: null,
          },
        ],
      });
  const [result, tasks] = await Promise.allSettled([request, readProjectFile(project, 'tasks.ini')]);
  if (result.status === 'rejected') throw result.reason;
  const report = result.value;
  report.checks.push(
    tasks.status === 'fulfilled'
      ? taskDiagnostic(tasks.value, selectedDomain)
      : {
          id: 'tasks',
          group: 'configuration',
          status: 'skipped',
          title: 'tasks.list',
          message: 'diag.tasks.unknown',
          hint: null,
          params: {},
          evidence: '',
          tab: 'tasks',
          filePath: null,
        },
  );
  return report;
}

export async function readProjectWorkspace(project: OsPanelProject): Promise<ProjectWorkspace> {
  if (isTauri()) return invoke<ProjectWorkspace>('read_project_workspace', projectFileArgs(project));
  const prefix = `${project.path}/`;
  const key = `${prefix}project.ini`;
  if (!demoProjectFiles.has(key)) {
    const settings = await getProjectSettings(project.domain);
    demoProjectFiles.set(
      key,
      `[${project.domain}]\nhttp_engine = ${settings.httpEngine}\nphp_engine = ${settings.phpEngine}\nnode_engine = ${settings.nodeEngine}\ntls_enabled = ${settings.tlsEnabled}\nweb_root = {base_dir}\\public\n`,
    );
    if (project.domain === 'my-shop.test') {
      demoProjectFiles.set(`${prefix}composer.json`, '{"name":"example/shop"}');
      demoProjectFiles.set(`${project.path}/.env.example`, 'APP_ENV=local\nAPP_URL=http://my-shop.test\n');
      demoProjectFiles.set(`${project.path}/public/.htaccess`, 'DirectoryIndex index.php\n');
    }
    if (project.domain === 'api.test') {
      demoProjectFiles.set(`${prefix}.env`, 'APP_ENV=dev\nAPP_URL=http://api.test\n');
      demoProjectFiles.set(`${prefix}.env.local`, 'APP_URL=https://api.test\n');
      demoProjectFiles.set(`${prefix}.env.dev`, 'APP_DEBUG=1\n');
      demoProjectFiles.set(`${prefix}.env.dev.local`, 'APP_DEBUG=0\n');
      demoProjectFiles.set(
        `${prefix}package.json`,
        JSON.stringify({
          scripts: { start: 'node server.mjs', build: 'node build.mjs', test: 'node --test' },
        }),
      );
    }
  }
  const { listProjectStarters } = await import('./projectStarters');
  const packages = [
    ...BUILTIN_STARTERS,
    ...(await listProjectStarters()).flatMap(({ document }) => (document ? [document] : [])),
  ];
  const declaredFiles = packages.flatMap((doc) => doc.manifest.applicationFiles ?? []);
  const projectFiles = Array.from(demoProjectFiles.keys())
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  const applicationFiles = projectFiles.filter(
    (path) =>
      // .htaccess files belong to the Apache configuration tabs, as in read_project_workspace.
      !/(?:^|\/)\.htaccess$/.test(path) &&
      (isProjectEnvironmentFile(path) ||
        declaredFiles.some((file) => path === file || path.endsWith(`/${file}`))),
  );
  const content = demoProjectFiles.get(key) ?? null;
  const phpFiles = Object.fromEntries(
    projectDomains(content, project.domain).map(({ domain, values }) => {
      const setting = (value: string | undefined, fallback: string) =>
        value && value.toLowerCase() !== 'auto' ? value.replace(/\\/g, '/').replace(/^"|"$/g, '') : fallback;
      const projectRoot = setting(values.project_root, '{base_dir}');
      const webRoot = setting(values.web_root, '{project_root}')
        .replace('{project_root}', projectRoot)
        .replace('{base_dir}', '.');
      const parts = webRoot.split('/').filter((part) => part && part !== '.');
      if (
        webRoot.startsWith('/') ||
        parts.some((part) => part === '..' || /[:{}]/.test(part)) ||
        parts[0]?.toLowerCase() === '.osp'
      )
        return [domain, []];
      const prefix = parts.length ? `${parts.join('/')}/` : '';
      const rootFile = `${prefix}.user.ini`;
      const nested = projectFiles.filter(
        (file) =>
          file.startsWith(prefix) &&
          file !== rootFile &&
          file.endsWith('/.user.ini') &&
          !file.startsWith('.osp/'),
      );
      return [domain, [rootFile, ...nested.sort()]];
    }),
  );
  const htaccessFiles = ['public/.htaccess'].filter((file) =>
    demoProjectFiles.has(`${project.path}/${file}`),
  );
  const packageJson = demoProjectFiles.get(`${prefix}package.json`);
  let nodeScripts: string[] = [];
  try {
    if (packageJson) nodeScripts = Object.keys(JSON.parse(packageJson)?.scripts ?? {});
  } catch {
    // Keep the project settings available while the manifest is being edited.
  }
  const example = demoExampleInstallers.get(project.path);
  const tool = example?.tool;
  const toolInstalled = tool ? demoExampleTools.has(tool.executable) : false;
  const installers = Object.fromEntries<'installed' | 'pending' | null>(
    packages
      .filter((doc) => doc.manifest.install)
      .map(({ manifest: { id } }) => {
        const marker = demoProjectFiles.get(`${prefix}${id}.json`);
        return [
          id,
          marker === undefined ? null : marker.includes('"status":"installed"') ? 'installed' : 'pending',
        ];
      }),
  );
  return {
    baseDir: project.path,
    content,
    phpFiles,
    exampleInstaller: example && {
      ...example.view,
      tool:
        tool && !example.view.installed
          ? { button: toolInstalled ? tool.updateButton : tool.installButton, installed: toolInstalled }
          : undefined,
    },
    database: demoProjectDatabases.get(project.path),
    nodePackageManager: demoProjectNodeManagers.get(project.path),
    hasPackageJson: packageJson !== undefined,
    nodeScripts,
    hasComposerJson: demoProjectFiles.has(`${prefix}composer.json`),
    nodeStarterId: packages.find(
      ({ manifest }) =>
        (!manifest.install?.nodeScaffold || installers[manifest.id] === 'installed') &&
        manifest.nodeTools?.configFiles.every((file) => demoProjectFiles.has(`${prefix}${file}`)),
    )?.manifest.id,
    installers,
    applicationFiles,
    files: [
      'project.ini',
      'env.ini',
      'menu.ini',
      'tasks.ini',
      ...(phpFiles[project.domain] ?? []),
      ...applicationFiles,
      ...htaccessFiles,
      ...['nginx', 'apache', 'caddy'].map((engine) => `${engine}/${project.domain}.conf`),
    ],
  };
}

export async function saveProjectNodePackageManager(
  project: OsPanelProject,
  manager: NodePackageManager | null,
): Promise<void> {
  if (isTauri()) return invoke('save_project_node_package_manager', { ...projectFileArgs(project), manager });
  if (manager) demoProjectNodeManagers.set(project.path, manager);
  else demoProjectNodeManagers.delete(project.path);
}

export async function readProjectFile(project: OsPanelProject, file: string): Promise<string | null> {
  if (isTauri()) return invoke<string | null>('read_project_file', { ...projectFileArgs(project), file });
  return demoProjectFiles.get(`${project.path}/${file}`) ?? null;
}

export type ProjectTaskResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export async function runProjectTask(
  project: OsPanelProject,
  domain: string,
  command: string,
): Promise<ProjectTaskResult> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  return invoke<ProjectTaskResult>('run_project_task', {
    ...projectFileArgs(project),
    domain,
    command,
  });
}

export async function runStarterNodeAction(
  project: OsPanelProject,
  starterId: string,
  actionId: string | null,
): Promise<ProjectTaskResult> {
  if (isTauri())
    return invoke('run_starter_node_action', { ...projectFileArgs(project), starterId, actionId });
  return { exitCode: 0, stdout: '', stderr: '', truncated: false };
}

export async function runProjectNodeAction(
  project: OsPanelProject,
  script: string | null,
): Promise<ProjectTaskResult> {
  if (isTauri()) return invoke('run_project_node_action', { ...projectFileArgs(project), script });
  return { exitCode: 0, stdout: '', stderr: '', truncated: false };
}

export async function readProjectMenu(project: OsPanelProject): Promise<OsPanelMenuDocument> {
  if (isTauri()) return invoke<OsPanelMenuDocument>('read_project_menu', projectFileArgs(project));
  return structuredClone(
    demoProjectMenus.get(project.path.toLowerCase().replace(/\\/g, '/')) ?? {
      items: [],
      revision: 'project-menu-missing',
    },
  );
}

export async function writeProjectMenu(
  project: OsPanelProject,
  items: OsPanelMenuItem[],
  expectedRevision: string,
): Promise<OsPanelMenuSaveResult> {
  if (isTauri())
    return invoke<OsPanelMenuSaveResult>('write_project_menu', {
      ...projectFileArgs(project),
      items,
      expectedRevision,
    });
  if ((await readProjectMenu(project)).revision !== expectedRevision)
    throw new Error('err.projectWorkspaceConflict');
  const document = { items: structuredClone(items), revision: crypto.randomUUID() };
  demoProjectMenus.set(project.path.toLowerCase().replace(/\\/g, '/'), document);
  return { document: structuredClone(document), backupPath: null };
}

export async function saveProjectFile(
  project: OsPanelProject,
  file: string,
  original: string | null,
  content: string,
): Promise<ProjectFileSave> {
  if (isTauri())
    return invoke<ProjectFileSave>('save_project_file', {
      ...projectFileArgs(project),
      file,
      original,
      content,
    });
  const key = `${project.path}/${file}`;
  if ((demoProjectFiles.get(key) ?? null) !== original) throw new Error('err.projectWorkspaceConflict');
  demoProjectFiles.set(key, content);
  return {
    content,
    backupPath: original === null ? null : `C:/OSPanel/backups/project-settings/example/original.bak`,
  };
}

export type CreateProjectParams = {
  domain: string;
  language?: string;
  httpEngine?: string;
  phpEngine?: string;
  nodeEngine?: string;
  template?: ProjectTemplateId;
  example?: string;
  backendPort?: number;
  database?: { engine: string; name: string; username: string; password: string };
  approvedModuleStarts?: string[];
  recovery?: string;
  initGit?: boolean;
};

// Data of the created project: the path and engines are needed to show the project
// in the list right away — the panel API does not see new domains after startup.
export type CreatedProject = {
  domain: string;
  path: string;
  http: string;
  php: string;
  ssl: boolean;
};

export type DockerImportPreview = {
  revision: string;
  domain: string | null;
  source: string | null;
  databaseEngine: string | null;
  webRoot: string;
  httpEngine: string;
  phpEngine: string;
  phpUnavailable: boolean;
  nodeEngine: string;
  backendPort: number | null;
  startCommand: string | null;
};

export type DockerImportProgress = {
  phase: 'preparing' | 'copying' | 'publishing';
  bytes: number;
  total: number | null;
};

export type ImportedDockerProject = CreatedProject & {
  dependencyDirectories: string[];
  startCommand: string | null;
  hasPackageJson: boolean;
};

export async function previewDockerImport(
  path: string,
  sourceDirectory?: string,
): Promise<DockerImportPreview> {
  if (!isTauri()) throw new Error('err.dockerImportFile');
  return invoke('preview_docker_import', { path, sourceDirectory, ...customPathArgs() });
}

export async function importDockerProject(
  path: string,
  domain: string,
  revision: string,
  onProgress: (progress: DockerImportProgress) => void,
  sourceDirectory?: string,
): Promise<ImportedDockerProject> {
  const normalized = normalizeProjectDomain(domain);
  if (!normalized) throw new Error('err.invalidDomain');
  if (!isTauri()) throw new Error('err.dockerImportFile');
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<DockerImportProgress>();
  channel.onmessage = onProgress;
  return invoke('import_docker_project', {
    path,
    domain: normalized,
    revision,
    sourceDirectory,
    onProgress: channel,
    ...customPathArgs(),
  });
}

export async function cancelDockerImport(): Promise<boolean> {
  return isTauri() ? invoke('cancel_docker_import') : false;
}

export type ProjectApplicationTarget = Pick<OsPanelProject, 'domain' | 'path'>;
export type ProjectApplicationStatus = { running: boolean; failed: boolean; output: string };
const demoRunningApplications = new Set<string>();

export async function getProjectApplicationStatus(
  project: ProjectApplicationTarget,
): Promise<ProjectApplicationStatus> {
  if (isTauri()) return invoke('project_application_status', projectFileArgs(project));
  return { running: demoRunningApplications.has(project.path), failed: false, output: '' };
}

export async function setProjectApplicationRunning(
  project: ProjectApplicationTarget,
  running: boolean,
): Promise<ProjectApplicationStatus> {
  if (isTauri()) return invoke('set_project_application_running', { ...projectFileArgs(project), running });
  if (running) demoRunningApplications.add(project.path);
  else demoRunningApplications.delete(project.path);
  return { running, failed: false, output: '' };
}

export async function updateProjectComposerDependencies(
  project: ProjectApplicationTarget,
  onOutput: (output: string) => void,
): Promise<void> {
  if (!isTauri()) return;
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<StarterInstallProgress>();
  channel.onmessage = ({ output }) => onOutput(output);
  return invoke('update_project_composer_dependencies', { ...projectFileArgs(project), onProgress: channel });
}

export async function restoreDockerDependencies(
  domain: string,
  directories: string[],
  onOutput: (output: string) => void,
): Promise<void> {
  if (!isTauri()) throw new Error('err.desktopOnly');
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<StarterInstallProgress>();
  channel.onmessage = ({ output }) => onOutput(output);
  return invoke('restore_docker_dependencies', {
    domain,
    directories,
    onProgress: channel,
    ...customPathArgs(),
  });
}

export async function createProject(params: CreateProjectParams): Promise<CreatedProject> {
  const domain = normalizeProjectDomain(params.domain);
  if (!domain) throw new Error('err.invalidDomain');
  if (isTauri())
    return invoke<CreatedProject>('create_project', { params: { ...params, domain }, ...customPathArgs() });

  const projectPath = `C:\\OSPanel\\home\\${domain}`;
  demoProjectNodeManagers.delete(projectPath);
  demoExampleInstallers.delete(projectPath);
  if (!params.template && params.nodeEngine) {
    demoProjectFiles.set(
      `${projectPath}/project.ini`,
      `[${domain}]\nhttp_engine = ${params.httpEngine ?? 'auto'}\nphp_engine = ${params.phpEngine ?? 'auto'}\nnode_engine = ${params.nodeEngine}\n`,
    );
  }
  if (params.template) {
    const { listProjectStarters } = await import('./projectStarters');
    const current = (await listProjectStarters()).find(({ id }) => id === params.template)?.document;
    const base = projectTemplate(params.template);
    const document = current ?? base.starter;
    if (params.example && !document?.manifest.examples?.some(({ id }) => id === params.example))
      throw new Error('err.projectTemplateInvalid');
    const template = document ? starterTemplate(document, params.example) : base;
    const port = params.backendPort ?? 3000;
    if (template.node && (!Number.isInteger(port) || port < 1 || port > 65535))
      throw new Error('err.invalidSettingValue');
    const starter = template.starter;
    if (template.exampleInstaller) {
      const { title, button, ready, directory, tool, buildArguments } = template.exampleInstaller;
      demoExampleInstallers.set(projectPath, {
        view: {
          title,
          button,
          ready,
          installed: false,
          canBuild: !!buildArguments?.length,
          webRoot: template.webRoot ?? '',
        },
        files: starter?.manifest.applicationFiles?.filter((file) => file.startsWith(`${directory}/`)) ?? [],
        tool,
      });
    }
    const language = starterLanguage(params.language ?? 'en');
    const previewPaths = new Set([
      '.osp/tasks.ini',
      ...(starter?.manifest.applicationFiles ?? []),
      ...(starter?.manifest.nodeTools?.configFiles ?? []),
      ...(params.example
        ? template.files.filter(({ source }) => source.includes('files/')).map(({ path }) => path)
        : []),
    ]);
    for (const path of previewPaths) {
      const asset = template.files.find((item) => item.path === path)?.source;
      if (!asset) continue;
      const docs = `${asset.slice(0, -`files/${path}`.length)}docs/`;
      const source =
        path === starter?.manifest.readmePath
          ? (starter.assets[`${docs}${language}.md`] ??
            starter.assets[`${docs}en.md`] ??
            starter.assets[asset])
          : starter?.assets[asset];
      if (source === undefined) continue;
      const variables = { DOMAIN: domain, PORT: String(port), LANGUAGE: language } as Record<string, string>;
      const rendered = source.replace(
        /__([A-Z_]+)__/g,
        (token, key: string) =>
          variables[key] ??
          (starter?.manifest.messages[key] ? starterText(starter.manifest.messages[key], language) : token),
      );
      demoProjectFiles.set(`${projectPath}/${path.replace(/^\.osp\//, '')}`, rendered);
    }
    if (template.starter?.manifest.install)
      demoProjectFiles.set(
        `${projectPath}/${template.id}.json`,
        JSON.stringify({ version: 2, status: 'pending', language: params.language ?? 'en' }),
      );
    if (params.database && params.database.engine !== 'none') {
      const { engine, name } = params.database;
      demoProjectDatabases.set(projectPath, { engine, name });
    }
    const settings = {
      http_engine: params.httpEngine ?? 'auto',
      php_engine: params.phpEngine ?? '',
      node_engine: params.nodeEngine ?? '',
      project_root: template.projectRoot,
      web_root: template.webRoot ?? '',
      ...template.settings,
    };
    const databaseEngine = params.database?.engine;
    const extraEnvironments = [
      ...(starter?.manifest.requiredAddons ?? []).map((addon) => addon[0].toUpperCase() + addon.slice(1)),
      ...(databaseEngine && !['none', 'sqlite'].includes(databaseEngine) ? [databaseEngine] : []),
    ];
    if (extraEnvironments.length) {
      const environments = new Map<string, string>();
      for (const name of [
        ...(template.settings.environment ?? '').split(/\s+/).filter(Boolean),
        ...extraEnvironments,
      ]) {
        const key = name.toLowerCase();
        if (!environments.has(key)) environments.set(key, name);
      }
      Object.assign(settings, { environment: [...environments.values()].join(' ') });
    }
    demoProjectFiles.set(
      `${projectPath}/project.ini`,
      `[${domain}]\n${Object.entries(settings)
        .map(
          ([key, value]) =>
            `${key} = ${value.replace(/\{port\}/g, String(port)).replace(/\{url\}/g, `http://${domain}`)}`,
        )
        .join('\n')}\n`,
    );
  }
  return {
    domain,
    path: projectPath,
    http: params.httpEngine ?? 'auto',
    php: (params.phpEngine ?? 'auto').replace(/^PHP-/, ''),
    ssl: false,
  };
}

export type RenamedProject = Pick<OsPanelProject, 'domain' | 'path'>;

export type StarterInstallProgress = {
  phase:
    | 'preparing'
    | 'startingModules'
    | 'installing'
    | 'downloading'
    | 'extracting'
    | 'database'
    | 'configuring'
    | 'building'
    | 'frontend'
    | 'publishing';
  output: string;
  downloaded?: number | null;
  total?: number | null;
};
export type StarterInstalled = { backupPath: string };
export type StarterSetupInputs = Record<string, string>;

export async function installProjectExample(
  project: ProjectApplicationTarget,
  onProgress: (progress: StarterInstallProgress) => void,
  approvedModuleStarts: string[] = [],
): Promise<void> {
  if (isTauri()) {
    const { Channel } = await import('@tauri-apps/api/core');
    const channel = new Channel<StarterInstallProgress>();
    channel.onmessage = onProgress;
    return invoke('install_project_example', {
      ...projectFileArgs(project),
      onProgress: channel,
      approvedModuleStarts,
    });
  }
  const example = demoExampleInstallers.get(project.path);
  if (!example || example.view.installed) throw new Error('err.installNotPrepared');
  if (example.tool && !demoExampleTools.has(example.tool.executable))
    throw new Error('err.installToolMissing');
  onProgress({ phase: 'installing', output: '' });
  for (const file of example.files) demoProjectFiles.set(`${project.path}/${file}`, '');
  example.view = { ...example.view, installed: true };
  await setProjectApplicationRunning(project, true);
}

export async function installProjectExampleTool(
  project: ProjectApplicationTarget,
  onProgress: (progress: StarterInstallProgress) => void,
): Promise<void> {
  if (isTauri()) {
    const { Channel } = await import('@tauri-apps/api/core');
    const channel = new Channel<StarterInstallProgress>();
    channel.onmessage = onProgress;
    return invoke('install_project_example_tool', { ...projectFileArgs(project), onProgress: channel });
  }
  const tool = demoExampleInstallers.get(project.path)?.tool;
  if (!tool) throw new Error('err.installNotPrepared');
  onProgress({ phase: 'installing', output: '' });
  demoExampleTools.add(tool.executable);
}

export async function buildProjectExample(
  project: ProjectApplicationTarget,
  onProgress: (progress: StarterInstallProgress) => void,
): Promise<void> {
  if (isTauri()) {
    const { Channel } = await import('@tauri-apps/api/core');
    const channel = new Channel<StarterInstallProgress>();
    channel.onmessage = onProgress;
    return invoke('build_project_example', { ...projectFileArgs(project), onProgress: channel });
  }
  const example = demoExampleInstallers.get(project.path)?.view;
  if (!example?.installed || !example.canBuild) throw new Error('err.projectApplicationUnavailable');
  onProgress({ phase: 'building', output: '' });
}

export async function getProjectStarterModuleStatuses(
  project: Pick<OsPanelProject, 'domain' | 'path'>,
  starterId: string,
): Promise<ProjectModuleStatuses> {
  if (isTauri()) return invoke('project_starter_module_statuses', { starterId, ...projectFileArgs(project) });
  const ini = demoProjectFiles.get(`${project.path}/project.ini`) ?? '';
  const engines = Array.from(ini.matchAll(/^(?:http_engine|php_engine|environment) = (\S+)$/gm), (m) => m[1]);
  return browserModuleStatuses(engines.filter((engine) => engine !== 'auto'));
}

export async function installProjectStarter(
  project: OsPanelProject,
  starterId: string,
  onProgress: (progress: StarterInstallProgress) => void,
  approvedModuleStarts?: string[],
  setupInputs?: StarterSetupInputs,
  variant?: string,
  language?: string,
  scaffoldOptions?: string[],
): Promise<StarterInstalled> {
  if (!isTauri()) {
    if (import.meta.env.VITE_UI_WORKSHOP !== '1') throw new Error('err.desktopOnly');
    const { listProjectStarters } = await import('./projectStarters');
    const doc = (await listProjectStarters()).find(({ id }) => id === starterId)?.document;
    const scaffold = doc?.manifest.install?.nodeScaffold;
    if (!doc || !scaffold) throw new Error('err.desktopOnly');
    const prefix = `${project.path}/`;
    const key = `${prefix}${starterId}.json`;
    const marker = demoProjectFiles.get(key);
    if (!marker?.includes('"status":"pending"')) throw new Error('err.installNotPrepared');
    const custom = variant?.startsWith('custom:') ? variant.slice('custom:'.length) : undefined;
    const template = variant ? scaffold.templates.find(({ id }) => id === variant) : scaffold.templates[0];
    if (custom !== undefined ? !scaffold.customTemplate || !customScaffoldPreset(custom) : !template)
      throw new Error('err.installProjectVariant');
    const options = scaffoldOptions ?? [];
    if (
      new Set(options).size !== options.length ||
      options.some((id) => !scaffold.options?.items.some((item) => item.id === id))
    )
      throw new Error('err.installProjectVariant');
    const scripts = Object.fromEntries(
      doc.manifest.nodeTools?.actions.map(({ script }) => [script, '']) ?? [],
    );
    demoProjectFiles.set(`${prefix}package.json`, JSON.stringify({ name: project.domain, scripts }));
    for (const file of doc.manifest.nodeTools?.configFiles ?? []) demoProjectFiles.set(prefix + file, '');
    for (const [file, asset] of Object.entries(template?.files ?? {}))
      demoProjectFiles.set(prefix + file, doc.assets[asset] ?? '');
    demoProjectFiles.set(key, marker.replace('"status":"pending"', '"status":"installed"'));
    onProgress({ phase: 'publishing', output: '' });
    return { backupPath: `C:\\OSPanel\\backups\\starters\\${starterId}-${project.domain}` };
  }
  const { Channel } = await import('@tauri-apps/api/core');
  const channel = new Channel<StarterInstallProgress>();
  channel.onmessage = onProgress;
  return invoke('install_project_starter', {
    starterId,
    ...projectFileArgs(project),
    onProgress: channel,
    ...(approvedModuleStarts?.length ? { approvedModuleStarts } : {}),
    ...(setupInputs ? { setupInputs } : {}),
    ...(variant ? { variant } : {}),
    ...(language ? { language } : {}),
    ...(scaffoldOptions?.length ? { scaffoldOptions } : {}),
  });
}

export async function renameProject(project: OsPanelProject, newDomain: string): Promise<RenamedProject> {
  const domain = normalizeProjectDomain(newDomain);
  if (!domain) throw new Error('err.invalidDomain');
  if (isTauri())
    return invoke<RenamedProject>('rename_project', {
      domain: project.domain,
      newDomain: domain,
      path: project.path,
      ...customPathArgs(),
    });
  throw new Error('err.desktopOnly');
}

// Ensure the configured panel process exists, even while its HTTP API is still starting.
export async function startOsPanel(path = settingsStorage.getItem('ospanel.path') ?? ''): Promise<void> {
  if (isTauri()) {
    await invoke('start_ospanel', { customPath: path });
    return;
  }
  throw new Error('err.desktopOnly');
}

// Panel restart: osp.bat exit, then ospanel.exe. At startup the panel
// rescans home/ — the created domains make it into its project list.
export async function restartOsPanel(): Promise<void> {
  if (isTauri()) {
    await invoke('restart_ospanel', customPathArgs());
    return;
  }

  throw new Error('err.desktopOnly');
}

const PANEL_READY_TIMEOUT_MS = 30_000;
const PANEL_READY_POLL_MS = 500;

// The native restart returns as soon as ospanel.exe has been spawned, but its HTTP API answers
// a few seconds later. A service command sent inside that window would be lost, so callers keep
// the panel locked until the API is back. The wait is bounded: a panel that never returns must
// not leave the actions blocked forever.
export async function waitForPanelReady(
  options: {
    timeoutMs?: number;
    pollMs?: number;
    probe?: () => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  const probe = options.probe ?? panelOnline;
  const pollMs = options.pollMs ?? PANEL_READY_POLL_MS;
  const timeoutMs = options.timeoutMs ?? PANEL_READY_TIMEOUT_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;

  do {
    await sleep(pollMs);
    try {
      if (await probe()) return true;
    } catch {
      // A rejected probe means the API is not up yet — keep waiting until the timeout.
    }
  } while (Date.now() < deadline);

  return false;
}

export type ProjectDeletionDatabase = WorkspaceDatabase & { profile?: string };
export type ProjectDatabaseChoice = { target: ProjectDeletionDatabase; remove: boolean };
export type ProjectDeletionResult = { cleanupPath?: string | null };
export type ProjectDeletionPreview =
  | { kind: 'project'; database: ProjectDeletionDatabase | null }
  | { kind: 'subdomain'; folder: string; revision: string };

export async function previewProjectDeletion(
  project: Pick<OsPanelProject, 'domain' | 'path'>,
): Promise<ProjectDeletionPreview> {
  if (isTauri()) {
    return invoke('preview_project_deletion', projectFileArgs(project));
  }
  const database = demoProjectDatabases.get(project.path);
  return {
    kind: 'project',
    database: database && database.engine !== 'sqlite' ? { ...database, profile: 'default' } : null,
  };
}

export async function deleteProject(
  domain: string,
  database?: ProjectDatabaseChoice,
  baseDir?: string,
  subdomainRevision?: string,
): Promise<ProjectDeletionResult> {
  if (isTauri()) {
    return invoke('delete_project', { domain, database, baseDir, subdomainRevision, ...customPathArgs() });
  }

  throw new Error('err.desktopOnly');
}

// Editors found in standard installation locations — for the "Open in" menu item.
export type EditorInfo = { id: string; name: string; exe?: string };

export async function listProjectEditors(project: OsPanelProject): Promise<EditorInfo[]> {
  if (isTauri()) return invoke<EditorInfo[]>('list_project_editors', projectFileArgs(project));
  const [global, local] = await Promise.all([readMenu(), readProjectMenu(project)]);
  return [
    ...global.items.map((item) => ({ ...item, id: `global:${item.id}` })),
    ...local.items.map((item) => ({ ...item, id: `project:${item.id}` })),
  ]
    .filter((item) => item.fields.command?.includes('{base_dir}') && item.fields.enabled !== 'off')
    .map((item) => ({ id: item.id, name: item.fields.caption ?? '' }));
}

export async function openProjectEditor(project: OsPanelProject, editorId: string): Promise<void> {
  if (isTauri()) {
    await invoke('open_project_editor', { ...projectFileArgs(project), editorId });
    return;
  }
  throw new Error('err.desktopOnly');
}

export async function listEditors(): Promise<EditorInfo[]> {
  if (isTauri()) return invoke<EditorInfo[]>('list_editors');

  return [{ id: 'vscode', name: 'VS Code' }];
}

export async function openInEditor(editorId: string, path: string): Promise<void> {
  if (isTauri()) {
    await invoke('open_in_editor', { editorId, path, ...customPathArgs() });
    return;
  }

  throw new Error('err.desktopOnly');
}
