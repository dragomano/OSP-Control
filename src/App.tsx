import {
  ArrowUpRight,
  ChevronRight,
  CircleHelp,
  Code2,
  Copy,
  Database,
  FileCode2,
  FileInput,
  FolderOpen,
  Languages,
  Layers,
  Leaf,
  ListTree,
  MessagesSquare,
  Monitor,
  Moon,
  Network,
  Plus,
  Search,
  Settings2,
  Sun,
} from 'lucide-react';
import {
  type ComponentType,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppUpdateButton, AppUpdatesProvider } from './appUpdates';
import { APP_NAME, APP_VERSION } from './brand';
import { applyColorTheme, COLOR_THEMES, colorThemeId, colorThemeIsLight } from './colorThemes';
import { ConfirmDialog } from './components/dialogs/ConfirmDialog';
import { type NamedSearchAction, QuickSearch, type SearchAction } from './components/dialogs/QuickSearch';
import { Addons, type AddonsView } from './components/pages/Addons';
import { Overview } from './components/pages/Overview';
import { type ProjectShortcut, Projects } from './components/pages/Projects';
import type { ProjectWorkspaceState } from './components/pages/ProjectWorkspace';
import { Services, serviceRowId } from './components/pages/Services';
import { Settings } from './components/pages/Settings';
import {
  iconForService,
  NARROW_WINDOW_QUERY,
  navItems,
  type Page,
  SERVICE_TOAST_KEYS,
  type Service,
  type SettingsTab,
  type ToastAction,
} from './components/shared';
import { type BackupFilter, Backups } from './components/tables/Backups';
import { buildActivityRows, Logs, logAliasesFromTranslator } from './components/tables/Logs';
import { Badge, Button, ButtonLink, EmptyState, NavItem, Notice, Select } from './components/ui';
import { CornerNotice } from './components/widgets/CornerNotice';
import { SettingsStorageError } from './components/widgets/SettingsStorageError';
import { Toast, type ToastNotification } from './components/widgets/Toast';
import {
  applyDocumentLocale,
  BASE_LANG,
  EMBEDDED_LANGS,
  embeddedDict,
  embeddedLocale,
  errorText,
  I18nContext,
  LOCALES_UPDATED_EVENT,
  type LocaleInfo,
  langDisplayName,
  loadLocaleDict,
  loadLocaleList,
  localeIssues,
  makePlural,
  makeTranslator,
  preferredLang,
} from './i18n';
import { useModuleRamHistory } from './moduleRam';
import { ModuleUpdatesProvider } from './moduleUpdates';
import { NODE_PACKAGE_MANAGERS } from './nodePackageManagers';
import {
  activateModuleProfile,
  askConfirm,
  autostartFromProjects,
  type CreatedProject,
  clearLogs,
  type DocumentationTopic,
  deleteProject,
  discoverOsPanel,
  fetchLogTail,
  fetchOverviewMetrics,
  findProjectLogSource,
  getMailUnreadCount,
  getProjectModuleOptions,
  getUserInfo,
  isDesktopApp,
  type LogSource,
  listLogSources,
  type OsPanelProject,
  type OsPanelSnapshot,
  type OverviewMetrics,
  openDocumentation as openDocumentationWindow,
  openInBrowser,
  openPanelFolder,
  openProjectConsole,
  openProjectFolder,
  openProjectInBrowser,
  type ProjectDatabaseChoice,
  panelOnline,
  previewProjectDeletion,
  readProjectWorkspace,
  refreshService,
  removeModule,
  requestAppConfirmWithOption,
  restartOsPanel,
  restoreModule,
  saveProjectFile,
  setWindowBackdrop,
  startOsPanel,
  type WindowBackdrop,
  waitForPanelReady,
} from './ospanel';
import { displayProjectDomain } from './projectDomain';
import { mergePanelProjects, type SavedProjectEdits } from './projectSnapshot';
import { listProjectStarters } from './projectStarters';
import {
  BUILTIN_STARTERS,
  missingRuntimeAddon,
  type RuntimeAddon,
  type StarterEntry,
  starterText,
} from './projectTemplates';
import { type ProjectLogTarget, patchProjectIni, projectLogSource } from './projectWorkspace';
import {
  CODE_FONT_KEY,
  GITHUB_STAR_DISMISSED_KEY,
  hasPendingSettings,
  settingsStorage,
  WINDOW_BACKDROP_KEY,
} from './settingsStorage';
import {
  applyAccentTheme,
  applyCodeFont,
  applyFont,
  applyUiScale,
  type ThemeMode,
  useSystemPrefersLight,
} from './theme';
import { type TrayAppAction, type TrayAppState, useTrayBridge } from './tray/bridge';
import { useWindowIdle } from './windowIdle';

export { buildActivityRows } from './components/tables/Logs';

// Load the configuration page and its syntax highlighter only when the page is opened.
const Configs = lazy(() =>
  import('./components/tables/Configs').then((module) => ({ default: module.Configs })),
);
const ModuleProfilesDialog = lazy(() =>
  import('./components/dialogs/ModuleProfilesDialog').then((module) => ({
    default: module.ModuleProfilesDialog,
  })),
);
const PhpComponentsDialog = lazy(() =>
  import('./components/dialogs/PhpComponentsDialog').then((module) => ({
    default: module.PhpComponentsDialog,
  })),
);
const MenuEditor = lazy(() =>
  import('./components/pages/MenuEditor').then((module) => ({ default: module.MenuEditor })),
);
const Mail = lazy(() => import('./components/pages/Mail').then((module) => ({ default: module.Mail })));

const initialLang = (): string =>
  settingsStorage.getItem('ospanel.lang') ?? preferredLang(EMBEDDED_LANGS) ?? BASE_LANG;

const REPOSITORY_URL = 'https://github.com/dragomano/OSP-Control';
const DISCUSSION_LINKS = [
  {
    href: `${REPOSITORY_URL}/discussions`,
    action: 'nav.ideasAction',
    label: 'nav.ideasLinkLabel',
    openFailed: 'nav.ideasOpenFailed',
    brand: 'github',
  },
  {
    href: 'https://t.me/+JAN2xpX1qR43ODdi',
    action: 'nav.ideasTelegramAction',
    label: 'nav.ideasTelegramAction',
    openFailed: 'nav.ideasTelegramOpenFailed',
    brand: 'telegram',
  },
];

const DOCUMENTATION_ANCHORS: Partial<Record<DocumentationTopic, { localized: string; default: string }>> = {
  installation: { localized: '#рекомендации-по-установке', default: '#installation-recommendations' },
  sysprep: { localized: '#установка', default: '#system-preparation-tool' },
  vpn: { localized: '#установка', default: '#vpnproxy-configuration' },
  ssl: { localized: '#импорт-корневого-ssl-сертификата', default: '#importing-the-root-ssl-certificate' },
  projectsCli: { localized: '#смена-среды', default: '#switching-between-projects' },
  modules: { localized: '#подключение-к-модулям', default: '#connecting-to-modules' },
  xdebug: { localized: '#как-включить-расширение-xdebug', default: '#how-to-enable-the-xdebug-extension' },
};

export function documentationUrlFor(lang: string, topic?: DocumentationTopic): string {
  const localized = ['ru', 'uk', 'be'].includes(lang.toLowerCase().split(/[-_]/)[0]);
  const base = `https://github.com/OSPanel/OpenServerPanel/wiki${localized ? '/Документация' : ''}`;
  const anchor = topic ? DOCUMENTATION_ANCHORS[topic]?.[localized ? 'localized' : 'default'] : undefined;
  return `${base}${anchor ?? ''}`;
}

// Hotkeys like "/" must not fire while the user is typing into a text field.
const isTypingTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable);

export type AppView = {
  page: Page;
  addonsView: AddonsView;
  theme: ThemeMode;
  palette: string;
  lang: string;
  navigate: (page: Page) => void;
  changeTheme: (theme: ThemeMode) => void;
  changePalette: (id: string) => void;
  changeLang: (lang: string) => void;
};

export type SavedMainView = {
  page: Page;
  settingsTab: SettingsTab;
  projectEdits: SavedProjectEdits;
  projectWorkspace?: ProjectWorkspaceState['view'];
  darkMica?: boolean;
  preparedBackdrop?: WindowBackdrop;
};
export type AppProps = {
  initialPage?: Page;
  initialAddonsView?: AddonsView;
  initialLocale?: {
    lang: string;
    locales?: LocaleInfo[];
    loaded: Awaited<ReturnType<typeof loadLocaleDict>>;
  };
  restoredView?: SavedMainView;
  ViewSync?: ComponentType<{ state: AppView }>;
};

