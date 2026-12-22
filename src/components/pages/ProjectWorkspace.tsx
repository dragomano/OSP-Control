import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  Clock3,
  FileCode2,
  FileText,
  FolderOpen,
  Globe2,
  Hammer,
  LayoutGrid,
  ListTree,
  Network,
  Play,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Stethoscope,
  Terminal,
} from 'lucide-react';
import { lazy, type ReactNode, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { errorText, horizontalKeyStep, useI18n } from '../../i18n';
import { type NodePackageManager, nodePackageManagerScript } from '../../nodePackageManagers';
import {
  askConfirm,
  buildProjectExample,
  type GlobalProjectEngines,
  getGlobalProjectEngines,
  getProjectModuleOptions,
  installProjectExample,
  installProjectExampleTool,
  type OsPanelProject,
  openFileExternally,
  openInBrowser,
  openProjectFolder,
  type ProjectModuleOptions,
  type ProjectTaskResult,
  readProjectFile,
  readProjectWorkspace,
  runProjectNodeAction,
  runProjectTask,
  runStarterNodeAction,
  type StarterInstallProgress,
  saveProjectFile,
  saveProjectNodePackageManager,
  updateProjectComposerDependencies,
} from '../../ospanel';
import { displayProjectDomain, normalizeProjectDomain } from '../../projectDomain';
import { modulesNeedingStart } from '../../projectModuleStatus';
import { listProjectStarters } from '../../projectStarters';
import { type ProjectTask, parseProjectTasks, renderProjectTasks, taskErrors } from '../../projectTasks';
import { projectTemplate, type StarterManifest, starterText } from '../../projectTemplates';
import {
  appendProjectDomain,
  type ProjectLogTarget,
  patchProjectIni,
  projectDomains,
  projectOpeningUrl,
  type ProjectWorkspace as WorkspaceDocument,
} from '../../projectWorkspace';
import { useWindowIdleBlock } from '../../windowIdle';
import type { Notify } from '../shared';
import {
  Actions,
  Button,
  EmptyState,
  Field,
  FormRow,
  InfoNotice,
  Input,
  Notice,
  NoticeText,
  OperationProgress,
  Panel,
  PathBadge,
  PathText,
  SectionHeader,
  Select,
  Tabs,
  Tab as UITab,
} from '../ui';
import { ConfigEditor, FileContentPlaceholder } from '../widgets/ConfigEditor';
import { InstallationLog } from '../widgets/InstallationLog';
import { NodePackageManagerSelect, useNodePackageManagers } from '../widgets/NodePackageManagerSelect';
import { PageHeader } from '../widgets/PageHeader';
import {
  ProjectApplicationButton,
  ProjectApplicationNotice,
  useProjectApplication,
} from '../widgets/ProjectApplicationControls';
import { useProjectEngineUpdates } from '../widgets/useProjectEngineUpdates';
import '../widgets/formControls.css';
import './projectWorkspace.css';
import { ApplicationSetup } from './ApplicationSetup';
import type { MenuEditorHandle } from './MenuEditor';
import type { TaskRun } from './ProjectTasksEditor';

const ProjectMenuEditor = lazy(() =>
  import('./MenuEditor').then((module) => ({ default: module.MenuEditor })),
);
const ProjectTasksEditor = lazy(() =>
  import('./ProjectTasksEditor').then((module) => ({ default: module.ProjectTasksEditor })),
);
const TaskRunOutput = lazy(() =>
  import('./ProjectTasksEditor').then((module) => ({ default: module.TaskRunOutput })),
);
const ProjectDiagnostics = lazy(() =>
  import('./ProjectDiagnostics').then((module) => ({ default: module.ProjectDiagnostics })),
);
type NodeAction = NonNullable<StarterManifest['nodeTools']>['actions'][number];

const TABS = [
  ['overview', LayoutGrid],
  ['domains', Globe2],
  ['environment', SlidersHorizontal],
  ['web', Network],
  ['configs', FileCode2],
  ['application', FileCode2],
  ['menu', ListTree],
  ['tasks', Clock3],
  ['diagnostics', Stethoscope],
] as const;
type Tab = (typeof TABS)[number][0];
export type ProjectWorkspaceState = {
  dirty: boolean;
  busy: boolean;
  view?: {
    project: string;
    tab: Tab;
    advanced: boolean;
    restartNeeded: boolean;
    domain: string;
    engine: string;
    apacheFile: string;
    phpFile: string;
    applicationFile: string;
  };
};
type FileDraft = { original: string | null; draft: string; create?: true };
const emptyIni = (domain: string) => `\uFEFF[${domain}]\r\n`;
const isPhpFile = (path: string) => /(?:^|\/)\.user\.ini$/.test(path);
const isHtaccess = (path: string) => /(?:^|\/)\.htaccess$/.test(path);
const fileDirty = (file: FileDraft) => file.create || file.draft !== (file.original ?? '');

export function ProjectWorkspace({
  project,
  initialView,
  notify,
  blocked = false,
  onClose,
  onOpenTerminal,
  onRestartPanel,
  onOpenLog,
  onStateChange,
}: {
  project: OsPanelProject;
  initialView?: ProjectWorkspaceState['view'];
  notify: Notify;
  blocked?: boolean;
  onClose: () => void;
  onOpenTerminal: () => void;
  onRestartPanel: () => void;
  onOpenLog?: (project: OsPanelProject, target: ProjectLogTarget) => Promise<void>;
  onStateChange?: (state: ProjectWorkspaceState) => void;
}) {
  const { t, lang, dir } = useI18n();
  const id = useId();
  const [tab, setTab] = useState<Tab>(initialView?.tab ?? 'overview');
  const [doc, setDoc] = useState<WorkspaceDocument | null>(null);
  const [ini, setIni] = useState('');
  const [domain, setDomain] = useState(initialView?.domain ?? project.domain);
  const [options, setOptions] = useState<ProjectModuleOptions | null>(null);
  const [globals, setGlobals] = useState<GlobalProjectEngines | null>(null);
  useProjectEngineUpdates(setOptions, setGlobals);
  const [files, setFiles] = useState<Record<string, FileDraft>>({});
  const [tasks, setTasks] = useState<ProjectTask[] | null>(null);
  const [lastTaskRun, setLastTaskRun] = useState<TaskRun | null>(null);
  const [nodeActionRun, setNodeActionRun] = useState<(TaskRun & { updatesDependencies: boolean }) | null>(
    null,
  );
  const [packageScript, setPackageScript] = useState('');
  const [composerUpdate, setComposerUpdate] = useState<{
    running: boolean;
    output: string;
    error?: unknown;
  } | null>(null);
  const [engine, setEngine] = useState(initialView?.engine ?? 'nginx');
  const [apacheFile, setApacheFile] = useState(initialView?.apacheFile ?? '');
  const [applicationFile, setApplicationFile] = useState(initialView?.applicationFile ?? '.env');
  const [phpFile, setPhpFile] = useState(initialView?.phpFile ?? '');
  const [openingLog, setOpeningLog] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState<ReadonlySet<string>>(() => new Set());
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [fileRetry, setFileRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [installingApplication, setInstallingApplication] = useState(false);
  const [exampleProgress, setExampleProgress] = useState<StarterInstallProgress | null>(null);
  const [exampleInstallOutput, setExampleInstallOutput] = useState('');
  const [exampleInstallError, setExampleInstallError] = useState<unknown>(null);
  const [error, setError] = useState('');
  const [restartNeeded, setRestartNeeded] = useState(initialView?.restartNeeded ?? false);
  const [newDomain, setNewDomain] = useState('');
  useWindowIdleBlock(Boolean(newDomain.trim()));
  const [advanced, setAdvanced] = useState(initialView?.advanced ?? false);
  const [menuVisited, setMenuVisited] = useState(false);
  const [diagnosticsVisited, setDiagnosticsVisited] = useState(false);
  const [diagnosticsRevision, setDiagnosticsRevision] = useState(0);
  const [menuState, setMenuState] = useState({ dirty: false, busy: false });
  const [menuReloadVersion, setMenuReloadVersion] = useState(0);
  const [starterManifests, setStarterManifests] = useState<Record<string, StarterManifest>>({});
  useEffect(() => {
    void listProjectStarters()
      .then((entries) =>
        setStarterManifests(
          Object.fromEntries(
            entries.flatMap((entry) => (entry.document ? [[entry.id, entry.document.manifest]] : [])),
          ),
        ),
      )
      .catch(() => {});
  }, []);
  const nodeStarterId = doc?.nodeStarterId;
  const exampleInstaller = doc?.exampleInstaller;
  const exampleModulesToStart = modulesNeedingStart(
    options?.moduleStatuses,
    doc?.database && doc.database.engine !== 'sqlite' ? [doc.database.engine] : [],
  );
  const application = useProjectApplication(
    doc?.hasPackageJson || exampleInstaller?.installed ? project : null,
  );
  const nodeStarter = nodeStarterId
    ? (starterManifests[nodeStarterId] ?? projectTemplate(nodeStarterId).starter?.manifest)
    : undefined;
  const nodeScripts = doc?.nodeScripts ?? [];
  const starterActions = nodeStarter?.nodeTools?.actions ?? [];
  const hasPackageBuild =
    nodeScripts.includes('build') && !starterActions.some(({ script }) => script === 'build');
  const extraScripts = nodeScripts.filter(
    (script) =>
      !['start', 'dev', 'serve', 'preview', 'build'].includes(script) &&
      !starterActions.some((action) => action.script === script),
  );
  const selectedScript = extraScripts.includes(packageScript) ? packageScript : (extraScripts[0] ?? '');
  const defaultNodeManager = doc?.nodeDefaultPackageManager ?? 'npm';
  const menuEditor = useRef<MenuEditorHandle>(null);
  const pending = useRef(false);
  const request = useRef(0);
  const tabsRef = useRef<HTMLDivElement>(null);
  // Prefetch and the selected file share one cache and one in-flight set, so a click during
  // prefetch joins that read instead of repeating it.
  const filesRef = useRef(files);
  filesRef.current = files;
  const inFlightFiles = useRef(new Set<string>());
  const domains = useMemo(() => projectDomains(ini, project.domain), [ini, project.domain]);
  const values = domains.find((item) => item.domain === domain)?.values ?? {};
  const installedWebRoot = domains.find((item) => item.domain === project.domain)?.values.web_root;
  const exampleWebRootNeedsRepair =
    exampleInstaller?.installed &&
    !!exampleInstaller.previousWebRoot &&
    installedWebRoot?.replace(/\//g, '\\').toLowerCase() === exampleInstaller.previousWebRoot.toLowerCase();
  const effectiveNode = (engine?: string) =>
    !engine || engine === 'auto' ? (globals?.nodeEngine ?? '') : engine;
  const workspaceNode = effectiveNode(values.node_engine);
  const installerNode = effectiveNode(
    domains.find((item) => item.domain === project.domain)?.values.node_engine,
  );
  const workspaceHasNode = !!options?.nodeEngines.includes(workspaceNode);
  const installerHasNode = !!options?.nodeEngines.includes(installerNode);
  const { selectable: packageManagers } = useNodePackageManagers(
    tab === 'environment' ? workspaceHasNode : installerHasNode,
    tab === 'environment' ? workspaceNode : installerNode,
  );
  const iniDirty = doc !== null && ini !== (doc.content ?? emptyIni(project.domain));
  const tasksDocument = useMemo(
    () => parseProjectTasks(files['tasks.ini']?.draft ?? ''),
    [files['tasks.ini']?.draft],
  );
  const tasksDirty = tasks !== null && JSON.stringify(tasks) !== JSON.stringify(tasksDocument.tasks);
  const dirty = iniDirty || menuState.dirty || tasksDirty || Object.values(files).some(fileDirty);
  const locked =
    busy ||
    application.pending ||
    installingApplication ||
    blocked ||
    menuState.busy ||
    nodeActionRun?.state === 'running';
  const applicationFiles = doc?.applicationFiles ?? [];
  const phpFiles = doc?.phpFiles?.[domain] ?? [];
  const htaccessFiles = doc?.files.filter(isHtaccess) ?? [];
  const apacheConfig = `apache/${domain}.conf`;
  const selectedApacheFile = htaccessFiles.includes(apacheFile) ? apacheFile : apacheConfig;
  const isRootFile = (path: string) => isPhpFile(path) || isHtaccess(path) || applicationFiles.includes(path);
  const selectedPhpFile = phpFiles.includes(phpFile) ? phpFile : (phpFiles[0] ?? '');
  const sharedPhpDomains = domains.filter(({ domain }) => doc?.phpFiles?.[domain]?.includes(selectedPhpFile));
  const tabs = TABS.filter(([key]) => key !== 'application' || applicationFiles.length > 0);
  const selectedApplicationFile = applicationFiles.includes(applicationFile)
    ? applicationFile
    : applicationFiles[0];
  const file = advanced
    ? 'project.ini'
    : tab === 'tasks'
      ? 'tasks.ini'
      : tab === 'environment'
        ? 'env.ini'
        : tab === 'application'
          ? (selectedApplicationFile ?? '.env')
          : engine === 'php'
            ? selectedPhpFile
            : engine === 'apache'
              ? selectedApacheFile
              : `${engine}/${domain}.conf`;
  const fileState = file === 'project.ini' ? { original: doc?.content ?? null, draft: ini } : files[file];
  const envExample = tab === 'application' && /(?:^|\/)\.env\.example$/.test(file);
  const envFile = envExample ? file.slice(0, -'.example'.length) : '';
  const editingFile = advanced || ['configs', 'tasks', 'environment', 'application'].includes(tab);
  const fileError = editingFile && !fileState ? fileErrors[file] : undefined;
  const displayedError = error || fileError;
  const selectedDomain = displayProjectDomain(domain);
  const siteUrl =
    (!iniDirty && domain === project.domain && !values.base_url ? doc?.siteUrl : null) ||
    projectOpeningUrl(domain, values, project.ssl);
  const inherited = (key: string, global?: string) =>
    values[key] && values[key] !== 'auto' ? values[key] : global || t('projects.engineUnset');
  useEffect(() => {
    if (tab === 'menu') setMenuVisited(true);
    if (tab === 'diagnostics') setDiagnosticsVisited(true);
  }, [tab]);

  const load = async () => {
    const current = ++request.current;
    setBusy(true);
    setError('');
    try {
      const [next, available, global] = await Promise.all([
        readProjectWorkspace(project),
        getProjectModuleOptions(),
        getGlobalProjectEngines().catch(() => null),
      ]);
      if (current !== request.current) return;
      setDoc(next);
      // A subdomain can be removed while the WebView is unloaded.
      const availableDomains = projectDomains(next.content, project.domain);
      setDomain((selected) =>
        availableDomains.some((item) => item.domain === selected) ? selected : project.domain,
      );
      if (!next.applicationFiles?.length) setTab((tab) => (tab === 'application' ? 'overview' : tab));
      setIni(next.content ?? emptyIni(project.domain));
      setOptions(available);
      setGlobals(global);
      inFlightFiles.current = new Set();
      setLoadingFiles(new Set());
      setFileErrors({});
      setFiles({});
      setTasks(null);
      setDiagnosticsRevision((value) => value + 1);
    } catch (error) {
      if (current === request.current) setError(errorText(t, error, 'workspace.failed'));
    } finally {
      if (current === request.current) setBusy(false);
    }
  };
  const runExampleAction = async (
    operation: (onProgress: (progress: StarterInstallProgress) => void) => Promise<void>,
    action: 'tool' | 'install' | 'build',
  ) => {
    if (!exampleInstaller || locked || dirty) return;
    if (
      action === 'build'
        ? !exampleInstaller.installed || !exampleInstaller.canBuild
        : exampleInstaller.installed
    )
      return;
    setInstallingApplication(true);
    setExampleProgress(action === 'build' ? { phase: 'building', output: '' } : null);
    setExampleInstallOutput('');
    setExampleInstallError(null);
    try {
      await operation((progress) => {
        setExampleProgress(progress);
        if (progress.output) setExampleInstallOutput((current) => (current + progress.output).slice(-20000));
      });
      if (action === 'install') setRestartNeeded(true);
      if (action === 'build') notify(t('projectApplication.built'));
    } catch (error) {
      setExampleInstallError(error);
    } finally {
      await load();
      setInstallingApplication(false);
    }
  };
  const repairExampleWebRoot = async () => {
    if (!doc || !exampleInstaller || !exampleWebRootNeedsRepair || locked || dirty) return;
    setBusy(true);
    setExampleInstallError(null);
    try {
      const content = patchProjectIni(doc.content, project.domain, { web_root: exampleInstaller.webRoot });
      await saveProjectFile(project, 'project.ini', doc.content, content);
      setRestartNeeded(true);
      await load();
    } catch (error) {
      setExampleInstallError(error);
    } finally {
      setBusy(false);
    }
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: callback/translator changes must not discard a draft
  useEffect(() => {
    void load();
    return () => {
      request.current++;
    };
  }, [project.domain, project.path]);

  useEffect(() => {
    // Reading a file is a detail of the configs tab: keeping it out of the app-wide busy flag
    // avoids disabling backups and other pages for a background read.
    const taskRunning = lastTaskRun?.state === 'running' || nodeActionRun?.state === 'running';
    onStateChange?.({
      dirty,
      busy: busy || installingApplication || menuState.busy || application.pending || taskRunning,
      view: {
        project: project.domain,
        tab,
        advanced,
        restartNeeded,
        domain,
        engine,
        apacheFile,
        phpFile,
        applicationFile,
      },
    });
  }, [
    project.domain,
    tab,
    advanced,
    restartNeeded,
    domain,
    engine,
    apacheFile,
    phpFile,
    applicationFile,
    dirty,
    busy,
    installingApplication,
    menuState.busy,
    application.pending,
    lastTaskRun?.state,
    nodeActionRun?.state,
    onStateChange,
  ]);
  useEffect(() => () => onStateChange?.({ dirty: false, busy: false }), [onStateChange]);
  useEffect(() => {
    if (!dirty && !installingApplication) return;
    const prevent = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', prevent);
    return () => window.removeEventListener('beforeunload', prevent);
  }, [dirty, installingApplication]);

  // Drafts are cached per file, so switching tabs or domains never throws edits away.
  // A path that is already cached or in flight is skipped, and an existing draft is never
  // replaced by the contents read from disk.
  const loadFiles = async (paths: string[], clearError = false) => {
    const inFlight = inFlightFiles.current;
    const pending = paths.filter((path) => !filesRef.current[path] && !inFlight.has(path));
    if (pending.length === 0) return;
    for (const path of pending) inFlight.add(path);
    setLoadingFiles((current) => new Set([...current, ...pending]));
    setFileErrors((current) => {
      if (!pending.some((path) => current[path])) return current;
      const next = { ...current };
      for (const path of pending) delete next[path];
      return next;
    });
    if (clearError) setError('');
    await Promise.all(
      pending.map(async (path) => {
        try {
          const content = await readProjectFile(project, path);
          if (inFlight !== inFlightFiles.current) return;
          setFiles((current) =>
            current[path] ? current : { ...current, [path]: { original: content, draft: content ?? '' } },
          );
          if (path === 'tasks.ini') setTasks(parseProjectTasks(content ?? '').tasks);
        } catch (error) {
          if (inFlight === inFlightFiles.current) {
            setFileErrors((current) => ({ ...current, [path]: errorText(t, error, 'workspace.failed') }));
          }
        } finally {
          if (inFlight === inFlightFiles.current) {
            inFlight.delete(path);
            setLoadingFiles((current) => {
              const next = new Set(current);
              next.delete(path);
              return next;
            });
          }
        }
      }),
    );
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: fetch only when the selected file or workspace changes
  useEffect(() => {
    if (!doc || !editingFile || !file || file === 'project.ini') return;
    void loadFiles([file], true);
  }, [doc, file, editingFile, fileRetry]);

  // Read the files offered by the configuration tabs in parallel with the selected file.
  // biome-ignore lint/correctness/useExhaustiveDependencies: prefetch only when the configs tab, domain or workspace changes
  useEffect(() => {
    if (!doc || advanced || tab !== 'configs') return;
    void loadFiles([
      ...['nginx', 'apache', 'caddy'].map((name) => `${name}/${domain}.conf`),
      ...phpFiles,
      ...htaccessFiles,
    ]);
  }, [doc, advanced, tab, domain]);

  const confirmDiscard = () => !dirty || askConfirm(t('workspace.discard'), t('common.confirmTitle'));
  const close = async () => {
    if (!pending.current && !locked && (await confirmDiscard())) onClose();
  };
  const change = (key: string, value: string | null) => {
    setIni((current) => {
      let next = patchProjectIni(current, domain, { [key]: value });
      if (key === 'primary_domain' && value === 'on')
        for (const item of domains)
          if (item.domain !== domain) next = patchProjectIni(next, item.domain, { primary_domain: 'off' });
      return next;
    });
  };
  const createEnvDraft = (example: string) => {
    setFiles((current) => ({ ...current, [envFile]: { original: null, draft: example, create: true } }));
    setDoc(
      (current) =>
        current && {
          ...current,
          applicationFiles: applicationFiles.flatMap((path) => (path === file ? [envFile, path] : [path])),
        },
    );
    setApplicationFile(envFile);
  };
  const save = async () => {
    if (!doc || !dirty || pending.current || locked) return;
    if (tasksDirty && tasks) {
      const invalidTask = tasks.find((task) => taskErrors(task, tasks).length);
      if (invalidTask || tasksDocument.errors.length) {
        setError(t('tasks.fixErrors'));
        setAdvanced(false);
        setTab('tasks');
        if (invalidTask && domains.some((item) => item.domain === invalidTask.domain))
          setDomain(invalidTask.domain);
        return;
      }
    }
    pending.current = true;
    // Start the child save before the parent locks its controls; its own save lock prevents reentry.
    const menuSave = menuState.dirty ? menuEditor.current?.save() : null;
    setBusy(true);
    setError('');
    try {
      if (menuState.dirty && (!menuSave || !(await menuSave))) {
        setAdvanced(false);
        setTab('menu');
        return;
      }
      // Save project-root files before project.ini can change their authorized directories.
      for (const [name, draft] of Object.entries(files)) {
        if (!isRootFile(name) || !fileDirty(draft)) continue;
        const result = await saveProjectFile(project, name, draft.original, draft.draft);
        setFiles((current) => ({ ...current, [name]: { original: result.content, draft: result.content } }));
        setDiagnosticsRevision((value) => value + 1);
      }
      if (iniDirty) {
        const result = await saveProjectFile(project, 'project.ini', doc.content, ini);
        setDoc((current) => current && { ...current, content: result.content });
        setIni(result.content);
        setDiagnosticsRevision((value) => value + 1);
        setRestartNeeded(true);
        const refreshed = await readProjectWorkspace(project);
        setDoc(
          (current) =>
            current && {
              ...current,
              files: refreshed.files,
              phpFiles: refreshed.phpFiles,
              applicationFiles: refreshed.applicationFiles,
            },
        );
        if (tab === 'application' && !refreshed.applicationFiles?.length) setTab('overview');
      }
      for (const [name, draft] of Object.entries(files)) {
        if (isRootFile(name)) continue;
        const content =
          name === 'tasks.ini' && tasksDirty && tasks ? renderProjectTasks(draft.draft, tasks) : draft.draft;
        if (content === (draft.original ?? '')) continue;
        const result = await saveProjectFile(project, name, draft.original, content);
        setFiles((current) => ({ ...current, [name]: { original: result.content, draft: result.content } }));
        if (name === 'tasks.ini') setTasks(parseProjectTasks(result.content).tasks);
        setDiagnosticsRevision((value) => value + 1);
        setRestartNeeded(true);
      }
      const panelChanged =
        iniDirty ||
        menuState.dirty ||
        tasksDirty ||
        Object.entries(files).some(([name, draft]) => !isRootFile(name) && fileDirty(draft));
      notify(
        t(panelChanged ? 'workspace.saved' : 'workspace.savedFiles'),
        panelChanged ? { label: t('projects.restartPanel'), run: onRestartPanel } : undefined,
      );
    } catch (error) {
      setError(errorText(t, error, 'workspace.failed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  useEffect(() => {
    if (tab !== 'tasks' || advanced) return;
    const key = (event: KeyboardEvent) => {
      if (tabsRef.current?.closest('[hidden]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      notify(errorText(t, error, 'workspace.failed'));
    }
  };
  const openLog = async (target: ProjectLogTarget) => {
    if (!onOpenLog || openingLog) return;
    setOpeningLog(true);
    try {
      await run(() => onOpenLog(project, target));
    } finally {
      setOpeningLog(false);
    }
  };
  const runTask = async ({ command, domain, name }: ProjectTask) => {
    if (lastTaskRun?.state === 'running') return;
    const task = { command, domain, name };
    setLastTaskRun({ ...task, state: 'running' });
    try {
      const result = await runProjectTask(project, domain, command);
      setLastTaskRun({ ...task, state: 'finished', result });
    } catch (error) {
      setLastTaskRun({ ...task, state: 'error', error });
    }
  };
  const runNodeTask = async (
    script: string | null,
    label: string,
    execute: () => Promise<ProjectTaskResult>,
  ) => {
    if (locked || iniDirty || pending.current) return;
    pending.current = true;
    const task = {
      command: script
        ? nodePackageManagerScript(doc?.nodePackageManager ?? defaultNodeManager, script, installerNode)
        : '',
      domain: project.domain,
      name: label,
      updatesDependencies: script === null,
    };
    setNodeActionRun({ ...task, state: 'running' });
    try {
      const result = await execute();
      setNodeActionRun({ ...task, state: 'finished', result });
    } catch (error) {
      setNodeActionRun({ ...task, state: 'error', error });
    } finally {
      pending.current = false;
    }
  };
  const runNodeAction = (starterId: string, action: NodeAction | null, label: string) =>
    runNodeTask(action?.script ?? null, label, () =>
      runStarterNodeAction(project, starterId, action?.id ?? null),
    );
  const runPackageAction = (script: string | null, label: string) =>
    runNodeTask(script, label, () => runProjectNodeAction(project, script));
  const updateComposer = async () => {
    if (locked || iniDirty || pending.current) return;
    pending.current = true;
    setBusy(true);
    let output = '';
    setComposerUpdate({ running: true, output });
    try {
      await updateProjectComposerDependencies(project, (chunk) => {
        output = (output + chunk).slice(-20000);
        setComposerUpdate({ running: true, output });
      });
      setComposerUpdate({ running: false, output });
    } catch (error) {
      setComposerUpdate({ running: false, output, error });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  const changeNodePackageManager = async (manager: NodePackageManager | null) => {
    if (!doc || locked || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await saveProjectNodePackageManager(project, manager);
      setDoc((current) =>
        current?.baseDir === doc.baseDir ? { ...current, nodePackageManager: manager } : current,
      );
    } catch (error) {
      setError(errorText(t, error, 'workspace.failed'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  // OSPanel parameter names remain snake_case; translation keys use camelCase.
  const fieldLabel = (key: string) =>
    t(`workspace.${key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase())}`);
  const field = (key: string, control: ReactNode) => (
    <FormRow className="workspace-setting" key={key}>
      <div>
        <b>{fieldLabel(key)}</b>
      </div>
      {control}
    </FormRow>
  );
  const text = (key: string, placeholder = '', type = 'text') =>
    field(
      key,
      <Input
        type={type}
        min={type === 'number' ? 1 : undefined}
        max={type === 'number' ? 65535 : undefined}
        aria-label={fieldLabel(key)}
        value={values[key] ?? ''}
        disabled={locked}
        placeholder={placeholder}
        onChange={(event) => change(key, event.target.value)}
      />,
    );
  const choice = (key: string, items: string[], global?: string) => {
    const current = values[key] ?? '';
    return field(
      key,
      <Select
        aria-label={fieldLabel(key)}
        value={current}
        disabled={locked || !options}
        onChange={(event) => change(key, event.target.value || null)}
      >
        <option value="">{t('workspace.inherit', { value: global || t('projects.engineUnset') })}</option>
        {current === 'auto' && (
          <option value="auto">
            {t('workspace.inherit', { value: global || t('projects.engineUnset') })}
          </option>
        )}
        {current && current !== 'auto' && !items.includes(current) && (
          <option value={current}>{current}</option>
        )}
        {items.map((item) => (
          <option key={item} value={item}>
            {item === 'on' ? t('workspace.on') : item === 'off' ? t('workspace.off') : item}
          </option>
        ))}
      </Select>,
    );
  };
  const fileTabs = (paths = [file], onSelect?: (path: string) => void) => (
    <div className="tabs tabs-box tabs-sm workspace-file-tabs">
      {paths.map((path) => (
        <UITab
          type="button"
          key={path}
          className={file === path ? 'tab-active' : ''}
          aria-pressed={file === path}
          disabled={locked}
          onClick={onSelect && (() => onSelect(path))}
        >
          <FileCode2 size={15} aria-hidden="true" />
          <bdi dir="ltr">{isRootFile(path) ? path : `.osp/${path}`}</bdi>
        </UITab>
      ))}
    </div>
  );
  const envDraftAction = envExample && fileState?.original != null && !applicationFiles.includes(envFile);
  const codeEditor = (
    <section className="workspace-file-section">
      {envDraftAction && (
        <div className="workspace-file-head">
          <Button
            type="button"
            className="secondary-button"
            disabled={locked}
            onClick={() => createEnvDraft(fileState.draft)}
          >
            <Plus size={15} />
            {t('workspace.createEnvFromExample')}
          </Button>
        </div>
      )}
      {fileState ? (
        <ConfigEditor
          file={file}
          value={fileState.draft}
          disabled={locked}
          label={t('workspace.fileContent', { file })}
          onChange={
            envExample
              ? undefined
              : (draft) => {
                  if (file === 'project.ini') setIni(draft);
                  else setFiles((current) => ({ ...current, [file]: { ...current[file], draft } }));
                }
          }
        />
      ) : (
        <FileContentPlaceholder>
          {fileError && (
            <Button
              type="button"
              className="secondary-button"
              disabled={locked}
              onClick={() => setFileRetry((value) => value + 1)}
            >
              {t('workspace.reload')}
            </Button>
          )}
        </FileContentPlaceholder>
      )}
      {fileState?.original === null && (
        <InfoNotice className="workspace-hint">{t('workspace.createFile')}</InfoNotice>
      )}
    </section>
  );

  return (
    <section className="project-workspace" aria-label={t('workspace.settings')}>
      <Button
        variant="ghost"
        type="button"
        className="text-button workspace-back"
        disabled={locked}
        onClick={() => void close()}
      >
        <ArrowLeft size={15} />
        {t('workspace.allProjects')}
      </Button>
      <PageHeader
        eyebrow={t('workspace.settings')}
        heading={displayProjectDomain(project.domain)}
        description={doc?.baseDir ?? project.path}
        action={
          <Actions className="workspace-actions">
            <Button
              type="button"
              className="secondary-button"
              onClick={() => void run(() => openInBrowser(siteUrl))}
            >
              <ArrowUpRight size={15} />
              {t('common.open')}
            </Button>
            <Button
              type="button"
              className="secondary-button"
              onClick={() => void run(() => openProjectFolder(project.path))}
            >
              <FolderOpen size={15} />
              {t('common.openFolder')}
            </Button>
            <Button type="button" className="secondary-button" onClick={onOpenTerminal}>
              <Terminal size={15} />
              {t('common.openTerminal')}
            </Button>
          </Actions>
        }
      />
      <Tabs className="workspace-tabs" role="tablist" aria-label={t('workspace.sections')} ref={tabsRef}>
        {tabs.map(([key, Icon], index) => (
          <UITab
            key={key}
            type="button"
            role="tab"
            id={`${id}-${key}`}
            aria-controls={`${id}-panel`}
            aria-selected={tab === key && !advanced}
            tabIndex={tab === key ? 0 : -1}
            className={tab === key && !advanced ? 'selected' : ''}
            disabled={installingApplication}
            onClick={() => {
              setTab(key);
              setAdvanced(false);
            }}
            onKeyDown={(event) => {
              if (installingApplication) return;
              const offset = horizontalKeyStep(event.key, dir);
              const target =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? tabs.length - 1
                    : offset
                      ? (index + offset + tabs.length) % tabs.length
                      : -1;
              if (target >= 0) {
                event.preventDefault();
                setTab(tabs[target][0]);
                setAdvanced(false);
                tabsRef.current?.querySelectorAll<HTMLButtonElement>('button')[target]?.focus();
              }
            }}
          >
            <Icon size={15} />
            {t(
              key === 'configs'
                ? 'nav.configs'
                : key === 'overview'
                  ? 'nav.overview'
                  : `workspace.tab.${key}`,
            )}
          </UITab>
        ))}
      </Tabs>
      {displayedError && (
        <Notice className="workspace-error" role="alert">
          {displayedError}
        </Notice>
      )}
      <div
        id={tab === 'diagnostics' && !advanced ? `${id}-panel` : undefined}
        role="tabpanel"
        aria-labelledby={`${id}-diagnostics`}
        hidden={tab !== 'diagnostics' || advanced}
      >
        {diagnosticsVisited && (
          <Suspense
            fallback={
              <EmptyState className="empty-note" role="status">
                {t('common.loading')}
              </EmptyState>
            }
          >
            <SectionHeader className="workspace-section-head">
              <div>
                <h2>{t('workspace.tab.diagnostics')}</h2>
                <p>{t('workspace.hint.diagnostics')}</p>
              </div>
              <Field className="workspace-domain-select">
                {t('label.domain')}
                <Select
                  aria-label={t('label.domain')}
                  value={domain}
                  disabled={locked || domains.length <= 1}
                  onChange={(event) => setDomain(event.target.value)}
                >
                  {domains.map((item) => (
                    <option value={item.domain} key={item.domain}>
                      {displayProjectDomain(item.domain)}
                    </option>
                  ))}
                </Select>
              </Field>
            </SectionHeader>
            <ProjectDiagnostics
              project={project}
              domain={domain}
              revision={String(diagnosticsRevision)}
              dirty={dirty}
              blocked={locked}
              savedDomain={projectDomains(doc?.content ?? null, project.domain).some(
                (item) => item.domain === domain,
              )}
              notify={notify}
              onNavigate={(target) => {
                setAdvanced(false);
                setTab(target);
              }}
              onRestart={onRestartPanel}
            />
          </Suspense>
        )}
      </div>
      <div hidden={tab === 'diagnostics' && !advanced}>
        {!doc ? (
          <EmptyState className="empty-note workspace-load-state" role="status">
            {busy ? t('common.loading') : t('workspace.failed')}
            {!busy && (
              <Button type="button" className="secondary-button" onClick={() => void load()}>
                {t('workspace.reload')}
              </Button>
            )}
          </EmptyState>
        ) : (
          <>
            <div
              id={tab !== 'diagnostics' || advanced ? `${id}-panel` : undefined}
              role="tabpanel"
              aria-labelledby={`${id}-${tab}`}
              className="workspace-tab-panel"
            >
              {advanced ? (
                <>
                  {fileTabs()}
                  {codeEditor}
                </>
              ) : (
                <>
                  <SectionHeader className="workspace-section-head">
                    <div>
                      <h2>
                        {t(
                          tab === 'configs'
                            ? 'nav.configs'
                            : tab === 'overview'
                              ? 'nav.overview'
                              : `workspace.tab.${tab}`,
                        )}
                      </h2>
                      <p>
                        <PathText text={t(`workspace.hint.${tab}`)} />
                      </p>
                    </div>
                    {!['overview', 'domains', 'menu'].includes(tab) && (
                      <Field className="workspace-domain-select">
                        {t('label.domain')}
                        <Select
                          aria-label={t('label.domain')}
                          value={domain}
                          disabled={locked || domains.length <= 1}
                          onChange={(event) => setDomain(event.target.value)}
                        >
                          {domains.map((item) => (
                            <option key={item.domain} value={item.domain}>
                              {displayProjectDomain(item.domain)}
                            </option>
                          ))}
                        </Select>
                      </Field>
                    )}
                  </SectionHeader>
                  {tab === 'overview' && (
                    <>
                      {(doc?.hasPackageJson || (nodeStarterId && nodeStarter?.nodeTools)) && (
                        <Panel
                          className="workspace-card workspace-project-actions"
                          role="region"
                          aria-labelledby={`${id}-node-actions`}
                        >
                          <h3 id={`${id}-node-actions`}>
                            {nodeStarter ? starterText(nodeStarter.name, lang) : t('common.node')}
                          </h3>
                          {installerHasNode && (
                            <Field className="workspace-node-manager">
                              <span>{t('nodeManager.label')}</span>
                              <NodePackageManagerSelect
                                available={packageManagers}
                                value={doc?.nodePackageManager}
                                emptyLabel={t('nodeManager.defaultManager', { manager: defaultNodeManager })}
                                disabled={locked || iniDirty}
                                onChange={(manager) => void changeNodePackageManager(manager)}
                              />
                            </Field>
                          )}
                          <Actions className="workspace-actions">
                            {doc?.hasPackageJson && (
                              <ProjectApplicationButton
                                application={application}
                                disabled={locked || (iniDirty && !application.running)}
                              />
                            )}
                            {hasPackageBuild && (
                              <Button
                                variant="primary"
                                type="button"
                                className="primary-button"
                                disabled={locked || iniDirty}
                                onClick={() => void runPackageAction('build', t('nodeManager.build'))}
                              >
                                <Hammer size={15} />
                                {t('nodeManager.build')}
                              </Button>
                            )}
                            {nodeStarterId &&
                              nodeStarter?.nodeTools?.actions.map((action) => {
                                const label = starterText(nodeStarter.messages[action.labelKey], lang);
                                return (
                                  <Button
                                    key={action.id}
                                    variant="primary"
                                    type="button"
                                    className="primary-button"
                                    disabled={locked || iniDirty}
                                    onClick={() => void runNodeAction(nodeStarterId, action, label)}
                                  >
                                    {action.outputDir ? <Hammer size={15} /> : <Play size={15} />}
                                    {label}
                                  </Button>
                                );
                              })}
                            {nodeStarterId && nodeStarter?.nodeTools && (
                              <Button
                                variant="primary"
                                type="button"
                                className="primary-button"
                                disabled={locked || iniDirty || !installerHasNode}
                                onClick={() =>
                                  void runNodeAction(nodeStarterId, null, t('nodeManager.updateDependencies'))
                                }
                              >
                                <RefreshCw size={15} />
                                {t('nodeManager.updateDependencies')}
                              </Button>
                            )}
                            {doc?.hasPackageJson && !nodeStarter?.nodeTools && (
                              <Button
                                variant="primary"
                                type="button"
                                className="primary-button"
                                disabled={locked || iniDirty}
                                onClick={() =>
                                  void runPackageAction(null, t('nodeManager.updateDependencies'))
                                }
                              >
                                <RefreshCw size={15} />
                                {t('nodeManager.updateDependencies')}
                              </Button>
                            )}
                          </Actions>
                          {extraScripts.length > 0 && (
                            <Actions className="workspace-actions workspace-package-scripts">
                              <Select
                                aria-label={t('nodeManager.script')}
                                value={selectedScript}
                                disabled={locked || iniDirty}
                                onChange={(event) => setPackageScript(event.target.value)}
                              >
                                {extraScripts.map((script) => (
                                  <option key={script} value={script}>
                                    {script}
                                  </option>
                                ))}
                              </Select>
                              <Button
                                type="button"
                                className="secondary-button"
                                disabled={locked || iniDirty || !selectedScript}
                                onClick={() => void runPackageAction(selectedScript, selectedScript)}
                              >
                                <Play size={15} />
                                {t('nodeManager.runScript')}
                              </Button>
                            </Actions>
                          )}
                          {doc?.hasPackageJson && <ProjectApplicationNotice application={application} />}
                          {nodeActionRun && (
                            <Suspense fallback={null}>
                              <TaskRunOutput
                                run={nodeActionRun}
                                title={
                                  nodeActionRun.updatesDependencies ? t('dependencyUpdate.log') : undefined
                                }
                                showProgress
                              />
                            </Suspense>
                          )}
                        </Panel>
                      )}
                      {doc?.hasComposerJson && (
                        <Panel
                          className="workspace-card workspace-project-actions"
                          role="region"
                          aria-labelledby={`${id}-composer-actions`}
                        >
                          <h3 id={`${id}-composer-actions`}>{t('starter.engineComposer')}</h3>
                          <Actions className="workspace-actions">
                            <Button
                              variant="primary"
                              type="button"
                              className="primary-button"
                              disabled={locked || iniDirty}
                              onClick={() => void updateComposer()}
                            >
                              <RefreshCw size={15} />
                              {t('nodeManager.updateDependencies')}
                            </Button>
                          </Actions>
                          {composerUpdate?.error != null ? (
                            <NoticeText role="alert">
                              {errorText(t, composerUpdate.error, 'err.composerUpdateFailed')}
                            </NoticeText>
                          ) : composerUpdate?.running ? (
                            <OperationProgress label={t('composerUpdate.running')} />
                          ) : (
                            composerUpdate && (
                              <NoticeText role="status">{t('composerUpdate.done')}</NoticeText>
                            )
                          )}
                          {composerUpdate?.output && (
                            <InstallationLog
                              label={t('dependencyUpdate.log')}
                              output={composerUpdate.output}
                              open={composerUpdate.running || composerUpdate.error != null}
                            />
                          )}
                        </Panel>
                      )}
                      {exampleInstaller && (
                        <Panel className="workspace-card workspace-project-actions">
                          <h3>{starterText(exampleInstaller.title, lang)}</h3>
                          <Actions className="workspace-actions">
                            {exampleInstaller.tool && (
                              <Button
                                variant="secondary"
                                type="button"
                                className="secondary-button"
                                disabled={locked || dirty}
                                onClick={() =>
                                  void runExampleAction(
                                    (progress) => installProjectExampleTool(project, progress),
                                    'tool',
                                  )
                                }
                              >
                                {starterText(exampleInstaller.tool.button, lang)}
                              </Button>
                            )}
                            {exampleWebRootNeedsRepair && (
                              <Button
                                variant="secondary"
                                type="button"
                                className="secondary-button"
                                disabled={locked || dirty}
                                onClick={() => void repairExampleWebRoot()}
                              >
                                {t('projectApplication.repairWebRoot')}
                              </Button>
                            )}
                            {exampleInstaller.installed && exampleInstaller.canBuild && (
                              <Button
                                type="button"
                                className="secondary-button"
                                variant="secondary"
                                disabled={locked || dirty}
                                onClick={() =>
                                  void runExampleAction(
                                    (progress) => buildProjectExample(project, progress),
                                    'build',
                                  )
                                }
                              >
                                {t('projectApplication.build')}
                              </Button>
                            )}
                            {exampleInstaller.installed ? (
                              <ProjectApplicationButton
                                application={application}
                                disabled={locked || iniDirty || !!exampleWebRootNeedsRepair}
                              />
                            ) : (
                              <Button
                                variant="primary"
                                type="button"
                                className="primary-button"
                                disabled={locked || dirty || exampleInstaller.tool?.installed === false}
                                onClick={() =>
                                  void runExampleAction(
                                    (progress) =>
                                      installProjectExample(project, progress, exampleModulesToStart),
                                    'install',
                                  )
                                }
                              >
                                {exampleModulesToStart.length
                                  ? t('projectModules.startAndInstall')
                                  : starterText(exampleInstaller.button, lang)}
                              </Button>
                            )}
                          </Actions>
                          {!exampleInstaller.installed && exampleModulesToStart.length > 0 && (
                            <NoticeText>
                              {t('projectModules.startBeforeInstall', {
                                modules: exampleModulesToStart.join(', '),
                              })}
                            </NoticeText>
                          )}
                          {installingApplication && (
                            <OperationProgress
                              label={t(
                                exampleProgress?.phase === 'startingModules'
                                  ? 'projectModules.starting'
                                  : exampleProgress?.phase === 'building'
                                    ? 'projectApplication.building'
                                    : exampleProgress?.phase === 'frontend'
                                      ? 'nodeManager.building'
                                      : `starter.phase.${exampleProgress?.phase ?? 'installing'}`,
                              )}
                              received={exampleProgress?.downloaded}
                              total={exampleProgress?.total}
                            />
                          )}
                          {exampleInstallError != null && (
                            <NoticeText role="alert">
                              {errorText(t, exampleInstallError, 'err.installFailed')}
                            </NoticeText>
                          )}
                          {exampleInstaller.installed &&
                            application.running &&
                            !exampleWebRootNeedsRepair && (
                              <NoticeText>{starterText(exampleInstaller.ready, lang)}</NoticeText>
                            )}
                          <ProjectApplicationNotice application={application} />
                          {exampleInstallOutput && (
                            <InstallationLog
                              label={t(
                                exampleProgress?.phase === 'building'
                                  ? 'projectApplication.output'
                                  : 'installation.log',
                              )}
                              output={exampleInstallOutput}
                              open={installingApplication || exampleInstallError != null}
                            />
                          )}
                        </Panel>
                      )}
                      {Object.keys(doc?.installers ?? {}).map((starterId) => (
                        <ApplicationSetup
                          key={starterId}
                          starterId={starterId}
                          install={starterManifests[starterId]?.install}
                          nodeRuntimeHint={starterText(
                            starterManifests[starterId]?.nodeTools?.runtimeHint,
                            lang,
                          )}
                          project={project}
                          database={doc?.database}
                          packageManagers={installerHasNode ? packageManagers : undefined}
                          packageManager={doc?.nodePackageManager}
                          defaultPackageManager={doc?.nodeDefaultPackageManager}
                          onPackageManagerChange={(manager) => void changeNodePackageManager(manager)}
                          status={doc?.installers?.[starterId] ?? null}
                          disabled={locked || dirty || loadingFiles.size > 0}
                          dirty={dirty}
                          onBusyChange={setInstallingApplication}
                          onInstalled={async (_result, done) => {
                            await load();
                            notify(done, {
                              label: t('common.open'),
                              run: () => void run(() => openInBrowser(siteUrl)),
                            });
                          }}
                        />
                      ))}
                      <div className="workspace-overview-grid">
                        <Panel className="workspace-card">
                          <h3>
                            <SlidersHorizontal size={15} />
                            {t('workspace.tab.environment')}
                          </h3>
                          <dl>
                            <div>
                              <dt>{t('workspace.httpEngine')}</dt>
                              <dd>{inherited('http_engine', globals?.httpEngine)}</dd>
                            </div>
                            <div>
                              <dt>{t('workspace.phpEngine')}</dt>
                              <dd>{inherited('php_engine', globals?.phpEngine)}</dd>
                            </div>
                            <div>
                              <dt>{t('workspace.nodeEngine')}</dt>
                              <dd>{inherited('node_engine', globals?.nodeEngine)}</dd>
                            </div>
                          </dl>
                          <Button
                            variant="ghost"
                            className="text-button"
                            type="button"
                            disabled={installingApplication}
                            onClick={() => setTab('environment')}
                          >
                            {t('common.configure')}
                          </Button>
                        </Panel>
                        <Panel className="workspace-card">
                          <h3>
                            <FolderOpen size={15} />
                            {t('workspace.paths')}
                          </h3>
                          <dl>
                            <div>
                              <dt>{t('workspace.projectRoot')}</dt>
                              <dd>{values.project_root || '{base_dir}'}</dd>
                            </div>
                            <div>
                              <dt>{t('workspace.webRoot')}</dt>
                              <dd>{values.web_root || '{base_dir}'}</dd>
                            </div>
                            <div>
                              <dt>{t('workspace.settings')}</dt>
                              <dd>
                                <PathBadge>.osp/project.ini</PathBadge>
                              </dd>
                            </div>
                            {doc.readme && (
                              <div>
                                <dt>{t('workspace.readme')}</dt>
                                <dd>
                                  <Button
                                    variant="ghost"
                                    type="button"
                                    className="text-button"
                                    title={t('workspace.openReadme')}
                                    disabled={locked}
                                    onClick={() =>
                                      void run(() =>
                                        openFileExternally(
                                          `${doc.baseDir}\\${doc.readme?.replace(/\//g, '\\')}`,
                                        ),
                                      )
                                    }
                                  >
                                    {doc.readme}
                                    <ArrowUpRight size={13} />
                                  </Button>
                                </dd>
                              </div>
                            )}
                          </dl>
                        </Panel>
                      </div>
                      <SectionHeader className="workspace-section-head workspace-spaced">
                        <h2>{t('workspace.tab.domains')}</h2>
                        <Button
                          variant="ghost"
                          className="text-button"
                          type="button"
                          disabled={installingApplication}
                          onClick={() => setTab('domains')}
                        >
                          {t('common.configure')}
                        </Button>
                      </SectionHeader>
                      <Panel className="workspace-card workspace-domain-list">
                        {domains.map((item) => (
                          <Button
                            layout="row"
                            variant="ghost"
                            type="button"
                            className="workspace-domain-row"
                            disabled={installingApplication}
                            key={item.domain}
                            onClick={() => {
                              setDomain(item.domain);
                              setTab('web');
                            }}
                          >
                            <div>
                              <b>{displayProjectDomain(item.domain)}</b>
                              <span>{item.values.web_root || '{base_dir}'}</span>
                            </div>
                            {item.values.primary_domain === 'on' && (
                              <span className="workspace-badge">{t('workspace.primary')}</span>
                            )}
                            <span>
                              {item.values.php_engine || inherited('php_engine', globals?.phpEngine)}
                            </span>
                          </Button>
                        ))}
                      </Panel>
                    </>
                  )}
                  {tab === 'domains' && (
                    <>
                      <Panel className="workspace-card workspace-domain-list">
                        {domains.map((item) => (
                          <Button
                            layout="row"
                            selected={Boolean(domain === item.domain)}
                            variant="ghost"
                            type="button"
                            className={`workspace-domain-row ${domain === item.domain ? 'selected' : ''}`}
                            key={item.domain}
                            onClick={() => setDomain(item.domain)}
                          >
                            <div>
                              <b>{displayProjectDomain(item.domain)}</b>
                              <span>{item.values.web_root || '{base_dir}'}</span>
                            </div>
                            {item.values.primary_domain === 'on' && (
                              <span className="workspace-badge">{t('workspace.primary')}</span>
                            )}
                            {domain === item.domain && <Check size={15} />}
                          </Button>
                        ))}
                      </Panel>
                      <form
                        className="workspace-add-domain"
                        onSubmit={(event) => {
                          event.preventDefault();
                          try {
                            setIni(appendProjectDomain(ini, project.domain, newDomain));
                            setDomain(normalizeProjectDomain(newDomain) ?? domain);
                            setNewDomain('');
                          } catch (error) {
                            setError(errorText(t, error, 'workspace.failed'));
                          }
                        }}
                      >
                        <Input
                          aria-label={t('workspace.newDomain')}
                          placeholder="admin.project.test"
                          value={newDomain}
                          disabled={locked}
                          onChange={(event) => setNewDomain(event.target.value)}
                        />
                        <Button
                          type="submit"
                          className="secondary-button"
                          disabled={locked || !normalizeProjectDomain(newDomain)}
                        >
                          <Plus size={15} />
                          {t('workspace.addDomain')}
                        </Button>
                      </form>
                      <h3 className="workspace-selected-domain">{selectedDomain}</h3>
                      <Panel className="workspace-card workspace-settings">
                        {text('server_aliases', 'www.{host}')}
                        {choice('primary_domain', ['on', 'off'])}
                        {choice('project_enabled', ['on', 'off'])}
                        {text('project_category')}
                      </Panel>
                    </>
                  )}
                  {tab === 'environment' && (
                    <>
                      <Panel className="workspace-card workspace-settings">
                        {choice('http_engine', options?.httpEngines ?? [], globals?.httpEngine)}
                        {choice('php_engine', options?.phpEngines ?? [], globals?.phpEngine)}
                        {choice('node_engine', options?.nodeEngines ?? [], globals?.nodeEngine)}
                        {workspaceHasNode && (
                          <FormRow className="workspace-setting">
                            <div>
                              <b>{t('nodeManager.label')}</b>
                            </div>
                            <NodePackageManagerSelect
                              available={packageManagers}
                              value={doc?.nodePackageManager}
                              disabled={locked}
                              onChange={(manager) => void changeNodePackageManager(manager)}
                            />
                          </FormRow>
                        )}
                        {text('environment', 'System')}
                        {text('app_start_command')}
                        {text('terminal_codepage', '65001')}
                      </Panel>
                      <Button
                        variant="ghost"
                        type="button"
                        className="text-button workspace-spaced"
                        disabled={locked}
                        onClick={() => {
                          setEngine('php');
                          setTab('configs');
                        }}
                      >
                        {t('workspace.phpSettings')}
                      </Button>
                      <h3 className="workspace-selected-domain">{t('workspace.variables')}</h3>
                      {fileTabs()}
                      {codeEditor}
                    </>
                  )}
                  {tab === 'web' && (
                    <Panel className="workspace-card workspace-settings">
                      {text('project_root', '{base_dir}')}
                      {text('web_root', '{base_dir}\\public')}
                      {text('base_url', '{host_scheme}://{host_decoded}{scheme_port}')}
                      {text('bind_ip')}
                      {text('http_port', '80', 'number')}
                      {text('https_port', '443', 'number')}
                      {choice('tls_enabled', ['on', 'off'])}
                      {text('tls_cert_file', 'auto')}
                      {text('tls_key_file', 'auto')}
                      {choice('backend_enabled', ['on', 'off'])}
                      {text('backend_ip', '127.0.0.1')}
                      {text('backend_port', '3000', 'number')}
                    </Panel>
                  )}
                  {tab === 'application' && (
                    <>
                      {fileTabs(applicationFiles, setApplicationFile)}
                      {codeEditor}
                    </>
                  )}
                  {tab === 'configs' && (
                    <>
                      <div className="workspace-file-tabs">
                        {['nginx', 'apache', 'caddy', 'php'].map((name) => (
                          <Button
                            selected={Boolean(engine === name)}
                            variant="ghost"
                            type="button"
                            className={engine === name ? 'selected' : ''}
                            key={name}
                            disabled={locked}
                            aria-pressed={engine === name}
                            onClick={() => setEngine(name)}
                          >
                            {name === 'nginx'
                              ? 'Nginx'
                              : name === 'apache'
                                ? 'Apache'
                                : name === 'php'
                                  ? 'PHP'
                                  : 'Caddy'}
                          </Button>
                        ))}
                      </div>
                      {(file || onOpenLog) && (
                        <div className="workspace-file-head workspace-config-files">
                          {engine === 'php'
                            ? file && fileTabs(phpFiles, setPhpFile)
                            : engine === 'apache'
                              ? fileTabs([apacheConfig, ...htaccessFiles], setApacheFile)
                              : fileTabs()}
                          {onOpenLog && (
                            <Actions>
                              {engine === 'php' && selectedPhpFile && (
                                <Button
                                  type="button"
                                  className="secondary-button"
                                  disabled={locked || openingLog}
                                  onClick={() => void openLog({ domain, kind: 'php', file: selectedPhpFile })}
                                >
                                  <FileText size={15} />
                                  {t('workspace.openPhpLog')}
                                </Button>
                              )}
                              <Button
                                type="button"
                                className="secondary-button"
                                disabled={locked || openingLog}
                                onClick={() => void openLog({ domain, kind: 'access' })}
                              >
                                <FileText size={15} />
                                {t('workspace.openAccessLog')}
                              </Button>
                              <Button
                                type="button"
                                className="secondary-button"
                                disabled={locked || openingLog}
                                onClick={() => void openLog({ domain, kind: 'error' })}
                              >
                                <FileText size={15} />
                                {t('workspace.openErrorLog')}
                              </Button>
                            </Actions>
                          )}
                        </div>
                      )}
                      {engine === 'php' && file && (
                        <>
                          <InfoNotice className="workspace-hint">{t('workspace.phpScope')}</InfoNotice>
                          {sharedPhpDomains.length > 1 && (
                            <NoticeText className="workspace-error" role="note">
                              <PathText
                                text={t('workspace.phpShared', {
                                  domains: sharedPhpDomains
                                    .map((item) => displayProjectDomain(item.domain))
                                    .join(', '),
                                })}
                              />
                            </NoticeText>
                          )}
                        </>
                      )}
                      {file ? (
                        codeEditor
                      ) : (
                        <InfoNotice className="workspace-hint">{t('diag.hint.webRoot')}</InfoNotice>
                      )}
                      {file && !isHtaccess(file) && (
                        <InfoNotice className="workspace-hint">
                          {t(engine === 'php' ? 'workspace.phpHint' : 'workspace.localConfigs')}
                        </InfoNotice>
                      )}
                    </>
                  )}
                  {tab === 'tasks' &&
                    (!files['tasks.ini'] && !fileError ? (
                      <EmptyState className="empty-note" role="status">
                        {t('common.loading')}
                      </EmptyState>
                    ) : files['tasks.ini'] && tasks ? (
                      <Suspense
                        fallback={
                          <EmptyState className="empty-note" role="status">
                            {t('common.loading')}
                          </EmptyState>
                        }
                      >
                        <div className="workspace-file-head">
                          {fileTabs()}
                          <Button
                            variant="ghost"
                            type="button"
                            className="text-button"
                            disabled={locked || files['tasks.ini'].original === null}
                            onClick={() =>
                              void run(() => openFileExternally(`${project.path}\\.osp\\tasks.ini`))
                            }
                          >
                            {t('common.open')}
                          </Button>
                        </div>
                        <ProjectTasksEditor
                          document={tasksDocument}
                          tasks={tasks}
                          domain={domain}
                          disabled={locked}
                          lastRun={lastTaskRun}
                          onChange={setTasks}
                          onRun={(task) => void runTask(task)}
                        />
                        {files['tasks.ini'].original === null && (
                          <InfoNotice className="workspace-hint">{t('workspace.createFile')}</InfoNotice>
                        )}
                      </Suspense>
                    ) : (
                      <Button
                        type="button"
                        className="secondary-button"
                        disabled={locked}
                        onClick={() => setFileRetry((value) => value + 1)}
                      >
                        {t('workspace.reload')}
                      </Button>
                    ))}
                </>
              )}
              {menuVisited && (
                <div hidden={advanced || tab !== 'menu'}>
                  <Suspense
                    fallback={
                      <EmptyState className="empty-note" role="status">
                        {t('common.loading')}
                      </EmptyState>
                    }
                  >
                    <ProjectMenuEditor
                      project={project}
                      domains={domains.map((item) => item.domain)}
                      installationPath={null}
                      active={tab === 'menu' && !advanced}
                      blocked={busy || installingApplication || blocked}
                      notify={notify}
                      onRestart={onRestartPanel}
                      onStateChange={setMenuState}
                      editorRef={menuEditor}
                      reloadVersion={menuReloadVersion}
                      onSaveRequest={() => void save()}
                      onSaved={() => {
                        setDiagnosticsRevision((value) => value + 1);
                        setRestartNeeded(true);
                      }}
                    />
                  </Suspense>
                </div>
              )}
            </div>
            <footer className="workspace-footer">
              <div>
                <span className={dirty ? 'unsaved' : ''} role="status">
                  {dirty
                    ? t('common.unsaved')
                    : restartNeeded
                      ? t('workspace.restartNeeded')
                      : t('workspace.unchanged')}
                </span>
                <div className="workspace-footer-links">
                  <Button
                    variant="ghost"
                    type="button"
                    className="text-button"
                    onClick={() => setAdvanced(!advanced)}
                  >
                    {t(advanced ? 'workspace.form' : 'workspace.advanced')}
                  </Button>
                  <Button
                    variant="ghost"
                    type="button"
                    className="text-button"
                    onClick={() => void run(() => openFileExternally(`${project.path}\\.osp\\project.ini`))}
                  >
                    {t('common.open')}
                  </Button>
                </div>
              </div>
              <Actions className="workspace-actions">
                <Button
                  className="secondary-button"
                  type="button"
                  disabled={locked}
                  onClick={() =>
                    void (async () => {
                      if (await confirmDiscard()) {
                        setAdvanced(false);
                        setMenuReloadVersion((value) => value + 1);
                        await load();
                      }
                    })()
                  }
                >
                  <RefreshCw size={14} />
                  {t('workspace.reload')}
                </Button>
                <Button
                  variant="primary"
                  className="primary-button"
                  type="button"
                  disabled={locked || !dirty || loadingFiles.size > 0}
                  onClick={() => void save()}
                >
                  <Save size={15} />
                  {t('common.save')}
                </Button>
              </Actions>
            </footer>
            <InfoNotice className="workspace-hint" icon={ShieldCheck}>
              {t('workspace.backupHint')}
            </InfoNotice>
          </>
        )}
      </div>
    </section>
  );
}