function App({
  initialPage = 'overview',
  initialAddonsView = 'addons',
  initialLocale,
  restoredView,
  ViewSync,
}: AppProps) {
  const [page, setPage] = useState<Page>(restoredView?.page ?? initialPage);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocus, setSearchFocus] = useState<{ id: string }>();
  const [searchStarters, setSearchStarters] = useState<StarterEntry[]>([]);
  const [searchRuntimeAddons, setSearchRuntimeAddons] = useState<RuntimeAddon[]>([]);
  const [addonsView, setAddonsView] = useState<AddonsView>(initialAddonsView);
  useEffect(() => {
    if (page !== 'addons') setAddonsView('addons');
  }, [page]);
  useEffect(() => {
    if (!searchOpen) {
      setSearchStarters([]);
      setSearchRuntimeAddons([]);
      return;
    }

    let active = true;
    void listProjectStarters()
      .then((entries) => {
        if (active) setSearchStarters(entries);
      })
      .catch(() => {});
    void getProjectModuleOptions()
      .then(({ runtimeAddons }) => {
        if (active) setSearchRuntimeAddons(runtimeAddons ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [searchOpen]);
  const [profileService, setProfileService] = useState<Service | null>(null);
  const [componentsModule, setComponentsModule] = useState<string | null>(null);
  const [menuVisited, setMenuVisited] = useState(false);
  const [backupFilter, setBackupFilter] = useState<BackupFilter>('all');
  const [menuState, setMenuState] = useState({ dirty: false, busy: false });
  const [projectState, setProjectState] = useState<ProjectWorkspaceState>({
    dirty: false,
    busy: false,
    view: restoredView?.projectWorkspace,
  });
  const [projectsVisited, setProjectsVisited] = useState(false);
  useEffect(() => {
    if (page === 'projects') setProjectsVisited(true);
  }, [page]);
  const [projectShortcut, setProjectShortcut] = useState<ProjectShortcut | undefined>(() =>
    restoredView?.projectWorkspace
      ? { kind: 'settings', domain: restoredView.projectWorkspace.project }
      : undefined,
  );
  const openProjectShortcut = useCallback((shortcut: ProjectShortcut) => {
    setPage('projects');
    setProjectShortcut(shortcut);
    setSearchOpen(false);
  }, []);
  const openProjectSettings = useCallback(
    (domain: string) => openProjectShortcut({ kind: 'settings', domain }),
    [openProjectShortcut],
  );
  const [menuReloadVersion, setMenuReloadVersion] = useState(0);
  const [menuRestoring, setMenuRestoring] = useState(false);
  useEffect(() => {
    if (page === 'menu') setMenuVisited(true);
  }, [page]);
  const [services, setServices] = useState<Service[]>([]);
  const [projects, setProjects] = useState<OsPanelProject[]>([]);
  const [snapshot, setSnapshot] = useState<OsPanelSnapshot | null>(null);
  const [unavailablePath, setUnavailablePath] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [toast, setToast] = useState<ToastNotification | null>(null);
  const [actionToast, setActionToast] = useState<ToastNotification | null>(null);
  const [githubStarVisible, setGithubStarVisible] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const stored = settingsStorage.getItem('ospanel.theme');
    return stored === 'dark' || stored === 'light' ? stored : 'system';
  });
  const [windowBackdrop, setBackdropPreference] = useState<WindowBackdrop>(() => {
    const stored = settingsStorage.getItem(WINDOW_BACKDROP_KEY);
    return stored === 'mica' || stored === 'acrylic' ? stored : 'solid';
  });
  const [backdropState, setBackdropState] = useState<{
    value: WindowBackdrop;
    dark: boolean;
    failed: boolean;
  }>({
    value: restoredView?.preparedBackdrop ?? 'solid',
    dark: restoredView?.preparedBackdrop === 'mica' && restoredView.darkMica === true,
    failed: false,
  });
  const systemLight = useSystemPrefersLight();
  const [colorTheme, setColorTheme] = useState(() =>
    colorThemeId(settingsStorage.getItem('ospanel.colorTheme')),
  );
  const isLight = colorThemeIsLight(colorTheme, themeMode, systemLight);
  const darkMica = windowBackdrop === 'mica' && !isLight;
  useEffect(() => {
    if (backdropState.value === windowBackdrop && backdropState.dark === darkMica) return;
    let cancelled = false;
    void setWindowBackdrop(windowBackdrop, darkMica).then((applied) => {
      if (!cancelled) setBackdropState({ value: windowBackdrop, dark: darkMica, failed: !applied });
    });
    return () => {
      cancelled = true;
    };
  }, [windowBackdrop, darkMica, backdropState.value, backdropState.dark]);
  const { name: themeName, Overlay: ThemeOverlay } = COLOR_THEMES[colorTheme];
  const [accent, setAccent] = useState(() => settingsStorage.getItem('ospanel.accent') ?? 'blue');
  const [font, setFont] = useState(() => settingsStorage.getItem('ospanel.font') ?? 'dm-sans');
  const [codeFont, setCodeFont] = useState(() => settingsStorage.getItem(CODE_FONT_KEY) ?? '');
  const [scale, setScale] = useState(() => Number(settingsStorage.getItem('ospanel.scale') ?? 100));
  const [lang, setLang] = useState(() => initialLocale?.lang ?? initialLang());
  const documentationUrl = documentationUrlFor(lang);
  // The current language code for async checks (refreshLocales) that need the
  // current selection without crossing callback dependencies.
  const langRef = useRef(lang);

  const startupDict = useRef(initialLocale?.loaded);
  const [{ dict, dir }, setLocale] = useState(() => initialLocale?.loaded ?? embeddedLocale(lang));
  const [locales, setLocales] = useState<LocaleInfo[]>(
    () => initialLocale?.locales ?? EMBEDDED_LANGS.map((code) => ({ code, name: langDisplayName(code) })),
  );
  const [settingsTab, setSettingsTab] = useState<SettingsTab>(restoredView?.settingsTab ?? 'general');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => settingsStorage.getItem('ospanel.sidebar') === '1',
  );
  // A narrow window (in the desktop app also at an increased scale) forces the sidebar
  // into the icon rail so the main area does not shrink into horizontal scrolling.
  const [narrowWindow, setNarrowWindow] = useState(() => window.matchMedia(NARROW_WINDOW_QUERY).matches);

  useEffect(() => {
    const media = window.matchMedia(NARROW_WINDOW_QUERY);
    const onChange = (event: MediaQueryListEvent) => setNarrowWindow(event.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  const sidebarNarrow = sidebarCollapsed || narrowWindow;
  const [userName, setUserName] = useState('');
  const [metrics, setMetrics] = useState<OverviewMetrics | null>(null);
  const [portsChecking, setPortsChecking] = useState(false);
  const ramHistory = useModuleRamHistory(snapshot?.path ?? null, page === 'overview');
  const [activityLines, setActivityLines] = useState<string[] | null>(null);
  const [logSources, setLogSources] = useState<LogSource[]>([]);
  const [logCatalogState, setLogCatalogState] = useState<'loading' | 'ready' | 'unavailable'>('unavailable');
  const [logSource, setLogSource] = useState('general.log');
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logReading, setLogReading] = useState(false);
  const [logAuto, setLogAuto] = useState(false);
  const [logClearing, setLogClearing] = useState(false);
  const logClearingRef = useRef(false);
  const logSourceRef = useRef(logSource);
  const logSourcesRequestRef = useRef(0);
  const openedProjectLog = useRef<
    { source: LogSource; baseDir: string; target: ProjectLogTarget } | undefined
  >(undefined);
  logSourceRef.current = logSource;
  // Local edits to the project list: the panel rescans home/ only at its own startup,
  // so created and deleted domains diverge from the API data until a restart.
  const localAddedRef = useRef(new Map(restoredView?.projectEdits.added));
  const localDeletedRef = useRef(new Set(restoredView?.projectEdits.deleted));
  const deletingProjectsRef = useRef(new Set<string>());
  // Local TLS toggles: project.ini is written immediately, but the panel API keeps the old
  // tls_enabled until a restart, so the chosen state is kept here until the API catches up.
  const localSslRef = useRef(new Map(restoredView?.projectEdits.ssl));
  const snapshotRequestRef = useRef(0);
  const metricsRequestRef = useRef(0);
  const activityRequestRef = useRef(0);
  const logRequestRef = useRef(0);
  const inFlightServicesRef = useRef(new Set<string>());
  const panelRestartRef = useRef(false);
  const panelStartupRef = useRef<Promise<boolean> | null>(null);
  const [panelStarting, setPanelStarting] = useState(() => isDesktopApp());
  const panelStartingRef = useRef(panelStarting);
  const updateBusyRef = useRef(false);
  const autostartBusyRef = useRef(false);
  const [autostartBusy, setAutostartBusy] = useState(false);
  const [moduleUpdating, setModuleUpdating] = useState(false);
  const [appUpdating, setAppUpdating] = useState(false);
  const appUpdatingRef = useRef(false);
  const onAppUpdateBusy = useCallback((busy: boolean) => {
    appUpdatingRef.current = busy;
    setAppUpdating(busy);
  }, []);
  const onUpdateBusy = useCallback((busy: boolean) => {
    updateBusyRef.current = busy;
    setModuleUpdating(busy);
  }, []);
  // Busy state for the UI: the names of services with an unfinished command, and the panel
  // restart. Both are mirrors of the refs above — the refs guard against a synchronous repeat
  // (two clicks before the next render), the state drives the disabled controls.
  const [pendingServices, setPendingServices] = useState<ReadonlySet<string>>(() => new Set());
  const [changingModule, setChangingModule] = useState(false);
  const [panelRestarting, setPanelRestarting] = useState(false);
  // Locale loads share one ordering per kind of resource: the request that started
  // last wins, so a slow response for a previous language (a rapid switch) or an
  // extra focus reload cannot overwrite the dictionary/list of the current choice.
  const localeDictRequestRef = useRef(0);
  const localeListRequestRef = useRef(0);
  const runningCount = services.filter((service) => service.status === 'running').length;
  const t = useMemo(() => makeTranslator(dict, embeddedDict(BASE_LANG)), [dict]);
  const logAliases = useMemo(() => logAliasesFromTranslator(t), [t]);
  // Counter for the "Logs" badge: errors in the tail of the active log, counted over
  // merged events — matches the number on the "Errors" tab.
  const logErrors = useMemo(
    () => buildActivityRows(logLines, logAliases).filter((event) => event.level === 'error').length,
    [logAliases, logLines],
  );
  const [mailUnreadState, setMailUnreadState] = useState<{ installation: string; count: number } | null>(
    null,
  );
  const [mailUnreadRevision, setMailUnreadRevision] = useState(0);
  const mailInstallation = snapshot?.panelRunning ? snapshot.path : null;
  const mailUnread = mailUnreadState?.installation === mailInstallation ? mailUnreadState.count : 0;
  const refreshMailUnread = useCallback(() => setMailUnreadRevision((value) => value + 1), []);
  const notify = useCallback((message: string, action?: ToastAction) => {
    if (settingsStorage.getItem('ospanel.notify') === '0') return;
    const showToast = action ? setActionToast : setToast;
    showToast({ message, action });
  }, []);
  const dismissToast = useCallback((notification: ToastNotification) => {
    setToast((current) => (current === notification ? null : current));
  }, []);
  const dismissActionToast = useCallback((notification: ToastNotification) => {
    setActionToast((current) => (current === notification ? null : current));
  }, []);
  const showGithubStar = () => {
    if (
      settingsStorage.getItem('ospanel.notify') !== '0' &&
      settingsStorage.getItem(GITHUB_STAR_DISMISSED_KEY) !== '1'
    ) {
      setGithubStarVisible(true);
    }
  };
  const dismissGithubStar = () => {
    settingsStorage.setItem(GITHUB_STAR_DISMISSED_KEY, '1');
    setGithubStarVisible(false);
  };

  // Pluralization: picks the <key>.one/.few/.many/.other form by language and count.
  // The dictionary is passed as the third argument — forms come from it, not from the base language.
  const plural = useMemo(() => makePlural(t, lang, dict), [t, lang, dict]);
  const i18n = useMemo(() => ({ lang, dir, t, plural }), [lang, dir, t, plural]);
  // Name from the system; while it is not loaded or empty — a localized fallback.
  const userNameDisplay = userName || t('nav.userFallback');
  // Tail of the panel log for "Recent activity" on the overview page.
  const loadActivity = useCallback(async () => {
    if (logClearingRef.current) return;
    const request = ++activityRequestRef.current;
    try {
      // 60 lines: error blocks get merged, so 3 events need a longer tail than the line count.
      const lines = await fetchLogTail('general.log', 60);
      if (request === activityRequestRef.current) setActivityLines(lines);
    } catch {
      if (request === activityRequestRef.current) setActivityLines([]);
    }
  }, []);

  const loadOverviewMetrics = useCallback(async (recheckingPorts = false) => {
    const request = ++metricsRequestRef.current;
    if (recheckingPorts) setPortsChecking(true);
    const next = await fetchOverviewMetrics().catch(() => null);
    if (request !== metricsRequestRef.current) return;
    setMetrics(next);
    setPortsChecking(false);
  }, []);

  const loadSnapshot = useCallback(async (): Promise<boolean> => {
    const request = ++snapshotRequestRef.current;
    const metricsRequest = metricsRequestRef.current;
    try {
      const next = await discoverOsPanel();
      if (request !== snapshotRequestRef.current) return false;
      const invalidPath =
        next.source === 'tauri' && !next.detected ? settingsStorage.getItem('ospanel.path') : null;
      setUnavailablePath(invalidPath);
      const nextServices = next.services.map((service) => ({
        ...service,
        icon: iconForService(service.kind),
      }));
      const mergedProjects =
        next.projects &&
        mergePanelProjects(next.projects, {
          added: localAddedRef.current,
          deleted: localDeletedRef.current,
          ssl: localSslRef.current,
        });
      setSnapshot(next);
      // A completed module action can make this discovery result stale while it is loading.
      if (metricsRequest === metricsRequestRef.current) setServices(nextServices);
      if (mergedProjects) setProjects(mergedProjects);
      void loadActivity();
      await loadOverviewMetrics();
      return request === snapshotRequestRef.current && !invalidPath;
    } catch {
      if (request === snapshotRequestRef.current) notify(t('common.snapshotFailed'));
      return false;
    }
  }, [loadActivity, loadOverviewMetrics, notify, t]);

  useEffect(() => {
    if (page !== 'services' || !isDesktopApp()) return;
    const refresh = () => void loadSnapshot();
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [loadSnapshot, page]);

  // The single owner of the panel restart: "Restart all" and the project toast action both
  // go through it, so one lock covers every entry point. The panel is blocked until its API
  // answers again — the native command returns as soon as the new process is spawned, and a
  // service command sent in that window would be lost.
  const restartPanelNow = async (toastKey: string, errorKey: string): Promise<boolean> => {
    if (
      panelStartingRef.current ||
      panelRestartRef.current ||
      updateBusyRef.current ||
      appUpdatingRef.current ||
      autostartBusyRef.current ||
      inFlightServicesRef.current.size > 0
    )
      return false;
    panelRestartRef.current = true;
    setPanelRestarting(true);
    try {
      await restartOsPanel();
      notify(t(toastKey));
      await waitForPanelReady();
      // The panel rescans home/ while starting, so the projects it has learned are picked up
      // here; a later pass covers a scan that finishes after the API came up.
      void loadSnapshot();
      window.setTimeout(() => void loadSnapshot(), 5000);
      return true;
    } catch (error) {
      notify(errorText(t, error, errorKey));
      return false;
    } finally {
      panelRestartRef.current = false;
      setPanelRestarting(false);
    }
  };

  // A created project is shown in the list right away: the live panel API scans
  // home/ only at its own startup and does not see new domains on disk.
  const addProject = (created: CreatedProject) => {
    const project: OsPanelProject = {
      domain: created.domain,
      path: created.path,
      php: created.php,
      type: created.http,
      ssl: created.ssl,
      tls: created.ssl ? 'on' : 'off',
    };
    localAddedRef.current.set(created.domain.toLowerCase(), project);
    setProjects((current) => [
      ...current.filter((item) => item.domain.toLowerCase() !== created.domain.toLowerCase()),
      project,
    ]);
  };

  // The panel can keep returning the removed domain until its next restart.
  const removeProject = async (domain: string) => {
    const key = domain.toLowerCase();
    const project = projects.find((item) => item.domain.toLowerCase() === key);
    if (!project || deletingProjectsRef.current.has(key)) return;
    deletingProjectsRef.current.add(key);
    try {
      const preview = await previewProjectDeletion(project);
      const subdomain = preview.kind === 'subdomain';
      const displayDomain = displayProjectDomain(domain);
      const message = subdomain
        ? t('projects.deleteSubdomainConfirm', { domain: displayDomain, path: preview.folder })
        : t('projects.deleteConfirm', { domain: displayDomain });
      const title = t('common.confirmTitle');
      let choice: ProjectDatabaseChoice | undefined;
      if (preview.kind === 'project' && preview.database) {
        const target = preview.database;
        const { name, engine, profile } = target;
        const option = t('projects.deleteDatabaseOption', { name, engine, profile: profile ?? '' });
        const remove = await requestAppConfirmWithOption(message, title, option);
        if (remove === null) return;
        choice = { target, remove };
      } else if (!(await askConfirm(message, title))) {
        return;
      }

      const result = await deleteProject(
        domain,
        choice,
        project.path,
        subdomain ? preview.revision : undefined,
      );
      localDeletedRef.current.add(key);
      localAddedRef.current.delete(key);
      localSslRef.current.delete(key);
      setProjects((current) => current.filter((item) => item.domain.toLowerCase() !== key));
      notify(
        t(subdomain ? 'projects.toastSubdomainDeleted' : 'projects.toastDeleted', { domain: displayDomain }),
        {
          label: t('projects.restartPanel'),
          run: () => void restartPanel(),
        },
      );
      if (result.cleanupPath) notify(t('projects.toastDeleteCleanup', { path: result.cleanupPath }));
    } catch (error) {
      notify(errorText(t, error, 'projects.toastDeleteFailed'));
    } finally {
      deletingProjectsRef.current.delete(key);
    }
  };

  const projectRenamed = (domain: string, renamed: OsPanelProject) => {
    const oldKey = domain.toLowerCase();
    const newKey = renamed.domain.toLowerCase();
    localDeletedRef.current.add(oldKey);
    localDeletedRef.current.delete(newKey);
    localAddedRef.current.delete(oldKey);
    localAddedRef.current.set(newKey, renamed);
    const ssl = localSslRef.current.get(oldKey);
    localSslRef.current.delete(oldKey);
    if (ssl !== undefined) localSslRef.current.set(newKey, ssl);
    setProjects((current) =>
      current.map((project) => (project.domain.toLowerCase() === oldKey ? renamed : project)),
    );
  };

  // Quick TLS toggle from the project row: write tls_enabled to .osp/project.ini, show the
  // new state optimistically, and offer a panel restart so the vhost is regenerated.
  const toggleProjectSsl = async (domain: string, next: boolean) => {
    const key = domain.toLowerCase();
    try {
      const project = projects.find((item) => item.domain === domain);
      if (!project) return;
      const current = await readProjectWorkspace(project);
      await saveProjectFile(
        project,
        'project.ini',
        current.content,
        patchProjectIni(current.content, domain, { tls_enabled: next ? 'on' : 'off' }),
      );
      localSslRef.current.set(key, next);
      const local = localAddedRef.current.get(key);
      if (local) localAddedRef.current.set(key, { ...local, ssl: next, tls: next ? 'on' : 'off' });
      setProjects((list) =>
        list.map((item) =>
          item.domain.toLowerCase() === key ? { ...item, ssl: next, tls: next ? 'on' : 'off' } : item,
        ),
      );
      notify(
        t(next ? 'projects.toastSslOn' : 'projects.toastSslOff', { domain: displayProjectDomain(domain) }),
        {
          label: t('projects.restartPanel'),
          run: () => void restartPanel(),
        },
      );
    } catch (error) {
      notify(errorText(t, error, 'projects.toastSslFailed'));
    }
  };

  // Panel restart via the toast button: at startup the panel rescans home/
  // and adds the created domain to its project list.
  const restartPanel = async () => {
    if (panelRestartRef.current) return;
    if (!(await askConfirm(t('projects.restartPanelConfirm'), t('common.confirmTitle')))) return;
    await restartPanelNow('projects.toastPanelRestarting', 'projects.toastPanelRestartFailed');
  };

  // Live panel status: a lightweight HTTP API poll every 5 seconds and on returning
  // to the window. A status change rereads the whole snapshot — services, projects
  // and metrics sync with the panel's real state.
  const panelOnlineRef = useRef<boolean | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: polling starts once on mount — restarting the interval on language change is not needed
  useEffect(() => {
    if (!isDesktopApp()) return;

    let cancelled = false;
    const poll = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        const online = await panelOnline();
        if (cancelled) return;
        const previous = panelOnlineRef.current;
        panelOnlineRef.current = online;
        setSnapshot((current) =>
          current && current.panelRunning !== online ? { ...current, panelRunning: online } : current,
        );
        if (previous !== null && previous !== online) void loadSnapshot();
      } catch {
        // Keep the last known status without a toast; a later status change reloads the snapshot.
      }
    };

    const onVisibility = () => void poll();
    void poll();
    const timer = window.setInterval(() => void poll(), 5000);

    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
    // Install once on mount; this poll retains the initial loadSnapshot callback.
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Opening a message refreshes the count immediately.
  useEffect(() => {
    if (!mailInstallation) {
      setMailUnreadState(null);
      return;
    }
    const installation = mailInstallation;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      if (document.visibilityState !== 'hidden') {
        const count = await getMailUnreadCount(installation).catch(() => 0);
        if (cancelled) return;
        setMailUnreadState((current) =>
          current?.installation === installation && current.count === count
            ? current
            : { installation, count },
        );
      }
      timer = window.setTimeout(() => void poll(), 5000);
    };
    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mailInstallation, mailUnreadRevision]);

  // The log tail loading lives in App so the "Logs" badge and the page show the same data.
  const loadLogTail = useCallback(
    async (silent = false, source = logSourceRef.current) => {
      if (logClearingRef.current) return;
      const request = ++logRequestRef.current;
      setLogReading(true);

      try {
        const lines = await fetchLogTail(source, 300);
        if (request === logRequestRef.current && source === logSourceRef.current) setLogLines(lines);
      } catch (error) {
        if (!silent && request === logRequestRef.current && source === logSourceRef.current) {
          notify(errorText(t, error, 'logs.toastReadFailed'));
        }
      } finally {
        if (request === logRequestRef.current && source === logSourceRef.current) setLogReading(false);
      }
    },
    [notify, t],
  );

  const selectLogSource = useCallback((source: string) => {
    if (source === logSourceRef.current || logClearingRef.current) return;
    // Hide the previous file immediately and invalidate its pending reads.
    logSourceRef.current = source;
    logRequestRef.current += 1;
    setLogLines([]);
    setLogReading(true);
    setLogSource(source);
  }, []);

  const clearSelectedLogs = async (source: string | null): Promise<string | null> => {
    if (
      logClearingRef.current ||
      panelStartingRef.current ||
      panelRestartRef.current ||
      updateBusyRef.current ||
      appUpdatingRef.current ||
      autostartBusyRef.current ||
      inFlightServicesRef.current.size > 0
    )
      return t('err.updateBusy');
    logClearingRef.current = true;
    setLogClearing(true);
    panelRestartRef.current = true;
    setPanelRestarting(true);
    // Invalidate reads started before truncation, including the overview activity tail.
    logRequestRef.current += 1;
    activityRequestRef.current += 1;
    try {
      const count = await clearLogs(source);
      if (source === null || source === logSourceRef.current) setLogLines([]);
      if (source === null || source === 'general.log') setActivityLines([]);
      const target = logSources.find(({ name }) => name === source);
      notify(
        source === null
          ? t('logs.toastAllCleared', { count })
          : t('logs.toastCleared', { source: target?.projectPath ? target.label : source }),
      );
      return null;
    } catch (error) {
      return errorText(t, error, 'logs.toastClearFailed');
    } finally {
      logClearingRef.current = false;
      // Always reread: a bulk failure may have already cleared some of the files.
      await Promise.all([loadLogTail(true), loadActivity(), loadSnapshot()]);
      panelRestartRef.current = false;
      setPanelRestarting(false);
      setLogClearing(false);
    }
  };

  const loadLogSources = useCallback(async () => {
    const request = ++logSourcesRequestRef.current;
    setLogCatalogState('loading');
    try {
      const catalog = await listLogSources();
      if (request !== logSourcesRequestRef.current) return;
      const opened = openedProjectLog.current;
      const alias =
        opened?.source.php && opened.source.name === logSourceRef.current
          ? projectLogSource(catalog, opened.baseDir, opened.target)
          : undefined;
      // The catalog groups .user.ini files that use the same log. Keep the selected file's source ID
      // when the grouped entry still includes it, so loading the catalog does not reload the tail.
      const list =
        opened && alias && alias.projectPath === opened.source.projectPath
          ? catalog.map((item) => (item === alias ? { ...item, name: opened.source.name } : item))
          : catalog;
      setLogSources(list);
      setLogCatalogState('ready');
      if (list.length > 0 && !list.some((item) => item.name === logSourceRef.current)) {
        selectLogSource(list.find(({ name }) => name === 'general.log')?.name ?? list[0].name);
      }
    } catch (error) {
      if (request !== logSourcesRequestRef.current) return;
      setLogCatalogState('unavailable');
      notify(errorText(t, error, 'logs.toastSourcesFailed'));
    }
  }, [notify, selectLogSource, t]);

  const openProjectLog = async (project: OsPanelProject, target: ProjectLogTarget) => {
    const request = ++logSourcesRequestRef.current;
    try {
      const log = await findProjectLogSource(project, target);
      if (request !== logSourcesRequestRef.current) return;
      if (!log) {
        const domain = displayProjectDomain(target.domain);
        const source = target.kind === 'php' ? `${domain} · ${target.file}` : `${domain}_${target.kind}.log`;
        notify(t('err.logNotFound', { source }));
        return;
      }
      openedProjectLog.current = { source: log, baseDir: project.path, target };
      setLogSources((current) => {
        const previous = projectLogSource(current, project.path, target);
        return [log, ...current.filter((item) => item !== previous && item.name !== log.name)];
      });
      setLogCatalogState('loading');
      if (log.name === logSourceRef.current) void loadLogTail();
      else selectLogSource(log.name);
      setPage('logs');
    } catch (error) {
      if (request === logSourcesRequestRef.current) notify(errorText(t, error, 'logs.toastReadFailed'));
    }
  };

  useEffect(() => {
    void loadLogTail(false, logSource);
  }, [loadLogTail, logSource]);

  useEffect(() => {
    if (page === 'logs') void loadLogSources();
    else if (page !== 'projects') return;
    return () => {
      logSourcesRequestRef.current += 1;
    };
  }, [page, loadLogSources]);

  useEffect(() => {
    if (!logAuto) return;
    const id = window.setInterval(() => void loadLogTail(), 5000);
    return () => window.clearInterval(id);
  }, [logAuto, loadLogTail]);

  useEffect(() => {
    void (async () => {
      try {
        setUserName((await getUserInfo()).name);
      } catch {
        /* staying on the localized fallback */
      }
    })();
  }, []);

  // Apply the saved look (accent, font, UI scale) before the first paint, so the
  // initial frame already matches the user's settings instead of flashing the
  // defaults and then re-laying-out (zoom) after the first frame.
  useLayoutEffect(() => {
    applyAccentTheme(accent);
    applyColorTheme(colorTheme, isLight, accent);
    applyFont(font);
    applyUiScale(scale);
  }, [accent, font, scale, colorTheme, isLight]);

  useLayoutEffect(() => applyCodeFont(codeFont), [codeFont]);

  const changeLang = useCallback((code: string) => {
    if (langRef.current !== code) {
      langRef.current = code;
      startupDict.current = undefined;
      localeDictRequestRef.current++;
      setLang(code);
    }
    settingsStorage.setItem('ospanel.lang', code);
  }, []);

  const refreshLocales = useCallback(async () => {
    const request = ++localeListRequestRef.current;

    try {
      const list = await loadLocaleList();

      if (request !== localeListRequestRef.current) return; // a newer list load (focus/reload) supersedes this one

      setLocales(list);
      const current = langRef.current;
      const available = list.map((item) => item.code);

      // Only the disk catalog can confirm which system or saved languages are installed.
      if (!settingsStorage.getItem('ospanel.lang') || !available.includes(current)) {
        const fallback = preferredLang(available) ?? BASE_LANG;
        if (fallback !== current) changeLang(fallback);
      }
    } catch {
      /* Keep the last available locale list. */
    }
  }, [changeLang]);

  // The locale file is added and edited by the user: report every structural defect
  // against the base dictionary — missing or unknown keys, renamed {var} placeholders,
  // incomplete plural families. Each of them degrades the UI silently, so a single
  // toast lists the non-empty categories with a few key names as examples.
  const reportLocaleIssues = useCallback(
    (lang: string, loaded: Record<string, string>) => {
      if (!isDesktopApp()) return;

      const issues = localeIssues(loaded, embeddedDict(BASE_LANG), lang);
      const issueT = makeTranslator(loaded, embeddedDict(BASE_LANG));
      const sample = (keys: string[]) =>
        keys.slice(0, 3).join(', ') + (keys.length > 3 ? `, +${keys.length - 3}` : '');
      const parts: string[] = [];

      if (issues.missingKeys.length > 0)
        parts.push(issueT('settings.localeIssueMissingKeys', { keys: sample(issues.missingKeys) }));
      if (issues.unknownKeys.length > 0)
        parts.push(issueT('settings.localeIssueUnknownKeys', { keys: sample(issues.unknownKeys) }));
      if (issues.placeholderMismatches.length > 0)
        parts.push(
          issueT('settings.localeIssuePlaceholders', { keys: sample(issues.placeholderMismatches) }),
        );
      if (issues.incompletePlurals.length > 0)
        parts.push(issueT('settings.localeIssuePlurals', { keys: sample(issues.incompletePlurals) }));
      if (parts.length > 0) notify(issueT('settings.toastLocaleIssues', { issues: parts.join('; ') }));
    },
    [notify],
  );

  useEffect(() => {
    void (async () => {
      const request = ++localeDictRequestRef.current;

      try {
        const loaded = await (startupDict.current ?? loadLocaleDict(lang));

        if (request !== localeDictRequestRef.current) return;
        const { dict: next, fileUsed, broken } = loaded;
        setLocale(loaded);
        if (broken) {
          notify(makeTranslator(next, embeddedDict(BASE_LANG))('settings.toastLocaleBroken'));
        } else if (fileUsed) {
          reportLocaleIssues(lang, next);
        }
      } catch {
        /* staying on the current dictionary */
      }
    })();
  }, [lang, notify, reportLocaleIssues]);

  useEffect(() => {
    if (!initialLocale?.locales) void refreshLocales();
  }, [initialLocale?.locales, refreshLocales]);

  useEffect(() => {
    const onFocus = () => {
      void (async () => {
        const request = ++localeDictRequestRef.current;

        try {
          const { dict: next, dir } = await loadLocaleDict(lang);
          if (request !== localeDictRequestRef.current) return;
          setLocale({ dict: { ...next }, dir });
        } catch {
          /* the dictionary stays as is */
        }
      })();

      void refreshLocales();
    };

    window.addEventListener('focus', onFocus);
    window.addEventListener(LOCALES_UPDATED_EVENT, onFocus);

    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener(LOCALES_UPDATED_EVENT, onFocus);
    };
  }, [lang, refreshLocales]);

  useLayoutEffect(() => applyDocumentLocale(lang, dir), [lang, dir]);

  const changeTheme = useCallback((mode: ThemeMode) => {
    setThemeMode(mode);
    settingsStorage.setItem('ospanel.theme', mode);
  }, []);
  const changeWindowBackdrop = (value: WindowBackdrop) => {
    setBackdropPreference(value);
    settingsStorage.setItem(WINDOW_BACKDROP_KEY, value);
  };
  const changeColorTheme = useCallback((id: string) => {
    const next = colorThemeId(id);
    setColorTheme(next);
    settingsStorage.setItem('ospanel.colorTheme', next);
  }, []);

  // Mirrors one service into the pending set that drives the busy state in the UI.
  const setServicePending = (name: string, pending: boolean) => {
    setPendingServices((current) => {
      if (current.has(name) === pending) return current;
      const next = new Set(current);
      if (pending) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  const runServiceAction = async (
    service: Service,
    action: 'start' | 'stop' | 'restart',
    announce = true,
  ): Promise<boolean> => {
    // Starting or restarting the panel temporarily makes its API unavailable.
    if (
      panelStartingRef.current ||
      panelRestartRef.current ||
      updateBusyRef.current ||
      appUpdatingRef.current ||
      autostartBusyRef.current
    )
      return false;
    if (inFlightServicesRef.current.has(service.name)) return false;

    inFlightServicesRef.current.add(service.name);
    setServicePending(service.name, true);

    try {
      const updated = await refreshService(service.name, action);

      setServices((current) =>
        current.map((item) => (item.name === updated.name ? { ...updated, icon: item.icon } : item)),
      );
      void loadOverviewMetrics(true);

      if (announce) notify(t(SERVICE_TOAST_KEYS[action], { name: service.name }));

      return true;
    } catch (error) {
      if (announce) notify(errorText(t, error, 'services.toastFailed'));

      return false;
    } finally {
      inFlightServicesRef.current.delete(service.name);
      setServicePending(service.name, false);
    }
  };

  const restartAllServices = async (): Promise<void> => {
    await restartPanelNow('services.toastRestartedAll', 'services.toastFailed');
  };

  const changeModule = async (name: string, backupId?: string): Promise<boolean> => {
    if (
      panelStartingRef.current ||
      panelRestartRef.current ||
      updateBusyRef.current ||
      appUpdatingRef.current ||
      autostartBusyRef.current ||
      inFlightServicesRef.current.size > 0
    )
      return false;

    inFlightServicesRef.current.add(name);
    setServicePending(name, true);
    setChangingModule(true);
    try {
      if (backupId) {
        await restoreModule(backupId);
      } else {
        if (!(await askConfirm(t('services.removeConfirm', { name }), t('common.confirmTitle'))))
          return false;
        await removeModule(name);
      }
      await loadSnapshot();
      notify(
        t(backupId ? 'services.restored' : 'services.removed', { name }),
        snapshot?.panelRunning
          ? { label: t('projects.restartPanel'), run: () => void restartPanel() }
          : undefined,
      );
      return true;
    } catch (error) {
      await loadSnapshot();
      notify(errorText(t, error, backupId ? 'err.moduleRestoreFailed' : 'err.moduleRemovalFailed'));
      return false;
    } finally {
      inFlightServicesRef.current.delete(name);
      setServicePending(name, false);
      setChangingModule(false);
    }
  };
  const toggleService = (index: number) => {
    const service = services[index];
    if (!service || service.status === 'unknown') return;
    void runServiceAction(service, service.status === 'running' ? 'stop' : 'start');
  };

  // Autostart of modules per project settings (project.ini), like the native panel.
  const runProjectAutostart = useCallback(async () => {
    // A running panel restart is the same kind of operation: starting modules through osp.bat
    // in parallel would race it.
    if (
      panelStartingRef.current ||
      panelRestartRef.current ||
      updateBusyRef.current ||
      appUpdatingRef.current ||
      autostartBusyRef.current
    )
      return;
    autostartBusyRef.current = true;
    setAutostartBusy(true);
    try {
      const report = await autostartFromProjects();
      if (report.started.length > 0) {
        notify(t('settings.projectAutostartStarted', { list: report.started.join(', ') }));
        void loadSnapshot();
      } else if (report.unmatched.length > 0) {
        notify(t('settings.projectAutostartUnmatched', { list: report.unmatched.join(', ') }));
      }
    } catch (error) {
      notify(errorText(t, error, 'settings.projectAutostartFailed'));
    } finally {
      autostartBusyRef.current = false;
      setAutostartBusy(false);
    }
  }, [notify, t, loadSnapshot]);

  const pathMissing = isDesktopApp() && !settingsStorage.getItem('ospanel.path')?.trim();
  useEffect(() => {
    if (panelStarting || (!pathMissing && !unavailablePath)) return;
    // Keep setup guidance available even when routine notifications are off.
    const prompt = {
      message: t(pathMissing ? 'startup.pathRequired' : 'err.invalidOsPanelPath'),
      action: {
        label: t('nav.openSettings'),
        run: () => {
          setSettingsTab('general');
          setPage('settings');
        },
      },
    };
    setToast(prompt);
    return () => dismissToast(prompt);
  }, [dismissToast, panelStarting, pathMissing, t, unavailablePath]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: startup runs once; language changes must not launch the panel again
  useEffect(() => {
    let cancelled = false;
    // Launching the panel is opt-in: when disabled (the default) the app works with the
    // installation files directly, and the panel API is only used if the panel is
    // already running.
    const autostartPanel = settingsStorage.getItem('ospanel.autostartPanel') === '1';
    if (isDesktopApp() && !restoredView && !pathMissing && autostartPanel) {
      // StrictMode replays effects: both passes share the same native launch and readiness wait.
      panelStartupRef.current ??= startOsPanel().then(() => waitForPanelReady());
    }
    const initialize = async () => {
      let ready = false;
      let startupError: unknown;
      try {
        if (panelStartupRef.current) {
          ready = await panelStartupRef.current;
          if (!ready) startupError = new Error('err.panelNotReady');
        }
      } catch (error) {
        startupError = error;
      }
      if (cancelled) return;
      const loaded = await loadSnapshot();
      if (cancelled) return;
      panelStartingRef.current = false;
      if (startupError) {
        notify(errorText(t, startupError, 'err.panelStartFailed'));
      } else if (loaded && ready && settingsStorage.getItem('ospanel.autostartProjects') === '1') {
        await runProjectAutostart();
      }
      if (!cancelled) setPanelStarting(false);
    };
    void initialize();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const toggle = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k';
      const slash =
        event.key === '/' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !isTypingTarget(event.target);
      if (!toggle && !slash) return;
      // Let an open modal keep its keyboard focus and dismissal handling.
      if (!searchOpen && document.querySelector('[aria-modal="true"]:not([hidden] *)')) return;
      event.preventDefault();
      setSearchOpen(toggle ? !searchOpen : true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [searchOpen]);

  const navigateTo = useCallback((nextPage: Page, tab?: SettingsTab, focusId?: string) => {
    if (tab) setSettingsTab(tab);
    if (nextPage === 'backups') setBackupFilter('all');
    if (nextPage === 'addons') setAddonsView('addons');
    setPage(nextPage);
    setSearchOpen(false);
    setSearchFocus(focusId ? { id: focusId } : undefined);
  }, []);

  const trayState = useMemo<TrayAppState>(
    () => ({
      panel: !snapshot
        ? 'loading'
        : !snapshot.detected
          ? 'notFound'
          : snapshot.panelRunning
            ? 'online'
            : 'offline',
      busy:
        panelStarting || panelRestarting || moduleUpdating || appUpdating || autostartBusy || changingModule,
      pendingServices: [...pendingServices],
      services,
      projects,
      installation: snapshot?.path ?? null,
      appearance: { lang, colorTheme, light: isLight, accent, font },
    }),
    [
      snapshot,
      panelStarting,
      panelRestarting,
      moduleUpdating,
      appUpdating,
      autostartBusy,
      changingModule,
      pendingServices,
      services,
      projects,
      lang,
      colorTheme,
      isLight,
      accent,
      font,
    ],
  );

  const runTrayAction = async (action: TrayAppAction): Promise<string | undefined> => {
    if (action.type === 'module') {
      const service = services.find((item) => item.name === action.name);
      if (!snapshot?.panelRunning || !service || service.status === 'unknown' || changingModule)
        return t('services.toastFailed');
      return (await runServiceAction(service, action.action, false)) ? undefined : t('services.toastFailed');
    }
    if (action.type === 'project') {
      const project = projects.find((item) => item.domain === action.domain);
      if (!project) return t('projects.empty');
      try {
        switch (action.action) {
          case 'browser':
            await openProjectInBrowser(project);
            break;
          case 'folder':
            await openProjectFolder(project.path);
            break;
          case 'console':
            await openProjectConsole(project.domain);
            break;
          case 'settings':
            openProjectSettings(project.domain);
            break;
        }
      } catch (error) {
        return errorText(t, error, 'tray.actionFailed');
      }
      return;
    }
    if (action.action === 'restart') {
      if (!snapshot?.panelRunning) return t('projects.toastPanelRestartFailed');
      return (await restartPanelNow('projects.toastPanelRestarting', 'projects.toastPanelRestartFailed'))
        ? undefined
        : t('projects.toastPanelRestartFailed');
    }
    if (
      !snapshot?.path ||
      snapshot.panelRunning ||
      panelStartingRef.current ||
      panelRestartRef.current ||
      updateBusyRef.current ||
      appUpdatingRef.current ||
      autostartBusyRef.current ||
      inFlightServicesRef.current.size > 0
    )
      return t('err.panelStartFailed');
    panelStartingRef.current = true;
    setPanelStarting(true);
    try {
      await startOsPanel(snapshot.path);
      if (!(await waitForPanelReady())) return t('err.panelNotReady');
      await loadSnapshot();
    } catch (error) {
      return errorText(t, error, 'err.panelStartFailed');
    } finally {
      panelStartingRef.current = false;
      setPanelStarting(false);
    }
  };
  useTrayBridge(trayState, loadSnapshot, runTrayAction);
  useEffect(() => {
    // Project shortcuts need the first snapshot, which can arrive after a cold
    // window receives the native navigation event.
    if (!isDesktopApp() || panelStarting) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const subscribe = async () => {
      const [{ listen }, { invoke }] = await Promise.all([
        import('@tauri-apps/api/event'),
        import('@tauri-apps/api/core'),
      ]);
      const navigate = async () => {
        if (cancelled) return;
        const shortcut = await invoke<ProjectShortcut | null>('take_tray_navigation');
        if (!cancelled && shortcut) openProjectShortcut(shortcut);
      };
      const off = await listen('osp-tray-navigate', () => void navigate().catch(() => {}));
      if (cancelled) off();
      else {
        unlisten = off;
        await navigate();
      }
    };
    void subscribe().catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [openProjectShortcut, panelStarting]);
  useWindowIdle(isDesktopApp(), (): SavedMainView | undefined => {
    if (
      trayState.busy ||
      inFlightServicesRef.current.size ||
      deletingProjectsRef.current.size ||
      menuState.dirty ||
      menuState.busy ||
      projectState.dirty ||
      projectState.busy ||
      menuRestoring ||
      logClearingRef.current ||
      hasPendingSettings()
    )
      return;
    return {
      page,
      settingsTab,
      darkMica: windowBackdrop === 'mica' ? darkMica : undefined,
      projectWorkspace: projectState.view,
      projectEdits: {
        added: [...localAddedRef.current],
        deleted: [...localDeletedRef.current],
        ssl: [...localSslRef.current],
      },
    };
  });

  useLayoutEffect(() => {
    if (!searchFocus) return;
    const target = document.getElementById(searchFocus.id);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'center' });
  }, [searchFocus]);

  const openBackups = (filter: BackupFilter) => {
    setBackupFilter(filter);
    setPage('backups');
  };

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((collapsed) => {
      const next = !collapsed;
      settingsStorage.setItem('ospanel.sidebar', next ? '1' : '0');
      return next;
    });
  }, []);

  const title = t(`nav.${page}`);
  const panelLabel = !snapshot?.detected
    ? t('nav.offline')
    : snapshot.version
      ? `v${snapshot.version.replace(/^v/i, '')}`
      : t('nav.versionUnknown');
  const openPanelDir = async () => {
    try {
      await openPanelFolder();
    } catch (error) {
      notify(errorText(t, error, 'nav.openFolderFailed'));
    }
  };

  const openDocumentation = (topic?: DocumentationTopic) => {
    const url = documentationUrlFor(lang, topic);

    if (!isDesktopApp()) {
      window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    const version = snapshot?.detected ? snapshot.version : null;
    void openDocumentationWindow(lang, t('common.documentation'), version, topic)
      .catch(() => false)
      .then((opened) => {
        if (!opened) return openInBrowser(url);
      })
      .catch((error) => notify(errorText(t, error, 'common.documentationOpenFailed')));
  };

  const searchActions: SearchAction[] = [
    {
      id: 'project.hosts',
      titleKey: 'hosts.open',
      keywordsKey: 'hosts.title',
      sectionKey: 'nav.projects',
      icon: Network,
      run: () => openProjectShortcut({ kind: 'hosts' }),
    },
    {
      id: 'project.templates',
      titleKey: 'starter.title',
      keywordsKey: 'search.templateKeywords',
      sectionKey: 'nav.projects',
      icon: Layers,
      run: () => openProjectShortcut({ kind: 'templates' }),
    },
    {
      id: 'project.create',
      titleKey: 'projects.new',
      keywordsKey: 'projects.new',
      sectionKey: 'nav.projects',
      icon: Plus,
      run: () => openProjectShortcut({ kind: 'create' }),
    },
    {
      id: 'project.dockerImport',
      titleKey: 'dockerImport.title',
      keywords: 'compose.yaml compose.yml docker-compose.yml docker-compose.yaml',
      sectionKey: 'nav.projects',
      icon: FileInput,
      run: () => openProjectShortcut({ kind: 'dockerImport' }),
    },
    {
      id: 'addons.go',
      titleKey: 'addons.go.title',
      keywords: t('addons.runtimeVersions', { runtime: t('addons.go.title') }),
      aliases: ['golang'],
      sectionKey: 'nav.addons',
      icon: Code2,
      run: () => {
        navigateTo('addons', undefined, 'addons-tab-go');
        setAddonsView('go');
      },
    },
    {
      id: 'addons.node',
      titleKey: 'common.node',
      keywordsKey: 'addons.versions',
      aliases: ['node', 'nodejs', 'nvm'],
      keywords: NODE_PACKAGE_MANAGERS.join(' '),
      sectionKey: 'nav.addons',
      icon: Code2,
      run: () => {
        navigateTo('addons', undefined, 'addons-tab-node');
        setAddonsView('node');
      },
    },
    {
      id: 'addons.python',
      titleKey: 'addons.python.title',
      keywords: t('addons.runtimeVersions', { runtime: t('addons.python.title') }),
      aliases: ['cpython', 'pip', 'venv'],
      sectionKey: 'nav.addons',
      icon: Code2,
      run: () => {
        navigateTo('addons', undefined, 'addons-tab-python');
        setAddonsView('python');
      },
    },
    {
      id: 'addons.rust',
      titleKey: 'addons.rust.title',
      keywordsKey: 'addons.rust.versions',
      aliases: ['cargo', 'rustc', 'rustup'],
      sectionKey: 'nav.addons',
      icon: Code2,
      run: () => {
        navigateTo('addons', undefined, 'addons-tab-rust');
        setAddonsView('rust');
      },
    },
    ...(
      [
        ['config', 'settings.backupsTitle', FileCode2],
        ['menu', 'settings.backupsMenuTitle', ListTree],
        ['db', 'settings.backupsDbTitle', Database],
        ['project', 'settings.backupsProjectTitle', FolderOpen],
      ] as const
    ).map(([filter, titleKey, icon]) => ({
      id: `backup.${filter}`,
      titleKey,
      sectionKey: 'nav.backups',
      icon,
      run: () => {
        openBackups(filter);
        setSearchFocus({ id: 'backups.filter' });
      },
    })),
    {
      id: 'action.documentation',
      titleKey: 'common.documentation',
      sectionKey: 'nav.system',
      icon: CircleHelp,
      run: openDocumentation,
    },
  ];

  const namedSearchActions: NamedSearchAction[] = [
    ...projects.map(({ domain }) => ({
      id: `project.${domain}`,
      title: displayProjectDomain(domain),
      aliases: [domain],
      sectionKey: 'nav.projects',
      icon: FolderOpen,
      run: () => openProjectSettings(domain),
    })),
    ...services.map(({ name, icon }) => ({
      id: `service.${name}`,
      title: name,
      sectionKey: 'nav.services',
      icon,
      run: () => navigateTo('services', undefined, serviceRowId(name)),
    })),
    ...[...BUILTIN_STARTERS, ...searchStarters.flatMap(({ document }) => (document ? [document] : []))]
      .filter(({ manifest }) => !missingRuntimeAddon(manifest, searchRuntimeAddons))
      .map((document) => {
        const { id, name } = document.manifest;
        return {
          id: `starter.${document.builtin ? 'builtin' : 'custom'}.${id}`,
          title: starterText(name, lang) || id,
          aliases: [id, ...(typeof name === 'string' ? [name] : Object.values(name))],
          keywordsKey: 'search.templateKeywords',
          sectionKey: 'starter.title',
          icon: Layers,
          run: () => openProjectShortcut({ kind: 'starter', document }),
        };
      }),
  ];

  return (
    <I18nContext.Provider value={i18n}>
      {ThemeOverlay && <ThemeOverlay title={themeName} />}
      {ViewSync && (
        <ViewSync
          state={{
            page,
            addonsView,
            theme: themeMode,
            palette: colorTheme,
            lang,
            navigate: navigateTo,
            changeTheme,
            changePalette: changeColorTheme,
            changeLang,
          }}
        />
      )}
      <ModuleUpdatesProvider
        refresh={loadSnapshot}
        startupReady={!panelStarting}
        blocked={
          panelStarting ||
          appUpdating ||
          panelRestarting ||
          autostartBusy ||
          changingModule ||
          pendingServices.size > 0
        }
        onBusy={onUpdateBusy}
      >
        <div
          className={`app-shell ${isLight ? 'light' : ''}`}
          data-window-backdrop={
            backdropState.failed || backdropState.value === 'solid' ? undefined : backdropState.value
          }
        >
          <AppUpdatesProvider
            blocked={
              panelStarting || moduleUpdating || panelRestarting || autostartBusy || pendingServices.size > 0
            }
            onBusy={onAppUpdateBusy}
            onAutomaticCheckEnabled={showGithubStar}
            cornerNotices={
              <>
                {githubStarVisible && (
                  <CornerNotice
                    icon={<span className="github-star-icon" />}
                    title={t('githubStar.title')}
                    description={t('githubStar.description')}
                    action={
                      <ButtonLink
                        className="secondary-button"
                        href={REPOSITORY_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(event) => {
                          dismissGithubStar();
                          if (!isDesktopApp()) return;
                          event.preventDefault();
                          void openInBrowser(REPOSITORY_URL).catch((error) =>
                            notify(errorText(t, error, 'projects.toastOpenFailed')),
                          );
                        }}
                      >
                        {t('githubStar.action')}
                      </ButtonLink>
                    }
                    onClose={dismissGithubStar}
                  />
                )}
                {toast && <Toast notification={toast} onDismiss={dismissToast} />}
                {actionToast && <Toast notification={actionToast} onDismiss={dismissActionToast} />}
              </>
            }
          >
            <aside className={`sidebar ${sidebarNarrow ? 'collapsed' : ''}`}>
              <div className="brand">
                <Button
                  variant="ghost"
                  type="button"
                  className="brand-mark"
                  onClick={toggleSidebar}
                  aria-label={sidebarNarrow ? t('nav.expand') : t('nav.collapse')}
                  title={sidebarNarrow ? t('nav.expand') : t('nav.collapse')}
                >
                  <Leaf size={18} strokeWidth={2.5} />
                </Button>
                <div>
                  <strong>{APP_NAME}</strong>
                  <span className="brand-version">v{APP_VERSION}</span>
                </div>
                <AppUpdateButton />
              </div>
              <div
                className="workspace-switcher"
                title={sidebarNarrow ? `${t('common.osPanel')} · ${panelLabel}` : undefined}
              >
                <div className="workspace-icon" aria-hidden="true" />
                <div>
                  <b>{t('common.osPanel')}</b>
                  <span>{panelLabel}</span>
                </div>
                {snapshot?.detected ? (
                  <Button
                    variant="ghost"
                    square
                    type="button"
                    className="icon-button workspace-open"
                    aria-label={t('nav.openFolder')}
                    title={t('nav.openFolder')}
                    onClick={() => void openPanelDir()}
                  >
                    <FolderOpen size={16} />
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    square
                    type="button"
                    className="icon-button workspace-open"
                    aria-label={t('nav.openSettings')}
                    title={t('nav.openSettings')}
                    onClick={() => navigateTo('settings', 'general')}
                  >
                    <Settings2 size={16} />
                  </Button>
                )}
              </div>
              <nav className="navigation">
                <div className="nav-label">{t('nav.workspace')}</div>
                {navItems.map((item) => {
                  const Icon = item.icon;
                  const unreadLabel =
                    item.id === 'mail' && mailUnread > 0 ? t('nav.mailUnread', { n: mailUnread }) : undefined;
                  return (
                    <NavItem
                      type="button"
                      key={item.id}
                      className={`nav-item ${page === item.id ? 'active' : ''}`}
                      onClick={() => setPage(item.id)}
                      aria-label={t(`nav.${item.id}`)}
                      aria-description={unreadLabel}
                      title={
                        sidebarNarrow
                          ? [t(`nav.${item.id}`), unreadLabel].filter(Boolean).join(' · ')
                          : undefined
                      }
                    >
                      <Icon size={17} />
                      <span>{t(`nav.${item.id}`)}</span>
                      {unreadLabel && (
                        <Badge className="nav-badge" title={unreadLabel}>
                          {mailUnread}
                        </Badge>
                      )}
                      {item.id === 'logs' && logErrors > 0 && (
                        <Badge className="nav-badge" title={t('nav.logsErrors', { n: logErrors })}>
                          {logErrors}
                        </Badge>
                      )}
                      {item.id === 'projects' && (
                        <Badge className="nav-badge" title={t('nav.projectsActive', { n: projects.length })}>
                          {projects.length}
                        </Badge>
                      )}
                      {item.id === 'services' && (
                        <Badge className="nav-badge" title={t('nav.servicesRunning', { n: runningCount })}>
                          {runningCount}
                        </Badge>
                      )}
                    </NavItem>
                  );
                })}
                <div className="nav-label second">{t('nav.system')}</div>
                <NavItem
                  type="button"
                  className={`nav-item nav-settings ${page === 'settings' ? 'active' : ''}`}
                  onClick={() => setPage('settings')}
                  aria-label={t('nav.settings')}
                  title={sidebarNarrow ? t('nav.settings') : undefined}
                >
                  <Settings2 size={17} />
                  <span>{t('nav.settings')}</span>
                </NavItem>
                <NavItem
                  type="button"
                  className={`nav-item nav-backups ${page === 'backups' ? 'active' : ''}`}
                  onClick={() => navigateTo('backups')}
                  aria-label={t('nav.backups')}
                  title={sidebarNarrow ? t('nav.backups') : undefined}
                >
                  <Copy size={17} />
                  <span>{t('nav.backups')}</span>
                </NavItem>
              </nav>
              <div className="sidebar-ideas">
                <div className="sidebar-ideas-heading">
                  <MessagesSquare size={17} aria-hidden="true" />
                  <h2>{t('nav.ideasTitle')}</h2>
                </div>
                <p>{t('nav.ideasText')}</p>
                {DISCUSSION_LINKS.map(({ href, action, label, openFailed, brand }) => (
                  <ButtonLink
                    key={href}
                    variant="primary"
                    className="primary-button callout-button sidebar-ideas-link"
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t(label)}
                    title={sidebarNarrow ? t(label) : undefined}
                    onClick={(event) => {
                      if (!isDesktopApp()) return;
                      event.preventDefault();
                      void openInBrowser(href).catch((error) => notify(errorText(t, error, openFailed)));
                    }}
                  >
                    <span className={`sidebar-ideas-brand sidebar-ideas-brand-${brand}`} aria-hidden="true" />
                    {!sidebarNarrow && (
                      <>
                        <span>{t(action)}</span>
                        <ArrowUpRight size={14} aria-hidden="true" />
                      </>
                    )}
                  </ButtonLink>
                ))}
              </div>
            </aside>
            <main className="main-content">
              <SettingsStorageError />
              <header className="topbar">
                <div className="breadcrumbs">
                  <span>{APP_NAME}</span>
                  <ChevronRight size={14} />
                  <b>{title}</b>
                </div>
                <div className="top-actions">
                  {isDesktopApp() ? (
                    <Button
                      variant="ghost"
                      square
                      type="button"
                      className="icon-button"
                      aria-label={t('common.documentation')}
                      title={t('common.documentation')}
                      onClick={() => openDocumentation()}
                    >
                      <CircleHelp size={17} aria-hidden="true" />
                    </Button>
                  ) : (
                    <a
                      className="icon-button"
                      href={documentationUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={t('common.documentation')}
                      title={t('common.documentation')}
                    >
                      <CircleHelp size={17} aria-hidden="true" />
                    </a>
                  )}
                  <Button
                    variant="ghost"
                    square
                    type="button"
                    className="icon-button"
                    onClick={() => setSearchOpen(true)}
                    aria-label={t('search.open')}
                    title={t('search.open')}
                  >
                    <Search size={17} />
                  </Button>
                  <Select
                    iconOnly
                    className="icon-button"
                    aria-label={t('common.toggleTheme')}
                    title={t('settings.themeTitle')}
                    value={themeMode}
                    onChange={(event) => changeTheme(event.target.value as ThemeMode)}
                    leadingIcon={
                      themeMode === 'system' ? (
                        <Monitor size={17} />
                      ) : isLight ? (
                        <Sun size={17} />
                      ) : (
                        <Moon size={17} />
                      )
                    }
                  >
                    <option value="system">{t('settings.themeSystem')}</option>
                    <option value="dark">{t('settings.themeDark')}</option>
                    <option value="light">{t('settings.themeLight')}</option>
                  </Select>
                  <Select
                    iconOnly
                    className="icon-button"
                    aria-label={t('settings.languageTitle')}
                    title={t('settings.languageTitle')}
                    value={lang}
                    onChange={(event) => changeLang(event.target.value)}
                    leadingIcon={<Languages size={17} aria-hidden="true" />}
                  >
                    {locales.map((item) => (
                      <option key={item.code} value={item.code}>
                        {item.name}
                      </option>
                    ))}
                  </Select>
                </div>
              </header>
              <div className="content-wrap">
                {page === 'overview' && (
                  <Overview
                    runningCount={runningCount}
                    services={services}
                    projects={projects}
                    installation={snapshot?.path ?? null}
                    revision={snapshot?.checkedAt ?? null}
                    userName={userNameDisplay}
                    metrics={metrics}
                    portsChecking={portsChecking}
                    ramHistory={ramHistory}
                    activityLines={activityLines}
                    onNavigate={navigateTo}
                    onProjectSettings={openProjectSettings}
                    notify={notify}
                    onSync={loadSnapshot}
                    onOpenDocumentation={openDocumentation}
                    panelOnline={!!snapshot?.panelRunning}
                  />
                )}
                {page === 'services' && (
                  <Services
                    services={services}
                    searchFocus={searchFocus}
                    removedModules={snapshot?.removedModules}
                    installablePhpModules={snapshot?.installablePhpModules}
                    onRemoveModule={
                      isDesktopApp() || import.meta.env.VITE_UI_WORKSHOP === '1' ? changeModule : undefined
                    }
                    onRestoreModule={changeModule}
                    changingModule={changingModule}
                    onToggle={toggleService}
                    onAction={runServiceAction}
                    notify={notify}
                    onSync={loadSnapshot}
                    onRestartAll={restartAllServices}
                    onProfiles={setProfileService}
                    consolePhpEnabled={isDesktopApp() || import.meta.env.VITE_UI_WORKSHOP === '1'}
                    installationPath={snapshot?.path ?? undefined}
                    onComponents={
                      isDesktopApp() || import.meta.env.VITE_UI_WORKSHOP === '1'
                        ? setComponentsModule
                        : undefined
                    }
                    onOpenMail={() => navigateTo('mail')}
                    panelRestarting={panelRestarting}
                    pendingServices={pendingServices}
                    panelOnline={!!snapshot?.panelRunning}
                  />
                )}
                {page === 'mail' && (
                  <Suspense fallback={<Notice role="status">{t('common.loading')}</Notice>}>
                    <Mail
                      key={snapshot?.path}
                      projects={projects}
                      onOpenModules={() => navigateTo('services')}
                      onMailChanged={refreshMailUnread}
                    />
                  </Suspense>
                )}
                {page === 'addons' && (
                  <Addons
                    notify={notify}
                    view={addonsView}
                    onViewChange={setAddonsView}
                    panelOnline={snapshot?.panelRunning}
                    blocked={
                      panelStarting || panelRestarting || moduleUpdating || appUpdating || autostartBusy
                    }
                    onPanelChange={() => void loadSnapshot()}
                  />
                )}
                {(page === 'projects' || projectsVisited) && (
                  <div hidden={page !== 'projects'}>
                    <Projects
                      projects={projects}
                      allProjects={projects}
                      query={query}
                      setQuery={setQuery}
                      notify={notify}
                      shortcut={projectShortcut}
                      onProjectCreated={addProject}
                      onProjectDeleted={(domain) => void removeProject(domain)}
                      onProjectRenamed={projectRenamed}
                      onToggleSsl={(domain, next) => void toggleProjectSsl(domain, next)}
                      onRestartPanel={() => void restartPanel()}
                      onOpenLog={openProjectLog}
                      onStarterCreated={showGithubStar}
                      blocked={panelRestarting || moduleUpdating || appUpdating || autostartBusy}
                      workspaceState={projectState}
                      onWorkspaceStateChange={setProjectState}
                    />
                  </div>
                )}
                {page === 'configs' && (
                  <Suspense
                    fallback={
                      <Notice className="notice" role="status">
                        {t('common.loading')}
                      </Notice>
                    }
                  >
                    <Configs notify={notify} />
                  </Suspense>
                )}
                {(page === 'menu' || menuVisited) && (
                  <div hidden={page !== 'menu'}>
                    <Suspense
                      fallback={<EmptyState className="empty-note">{t('common.loading')}</EmptyState>}
                    >
                      <MenuEditor
                        notify={notify}
                        installationPath={snapshot?.path ?? null}
                        active={page === 'menu'}
                        blocked={
                          panelRestarting || moduleUpdating || appUpdating || autostartBusy || menuRestoring
                        }
                        onRestart={() => void restartPanel()}
                        onOpenBackups={() => openBackups('menu')}
                        onStateChange={setMenuState}
                        reloadVersion={menuReloadVersion}
                      />
                    </Suspense>
                  </div>
                )}
                {page === 'logs' && (
                  <Logs
                    notify={notify}
                    sources={logSources}
                    source={logSource}
                    onSourceChange={selectLogSource}
                    onSourceOpen={() => {
                      if (logCatalogState !== 'loading') void loadLogSources();
                    }}
                    catalogState={logCatalogState}
                    lines={logLines}
                    reading={logReading}
                    auto={logAuto}
                    onAutoChange={setLogAuto}
                    clearing={logClearing}
                    blocked={
                      panelRestarting ||
                      moduleUpdating ||
                      appUpdating ||
                      autostartBusy ||
                      pendingServices.size > 0
                    }
                    onClear={clearSelectedLogs}
                  />
                )}
                {page === 'settings' && (
                  <Settings
                    notify={notify}
                    installationPath={snapshot?.source === 'tauri' ? snapshot.path : null}
                    unavailablePath={unavailablePath}
                    onPathSaved={() => {
                      setUnavailablePath(null);
                      void loadSnapshot();
                    }}
                    tab={settingsTab}
                    onTabChange={setSettingsTab}
                    onProjectAutostartChange={(enabled) => {
                      if (enabled && isDesktopApp()) void runProjectAutostart();
                    }}
                    themeMode={themeMode}
                    setTheme={changeTheme}
                    windowBackdrop={{
                      value: windowBackdrop,
                      pending: backdropState.value !== windowBackdrop,
                      failed: backdropState.failed && backdropState.value === windowBackdrop,
                      onChange: changeWindowBackdrop,
                    }}
                    colorTheme={colorTheme}
                    onColorThemeChange={changeColorTheme}
                    accent={accent}
                    font={font}
                    onAccentChange={(id: string) => {
                      setAccent(id);
                      settingsStorage.setItem('ospanel.accent', id);
                    }}
                    onFontChange={(id: string) => {
                      setFont(id);
                      settingsStorage.setItem('ospanel.font', id);
                    }}
                    codeFont={codeFont}
                    onCodeFontChange={(family) => {
                      setCodeFont(family);
                      settingsStorage.setItem(CODE_FONT_KEY, family);
                    }}
                    scale={scale}
                    onScaleChange={(value: number) => {
                      setScale(value);
                      settingsStorage.setItem('ospanel.scale', String(value));
                    }}
                    lang={lang}
                    onLangChange={changeLang}
                    locales={locales}
                  />
                )}
                {page === 'backups' && (
                  <Backups
                    notify={notify}
                    services={services}
                    projects={projects}
                    filter={backupFilter}
                    onFilterChange={setBackupFilter}
                    menuDirty={menuState.dirty}
                    blocked={
                      panelRestarting ||
                      changingModule ||
                      moduleUpdating ||
                      appUpdating ||
                      autostartBusy ||
                      menuState.busy ||
                      projectState.busy ||
                      projectState.dirty ||
                      menuRestoring
                    }
                    onMenuRestored={() => setMenuReloadVersion((version) => version + 1)}
                    onBackupRestored={showGithubStar}
                    onModuleBackupsChanged={loadSnapshot}
                    onDbBackupFinished={loadSnapshot}
                    onMenuRestoreBusyChange={setMenuRestoring}
                    onRestart={() => void restartPanel()}
                  />
                )}
              </div>
            </main>
            <QuickSearch
              open={searchOpen}
              onClose={() => setSearchOpen(false)}
              onNavigate={navigateTo}
              actions={searchActions}
              namedActions={namedSearchActions}
            />
            <ConfirmDialog />
            {componentsModule && (
              <Suspense fallback={null}>
                <PhpComponentsDialog
                  key={componentsModule}
                  name={componentsModule}
                  onClose={() => setComponentsModule(null)}
                  onUpdateFinished={() => void loadSnapshot()}
                />
              </Suspense>
            )}
            {profileService && (
              <Suspense fallback={null}>
                <ModuleProfilesDialog
                  key={profileService.name}
                  service={profileService}
                  notify={notify}
                  blocked={panelRestarting || moduleUpdating || appUpdating || autostartBusy || panelStarting}
                  onClose={() => setProfileService(null)}
                  onBusyChange={(busy) => {
                    if (busy) inFlightServicesRef.current.add(profileService.name);
                    else inFlightServicesRef.current.delete(profileService.name);
                    setServicePending(profileService.name, busy);
                    if (!busy) void loadSnapshot();
                  }}
                  onActivate={async (profile) => {
                    if (
                      !(await restartPanelNow(
                        'projects.toastPanelRestarting',
                        'projects.toastPanelRestartFailed',
                      ))
                    )
                      throw new Error('err.profileActivation');
                    inFlightServicesRef.current.add(profileService.name);
                    setServicePending(profileService.name, true);
                    try {
                      await activateModuleProfile(profileService.name, profile);
                      await loadSnapshot();
                    } finally {
                      inFlightServicesRef.current.delete(profileService.name);
                      setServicePending(profileService.name, false);
                    }
                  }}
                />
              </Suspense>
            )}
          </AppUpdatesProvider>
        </div>
      </ModuleUpdatesProvider>
    </I18nContext.Provider>
  );
}

export default App;
