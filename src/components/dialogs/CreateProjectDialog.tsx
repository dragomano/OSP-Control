import { Copy, FileCode2, FolderOpen, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import dockerComposeImporter from '../../../src-tauri/resources/project-importers/docker-compose/starter.json';
import { errorText, useI18n } from '../../i18n';
import {
  type CreatedProject,
  cancelDockerImport,
  createProject,
  type DockerImportPreview,
  type DockerImportProgress,
  type GlobalProjectEngines,
  getGlobalProjectEngines,
  getGoVersions,
  getProjectModuleOptions,
  getPythonVersions,
  getRustAddon,
  type ImportedDockerProject,
  importDockerProject,
  type ProjectModuleOptions,
  pickDockerComposeFile,
  pickOsPanelDirectory,
  previewDockerImport,
  restoreDockerDependencies,
} from '../../ospanel';
import {
  defaultDatabaseUser,
  projectDatabaseEngines,
  suggestedDatabaseName,
  validDatabaseName,
} from '../../projectDatabase';
import { displayProjectDomain, normalizeProjectDomain } from '../../projectDomain';
import { modulesNeedingStart, preferRunningModules } from '../../projectModuleStatus';
import { listProjectStarters } from '../../projectStarters';
import {
  BUILTIN_TEMPLATES,
  compatibleStarterNodeEngines,
  compatibleStarterPhpEngines,
  DEFAULT_TEMPLATE_ID,
  missingRuntimeAddon,
  PROJECT_TEMPLATES,
  type ProjectTemplate,
  type ProjectTemplateId,
  preferredTemplateEngine,
  preferredTemplateHttpEngine,
  projectTemplate,
  projectTemplateForDomain,
  type RuntimeAddon,
  starterFilePaths,
  starterPhpVersions,
  starterTemplate,
  starterText,
} from '../../projectTemplates';
import { copyText, formatSize, type Notify, statusLabel, useDismiss } from '../shared';
import {
  Actions,
  Button,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPanel,
  EmptyState,
  ErrorNotice,
  Field,
  Input,
  NoticeText,
  OperationProgress,
  PathText,
  Select,
} from '../ui';
import { InstallationLog } from '../widgets/InstallationLog';
import { MenuSelect } from '../widgets/MenuSelect';
import {
  ProjectApplicationButton,
  ProjectApplicationNotice,
  useProjectApplication,
} from '../widgets/ProjectApplicationControls';
import { useProjectEngineUpdates } from '../widgets/useProjectEngineUpdates';
import { defaultEngineLabel, ModuleSelect } from './ModuleSelect';
import './createProject.css';

// A starter ID cannot contain a colon.
const DOCKER_IMPORT = dockerComposeImporter.id;

async function readRuntimeAddonVersion(addon: RuntimeAddon): Promise<string | undefined> {
  if (addon === 'python') return (await getPythonVersions()).primary ?? undefined;
  if (addon === 'go') return (await getGoVersions()).activeVersion ?? undefined;

  const rust = await getRustAddon();
  if (rust.systemPrimary) return rust.system?.version;
  return rust.primary ? rust.toolchainVersions[rust.primary] : undefined;
}

function RuntimeAddonVersion({
  addon,
  availableAddons,
  hintId,
}: {
  addon: RuntimeAddon;
  availableAddons: ProjectModuleOptions['runtimeAddons'];
  hintId: string;
}) {
  const { t } = useI18n();
  const [version, setVersion] = useState<string>();
  const available = availableAddons?.includes(addon);
  const label = t('templates.addonVersion', { addon: t(`addons.${addon}.title`) });
  const autoLabel = defaultEngineLabel(
    t('projects.modulesAuto'),
    t('projects.defaultNotSet'),
    available ? (version ?? null) : null,
  );

  useEffect(() => {
    if (!availableAddons?.includes(addon)) return;
    let active = true;
    setVersion(undefined);
    void readRuntimeAddonVersion(addon)
      .then((value) => {
        if (active) setVersion(value);
      })
      .catch(() => {
        if (active) setVersion(undefined);
      });
    return () => {
      active = false;
    };
  }, [addon, availableAddons]);

  return (
    <div className="module-select">
      <span>{label}</span>
      <Select
        className="filter-button"
        aria-label={label}
        aria-describedby={hintId}
        defaultValue="auto"
        displayLabel={autoLabel}
      >
        <option value="auto">{autoLabel}</option>
      </Select>
    </div>
  );
}

function DatabaseEngineSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (engine: string) => void;
}) {
  // Not a <label>: the trigger button carries its own accessible name via aria-label.
  return (
    <div className="module-select">
      <span>{label}</span>
      <MenuSelect align="start" ariaLabel={label} value={value} options={options} onChange={onChange} />
    </div>
  );
}

// Prefers the starter's declared default database family when one of its modules
// is installed; otherwise returns "" so the
// caller falls back to the best-installed engine across all allowed families.
function preferredDatabaseEngine(template: ProjectTemplate, engines: string[]): string {
  const family = template.database?.defaultEngine;
  const prefix: Record<string, string> = {
    mysql: 'MySQL-',
    mariadb: 'MariaDB-',
    postgresql: 'PostgreSQL-',
  };
  const start = family ? prefix[family] : '';
  if (!start) return '';
  const match = engines.filter((engine) => engine.startsWith(start));
  return match.length ? preferredTemplateEngine(match, '') : '';
}

export function CreateProjectDialog({
  notify,
  startWithDockerImport = false,
  onCreated,
  onConfigure,
  onRestartPanel,
  onClose,
  onManageTemplates,
}: {
  notify: Notify;
  startWithDockerImport?: boolean;
  onCreated: (created: CreatedProject) => void;
  onConfigure?: (created: CreatedProject) => void;
  onRestartPanel: () => void;
  onClose: () => void;
  onManageTemplates?: () => void;
}) {
  const { t, lang } = useI18n();
  const [options, setOptions] = useState<ProjectModuleOptions | null>(null);
  const [domain, setDomain] = useState('');
  const [templateId, setTemplateId] = useState<ProjectTemplateId>(
    startWithDockerImport ? DOCKER_IMPORT : DEFAULT_TEMPLATE_ID,
  );
  const [templateChosenManually, setTemplateChosenManually] = useState(startWithDockerImport);
  const importing = templateId === DOCKER_IMPORT;
  const composePathId = useId();
  const [composeFile, setComposeFile] = useState({ path: '', source: '', delay: 0 });
  const [composeResult, setComposeResult] = useState<{
    file: typeof composeFile;
    preview?: DockerImportPreview;
    error?: unknown;
  } | null>(null);
  const currentComposeResult = composeResult?.file === composeFile ? composeResult : null;
  const composePreview = currentComposeResult?.preview;
  const canChooseSource =
    !!composePreview ||
    (currentComposeResult?.error instanceof Error &&
      ['err.dockerImportSources', 'err.dockerImportSourceFolder'].includes(
        currentComposeResult.error.message,
      ));
  const composePath = composeFile.path.trim();
  const [composeProgress, setComposeProgress] = useState<DockerImportProgress | null>(null);
  const [cancellingCompose, setCancellingCompose] = useState(false);
  const canCancelCompose = composeProgress !== null && composeProgress.phase !== 'publishing';
  const [importedProject, setImportedProject] = useState<ImportedDockerProject | null>(null);
  const [dependenciesRestored, setDependenciesRestored] = useState(false);
  const [dependencyOutput, setDependencyOutput] = useState('');
  const application = useProjectApplication(importedProject?.hasPackageJson ? importedProject : null);
  const canRestore = !!importedProject?.dependencyDirectories.length;
  const suggestedDomain = useRef('');
  const [globalEngines, setGlobalEngines] = useState<GlobalProjectEngines | null>(null);
  useProjectEngineUpdates(setOptions, setGlobalEngines);
  const [backendPort, setBackendPort] = useState('3000');
  const [initGit, setInitGit] = useState(false);
  const [databaseEngine, setDatabaseEngine] = useState('none');
  const [databaseName, setDatabaseName] = useState<string | null>(null);
  const [databaseUser, setDatabaseUser] = useState('root');
  const [databasePassword, setDatabasePassword] = useState('');
  const [templates, setTemplates] = useState(PROJECT_TEMPLATES);
  const availableTemplates = templates.filter(
    ({ starter }) => !missingRuntimeAddon(starter?.manifest, options?.runtimeAddons),
  );
  const [exampleId, setExampleId] = useState('');
  const baseTemplate =
    templates.find((item) => item.id === templateId) ?? projectTemplate(DEFAULT_TEMPLATE_ID);
  const examples = baseTemplate.starter?.manifest.examples ?? [];
  const example = examples.find(({ id }) => id === exampleId) ?? examples[0];
  const template =
    baseTemplate.starter && example ? starterTemplate(baseTemplate.starter, example.id) : baseTemplate;
  const requiredAddons = template.starter?.manifest.requiredAddons ?? [];
  const showPhpEngine = template.php || requiredAddons.length === 0;
  const addonVersionHintId = useId();
  const missingAddon = missingRuntimeAddon(template.starter?.manifest, options?.runtimeAddons);
  const filePaths = starterFilePaths(template, lang);
  const nodeTools = template.starter?.manifest.nodeTools;
  const portLabel = starterText(nodeTools?.portLabel, lang) || t('templates.backendPort');
  const nodeEngines = compatibleStarterNodeEngines(template, options?.nodeEngines ?? []);
  const phpEngines = compatibleStarterPhpEngines(template, options?.phpEngines ?? []);
  useEffect(() => {
    void listProjectStarters()
      .then((entries) =>
        setTemplates([
          ...BUILTIN_TEMPLATES,
          ...entries.flatMap((entry) => (entry.document ? [starterTemplate(entry.document)] : [])),
        ]),
      )
      .catch(() => {});
  }, []);
  const [httpEngine, setHttpEngine] = useState('auto');
  const [phpEngineChoice, setPhpEngine] = useState('auto');
  const [nodeEngine, setNodeEngine] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<{ message: string; field?: 'domain' } | null>(null);
  const [recovery, setRecovery] = useState<{ id: string; message: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const windowRef = useRef<HTMLDivElement>(null);
  const domainRef = useRef<HTMLInputElement>(null);
  const domainErrorId = useId();
  const normalizedDomain = normalizeProjectDomain(domain);
  const domainError =
    domain.trim() && !normalizedDomain
      ? t('err.invalidDomain')
      : createError?.field === 'domain'
        ? createError.message
        : null;
  const database = template.database;
  const hasDatabase = database?.enabled ?? false;
  const dbName = databaseName ?? suggestedDatabaseName(normalizedDomain ?? '');
  const dbEngines = projectDatabaseEngines(database, options?.databaseEngines ?? []);
  const supportsSqlite = database?.engines.includes('sqlite') ?? false;
  const databaseRequired = database?.required ?? false;
  const statuses = options?.moduleStatuses;
  const hasPhpVersionRestriction =
    Boolean(template.starter?.manifest.install?.phpMinVersion) || starterPhpVersions(template).length > 0;
  const phpEngine =
    hasPhpVersionRestriction && !phpEngines.includes(phpEngineChoice)
      ? preferredTemplateEngine(preferRunningModules(phpEngines, statuses), globalEngines?.phpEngine)
      : phpEngineChoice;
  const moduleLabel = useCallback(
    (engine: string) => (statuses ? `${engine} · ${statusLabel(statuses[engine] ?? 'unknown', t)}` : engine),
    [statuses, t],
  );
  const databaseOptions = useMemo(
    () => [
      ...(supportsSqlite ? [{ value: 'sqlite', label: t('projectDb.sqlite') }] : []),
      ...dbEngines.map((engine) => ({
        value: engine,
        label: moduleLabel(engine),
      })),
      ...(databaseRequired ? [] : [{ value: 'none', label: t('projectDb.later') }]),
    ],
    [supportsSqlite, dbEngines, databaseRequired, moduleLabel, t],
  );
  const changeDatabaseEngine = useCallback((engine: string) => {
    setDatabaseEngine(engine);
    setDatabaseUser(defaultDatabaseUser(engine));
    setDatabasePassword('');
  }, []);
  // "Default (Nginx)" — the global value from the panel's own Settings → Projects.
  const defaultLabel = (global: string) =>
    defaultEngineLabel(
      t('projects.modulesAuto'),
      t('projects.defaultNotSet'),
      globalEngines === null ? null : global,
    );
  const databaseValid =
    !hasDatabase ||
    (databaseEngine === 'none' && !databaseRequired) ||
    (validDatabaseName(dbName) &&
      (databaseEngine === 'sqlite' || (dbEngines.includes(databaseEngine) && !!databaseUser.trim())));
  const unavailable = (engine: string, available: string[]) =>
    !engine || (engine === 'auto' ? available.length === 0 : !available.includes(engine));
  const missingModule =
    !template.inheritEngines && options
      ? unavailable(httpEngine, options.httpEngines) ||
        (template.php && unavailable(phpEngine, phpEngines)) ||
        (template.node && unavailable(nodeEngine, nodeEngines))
      : false;
  const installer = template.starter?.manifest.install;
  const usesPort = template.node && !installer?.nodeScaffold;
  const validPort = !usesPort || (/^\d+$/.test(backendPort) && +backendPort >= 1 && +backendPort <= 65535);
  const hasInstaller = !!installer || !!template.exampleInstaller;
  const modulesToStart = installer?.nodeScaffold
    ? []
    : modulesNeedingStart(statuses, [httpEngine, phpEngine, ...(hasDatabase ? [databaseEngine] : [])]);
  const startOnCreate = !template.inheritEngines && !hasInstaller && modulesToStart.length > 0;
  const creationBlocked = importing
    ? !composePreview?.source
    : !!missingAddon || missingModule || !validPort || !databaseValid;

  // Focus after mounting — otherwise the browser returns it to the previous element.
  const loaded = options !== null;
  useEffect(() => {
    if (loaded) domainRef.current?.focus();
  }, [loaded]);

  useEffect(() => {
    if (!busy && createError?.field === 'domain') domainRef.current?.focus();
  }, [busy, createError]);

  const refreshVersions = async () => {
    if (refreshing || busy) return;
    setRefreshing(true);
    try {
      const available = await getProjectModuleOptions();
      setOptions(available);
      const refreshed = compatibleStarterNodeEngines(template, available.nodeEngines);
      setNodeEngine((current) =>
        refreshed.includes(current) || current === 'auto'
          ? current
          : template.node
            ? preferredTemplateEngine(refreshed, globalEngines?.nodeEngine)
            : '',
      );
    } catch (error) {
      notify(errorText(t, error, 'projects.toastModulesFailed'));
    } finally {
      setRefreshing(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: engine options are read once when the dialog opens — onClose/notify/t are unstable and would cause a refetch loop
  useEffect(() => {
    void (async () => {
      try {
        const [available, globals] = await Promise.all([
          getProjectModuleOptions(),
          Promise.resolve(getGlobalProjectEngines()).catch(() => null),
        ]);
        setOptions(available);
        setGlobalEngines(globals ?? null);
      } catch (error) {
        notify(errorText(t, error, 'projects.toastModulesFailed'));
        onClose();
      }
    })();
  }, []);

  useDismiss(windowRef, onClose, !busy && !application.pending);
  const selectDatabaseDefault = (next: ProjectTemplate) => {
    const engines = preferRunningModules(
      projectDatabaseEngines(next.database, options?.databaseEngines ?? []),
      statuses,
    );
    const defaultEngine = next.database?.defaultEngine;
    const engine =
      defaultEngine === 'sqlite' || defaultEngine === 'none'
        ? defaultEngine
        : preferredDatabaseEngine(next, engines) || preferredTemplateEngine(engines, '') || 'none';
    changeDatabaseEngine(engine);
  };
  const selectTemplate = (id: ProjectTemplateId) => {
    setTemplateId(id);
    setExampleId('');
    setCreateError(null);
    if (id === DOCKER_IMPORT) return;
    const next = templates.find((item) => item.id === id) ?? projectTemplate(id);
    selectDatabaseDefault(next);
    if (!options) return;
    setHttpEngine(
      next.inheritEngines
        ? 'auto'
        : preferredTemplateHttpEngine(
            next,
            preferRunningModules(options.httpEngines, statuses),
            globalEngines?.httpEngine,
          ),
    );
    setPhpEngine(
      next.inheritEngines
        ? 'auto'
        : next.php
          ? preferredTemplateEngine(
              preferRunningModules(compatibleStarterPhpEngines(next, options.phpEngines), statuses),
              globalEngines?.phpEngine,
            )
          : '',
    );
    setNodeEngine(
      next.inheritEngines
        ? 'auto'
        : next.node
          ? preferredTemplateEngine(
              compatibleStarterNodeEngines(next, options.nodeEngines),
              globalEngines?.nodeEngine,
            )
          : '',
    );
  };

  if (options && !busy && !templateChosenManually) {
    const nextId = projectTemplateForDomain(normalizedDomain, [...availableTemplates, dockerComposeImporter]);
    if (nextId !== templateId) selectTemplate(nextId);
  }

  useEffect(() => {
    if (!importing || !composePath) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void previewDockerImport(composePath, composeFile.source || undefined).then(
        (preview) => {
          if (!active) return;
          setComposeResult({ file: composeFile, preview });
          const previous = suggestedDomain.current;
          const suggested = preview.domain ?? '';
          suggestedDomain.current = suggested;
          setDomain((current) => (!current.trim() || current === previous ? suggested : current));
        },
        (error) => {
          if (active) setComposeResult({ file: composeFile, error });
        },
      );
    }, composeFile.delay);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [composeFile, composePath, importing]);

  const changeComposePath = (path: string, delay = 0) => {
    if (path.trim()) setTemplateChosenManually(true);
    setComposeFile((current) => ({
      path,
      source: current.path.trim() === path.trim() ? current.source : '',
      delay,
    }));
    setCreateError(null);
  };

  const browseComposeSource = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const source = await pickOsPanelDirectory(
        composePreview?.source ?? undefined,
        t('dockerImport.chooseSource'),
      );
      if (source) {
        setComposeFile((current) => ({ ...current, source, delay: 0 }));
        setCreateError(null);
      }
    } catch (error) {
      setCreateError({ message: errorText(t, error, 'err.dockerImportSourceFolder') });
    } finally {
      setBusy(false);
    }
  };

  const browseCompose = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const path = await pickDockerComposeFile(t('dockerImport.file'));
      if (path) changeComposePath(path);
    } catch (error) {
      setCreateError({ message: errorText(t, error, 'err.dockerImportFile') });
    } finally {
      setBusy(false);
    }
  };

  const cancelCompose = async () => {
    setCancellingCompose(true);
    try {
      if (!(await cancelDockerImport())) setCancellingCompose(false);
    } catch (error) {
      setCancellingCompose(false);
      setCreateError({ message: errorText(t, error, 'projects.toastCreateFailed') });
    }
  };

  const restoreDependencies = async () => {
    if (!importedProject || busy || dependenciesRestored) return;
    setBusy(true);
    setCreateError(null);
    setDependencyOutput('');
    try {
      await restoreDockerDependencies(
        importedProject.domain,
        importedProject.dependencyDirectories,
        (output) => {
          if (output) setDependencyOutput((current) => (current + output).slice(-20000));
        },
      );
      setDependenciesRestored(true);
    } catch (error) {
      setCreateError({ message: errorText(t, error, 'err.dockerImportDependencies') });
    } finally {
      setBusy(false);
    }
  };

  const changeDomain = (value: string) => {
    setDomain(value);
    setCreateError(null);
  };

  const create = async () => {
    if (busy || (!recovery && (refreshing || creationBlocked))) return;
    if (!normalizedDomain) {
      setCreateError({ message: t('err.invalidDomain'), field: 'domain' });
      return;
    }

    setBusy(true);
    setCreateError(null);
    let acceptingProgress = true;

    try {
      const imported =
        composePreview && importing
          ? await importDockerProject(
              composePath,
              normalizedDomain,
              composePreview.revision,
              (progress) => {
                if (acceptingProgress) setComposeProgress(progress);
              },
              composeFile.source || undefined,
            )
          : null;
      const created =
        imported ??
        (await createProject(
          recovery
            ? { domain: normalizedDomain, recovery: recovery.id }
            : {
                language: lang,
                domain: normalizedDomain,
                httpEngine: httpEngine === 'auto' ? undefined : httpEngine,
                phpEngine: !showPhpEngine || phpEngine === 'auto' ? undefined : phpEngine,
                ...(hasDatabase
                  ? {
                      database: {
                        engine: databaseEngine,
                        name: databaseEngine === 'none' ? '' : dbName,
                        username:
                          databaseEngine === 'sqlite' || databaseEngine === 'none' ? '' : databaseUser.trim(),
                        password:
                          databaseEngine === 'sqlite' || databaseEngine === 'none' ? '' : databasePassword,
                      },
                    }
                  : {}),
                nodeEngine: nodeEngine === 'auto' ? undefined : nodeEngine,
                ...(example ? { example: example.id } : {}),
                ...(initGit ? { initGit: true } : {}),
                ...(!template.inheritEngines && !hasInstaller && statuses
                  ? { approvedModuleStarts: modulesToStart }
                  : {}),
                ...(template.id === DEFAULT_TEMPLATE_ID
                  ? {}
                  : { template: template.id, ...(usesPort ? { backendPort: +backendPort } : {}) }),
              },
        ));

      onCreated(created);
      if (!importing && (hasDatabase || nodeTools || template.exampleInstaller)) onConfigure?.(created);
      const domain = displayProjectDomain(created.domain);
      // Starter packages carry their own created message; the generic fallback stays in the dictionary.
      const message =
        starterText(template.starter?.manifest.createdMessage, lang).replace('{domain}', domain) ||
        t(importing || template.inheritEngines ? 'projects.toastCreated' : 'templates.created', { domain });
      notify(message, {
        label: t('projects.restartPanel'),
        run: onRestartPanel,
      });
      if (imported && (imported.dependencyDirectories.length || imported.hasPackageJson))
        setImportedProject(imported);
      else onClose();
    } catch (error) {
      const message = errorText(t, error, 'projects.toastCreateFailed');
      const recoveryId =
        error instanceof Error && error.message === 'err.projectCreateRecovery'
          ? (error as Error & { params?: Record<string, string> }).params?.recovery
          : undefined;
      if (recoveryId) {
        setRecovery({ id: recoveryId, message });
        return;
      }
      const domainFailed =
        !recovery &&
        error instanceof Error &&
        (error.message === 'err.projectExists' || error.message === 'err.invalidDomain');
      setCreateError({
        message,
        field: domainFailed ? 'domain' : undefined,
      });
      if (!recovery && !importing && !template.inheritEngines) {
        await getProjectModuleOptions()
          .then(setOptions)
          .catch(() => {});
      }
    } finally {
      acceptingProgress = false;
      setComposeProgress(null);
      setCancellingCompose(false);
      setBusy(false);
    }
  };

  return (
    <DialogOverlay className="modal-overlay">
      <DialogPanel
        size="lg"
        className="modal-window create-project-window"
        role="dialog"
        aria-modal="true"
        aria-label={t('projects.new')}
        ref={windowRef}
      >
        <DialogHeader className="modal-head">
          <div>
            <span className="eyebrow">{t('nav.projects')}</span>
            <h3 className="modal-title">{t('projects.new')}</h3>
          </div>
          <Button
            variant="ghost"
            square
            type="button"
            className="icon-button"
            disabled={busy || application.pending}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </Button>
        </DialogHeader>
        {!importedProject && (
          <p className="modal-hint">
            <PathText
              text={
                normalizedDomain
                  ? t('projects.createHintPath', { path: `home/${normalizedDomain}` })
                  : t('projects.createHint')
              }
            />
          </p>
        )}
        {importedProject ? (
          <DialogBody className="modal-body create-project-body compose-import-result">
            <p>{t('projects.toastCreated', { domain: displayProjectDomain(importedProject.domain) })}</p>
            {canRestore &&
              (busy ? (
                <OperationProgress label={t('dockerImport.restoring')} />
              ) : (
                <p className="modal-hint" role="status">
                  {t(dependenciesRestored ? 'dockerImport.restored' : 'dockerImport.restoreHint')}
                </p>
              ))}
            {importedProject.hasPackageJson && <ProjectApplicationNotice application={application} />}
            {createError && <NoticeText role="alert">{createError.message}</NoticeText>}
            {dependencyOutput && (
              <InstallationLog
                label={t('dockerImport.restoreLog')}
                output={dependencyOutput}
                open={busy || !!createError}
              />
            )}
          </DialogBody>
        ) : options ? (
          <DialogBody className="modal-body create-project-body">
            <fieldset className="create-project-fields" disabled={busy || !!recovery}>
              <Field className="module-select">
                <span>{t('projects.createDomain')}</span>
                <Input
                  ref={domainRef}
                  type="text"
                  value={domain}
                  aria-invalid={!!domainError}
                  aria-describedby={domainError ? domainErrorId : undefined}
                  onChange={(event) => changeDomain(event.target.value)}
                  placeholder={t('projects.createDomainPlaceholder')}
                />
              </Field>
              {domainError && <ErrorNotice id={domainErrorId}>{domainError}</ErrorNotice>}
              {normalizedDomain && !normalizedDomain.includes('.') && (
                <div className="modal-hint">
                  <p>{t('projects.domainZoneHint')}</p>
                  <Button
                    variant="ghost"
                    type="button"
                    className="text-button"
                    onClick={() => changeDomain(`${normalizedDomain}.test`)}
                  >
                    {t('projects.useTestDomain', {
                      domain: displayProjectDomain(`${normalizedDomain}.test`),
                    })}
                  </Button>
                </div>
              )}
              <div className="module-select">
                <span>{t('templates.label')}</span>
                <MenuSelect<ProjectTemplateId>
                  align="start"
                  ariaLabel={t('templates.label')}
                  value={templateId}
                  disabled={refreshing}
                  options={[
                    ...availableTemplates.map((template) => ({
                      value: template.id,
                      label: starterText(template.name, lang),
                    })),
                    { value: DOCKER_IMPORT, label: t('dockerImport.title') },
                  ]}
                  onChange={(id) => {
                    setTemplateChosenManually(true);
                    selectTemplate(id);
                  }}
                />
              </div>
              {importing ? (
                <>
                  <div className="module-select compose-import-path">
                    <Field htmlFor={composePathId}>{t('dockerImport.file')}</Field>
                    <Input
                      id={composePathId}
                      type="text"
                      value={composeFile.path}
                      placeholder="compose.yaml"
                      onChange={(event) => changeComposePath(event.target.value, 400)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && composePath) changeComposePath(composePath);
                      }}
                    />
                    <Button type="button" className="secondary-button" onClick={() => void browseCompose()}>
                      <FolderOpen size={14} />
                      {t('dockerImport.browse')}
                    </Button>
                  </div>
                  {composePath && !currentComposeResult && (
                    <p className="modal-hint" role="status">
                      {t('common.loading')}
                    </p>
                  )}
                  {currentComposeResult && !composePreview && (
                    <NoticeText role="alert">
                      {errorText(t, currentComposeResult.error, 'err.dockerImportFile')}
                    </NoticeText>
                  )}
                  {composePreview && (
                    <section className="project-template-preview" aria-label={t('templates.preview')}>
                      <dl>
                        {[
                          [t('dockerImport.source'), composePreview.source ?? t('dockerImport.noSource')],
                          ...(composePreview.source
                            ? [[t('workspace.webRoot'), composePreview.webRoot]]
                            : []),
                          ...(composePreview.databaseEngine
                            ? [[t('common.database'), composePreview.databaseEngine]]
                            : []),
                          [
                            t('workspace.httpEngine'),
                            composePreview.httpEngine === 'auto'
                              ? defaultLabel(globalEngines?.httpEngine ?? '')
                              : composePreview.httpEngine,
                          ],
                          [
                            t('workspace.phpEngine'),
                            composePreview.phpEngine === 'auto'
                              ? defaultLabel(globalEngines?.phpEngine ?? '')
                              : composePreview.phpEngine,
                          ],
                          [
                            t('workspace.nodeEngine'),
                            composePreview.nodeEngine === 'auto'
                              ? defaultLabel(globalEngines?.nodeEngine ?? '')
                              : composePreview.nodeEngine,
                          ],
                          ...(composePreview.backendPort
                            ? [[portLabel, String(composePreview.backendPort)]]
                            : []),
                          ...(composePreview.startCommand
                            ? [[t('workspace.appStartCommand'), composePreview.startCommand]]
                            : []),
                        ].map(([label, value]) => (
                          <div key={label}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                          </div>
                        ))}
                      </dl>
                      {composePreview.phpUnavailable && (
                        <NoticeText role="status">{t('dockerImport.phpUnavailable')}</NoticeText>
                      )}
                    </section>
                  )}
                  {canChooseSource && (
                    <>
                      {composePreview && !composePreview.source && (
                        <NoticeText role="status">{t('dockerImport.sourceRequired')}</NoticeText>
                      )}
                      <Actions>
                        <Button
                          type="button"
                          className="secondary-button"
                          onClick={() => void browseComposeSource()}
                        >
                          <FolderOpen size={14} />
                          {t('dockerImport.chooseSource')}
                        </Button>
                      </Actions>
                    </>
                  )}
                  {composePreview?.source && <p className="modal-hint">{t('dockerImport.hint')}</p>}
                </>
              ) : (
                <>
                  <section className="project-template-preview" aria-label={t('templates.preview')}>
                    <p>
                      <PathText text={starterText(template.description, lang)} />
                    </p>
                    {(template.projectRoot || template.webRoot) && (
                      <dl>
                        {template.projectRoot && (
                          <div>
                            <dt>{t('workspace.projectRoot')}</dt>
                            <dd>{template.projectRoot}</dd>
                          </div>
                        )}
                        {template.webRoot && (
                          <div>
                            <dt>{t('workspace.webRoot')}</dt>
                            <dd>{template.webRoot}</dd>
                          </div>
                        )}
                      </dl>
                    )}
                    {template.nextStep && (
                      <p className="template-next-step">{starterText(template.nextStep, lang)}</p>
                    )}
                    <details>
                      <summary>
                        <FileCode2 size={14} />
                        {t('templates.files', { n: filePaths.length + (hasDatabase ? 2 : 0) })}
                      </summary>
                      <ul>
                        {[
                          ...template.directories.map((path) => `${path}/`),
                          ...(hasDatabase ? ['.osp/database.json', '.osp/.gitignore'] : []),
                          ...filePaths.map((file) =>
                            file.replace(/\{domain\}/g, normalizedDomain ?? '<domain>'),
                          ),
                        ]
                          .sort((a, b) => a.localeCompare(b, lang))
                          .map((path) => (
                            <li key={path}>{path}</li>
                          ))}
                      </ul>
                    </details>
                  </section>
                  <div
                    className={`create-project-engines ${template.node && !nodeEngines.length ? 'without-node' : ''}`}
                  >
                    <ModuleSelect
                      label={t('workspace.httpEngine')}
                      value={httpEngine}
                      options={options.httpEngines}
                      optionLabel={moduleLabel}
                      autoLabel={defaultLabel(globalEngines?.httpEngine ?? '')}
                      includeAuto={template.inheritEngines}
                      globalHint={null}
                      onChange={setHttpEngine}
                    />
                    {showPhpEngine && (
                      <ModuleSelect
                        label={t('workspace.phpEngine')}
                        value={phpEngine}
                        options={phpEngines}
                        optionLabel={moduleLabel}
                        autoLabel={defaultLabel(globalEngines?.phpEngine ?? '')}
                        includeAuto={hasPhpVersionRestriction ? false : template.inheritEngines}
                        globalHint={null}
                        noneLabel={
                          template.inheritEngines || template.php ? undefined : t('templates.unused')
                        }
                        onChange={setPhpEngine}
                      />
                    )}
                    {requiredAddons.map((addon) => (
                      <RuntimeAddonVersion
                        key={addon}
                        addon={addon}
                        availableAddons={options.runtimeAddons}
                        hintId={addonVersionHintId}
                      />
                    ))}
                    {(!template.node || nodeEngines.length > 0) && (
                      <ModuleSelect
                        label={t('workspace.nodeEngine')}
                        value={nodeEngine}
                        options={nodeEngines}
                        optionLabel={(engine) =>
                          statuses ? `${engine} · ${t('projectModules.installed')}` : engine
                        }
                        autoLabel={defaultLabel(globalEngines?.nodeEngine ?? '')}
                        includeAuto={template.inheritEngines}
                        globalHint={null}
                        noneLabel={
                          template.inheritEngines || template.node ? undefined : t('templates.unused')
                        }
                        onChange={setNodeEngine}
                      />
                    )}
                  </div>
                  {example && (
                    <div className="module-select">
                      <span>{t('templates.example')}</span>
                      <MenuSelect
                        ariaLabel={t('templates.example')}
                        value={example.id}
                        options={examples.map(({ id, label }) => ({
                          value: id,
                          label: starterText(label, lang),
                        }))}
                        onChange={(id) => {
                          setExampleId(id);
                          setCreateError(null);
                          if (baseTemplate.starter)
                            selectDatabaseDefault(starterTemplate(baseTemplate.starter, id));
                        }}
                      />
                    </div>
                  )}
                  {requiredAddons.length > 0 && (
                    <p id={addonVersionHintId} className="modal-hint">
                      {t('templates.addonVersionHint')}
                    </p>
                  )}
                  {template.node && !nodeEngines.length && (
                    <section
                      className="project-template-preview create-project-node-missing"
                      aria-label={t('workspace.nodeEngine')}
                    >
                      <p role="alert">
                        {options.nvmAvailable === false
                          ? t('templates.node.nvmMissing')
                          : starterText(nodeTools?.runtimeHint, lang) || t('templates.node.missing')}
                      </p>
                      {options.nvmAvailable !== false && <code>osp node install lts</code>}
                      <Actions className="row-actions">
                        {options.nvmAvailable !== false && (
                          <Button
                            type="button"
                            className="secondary-button"
                            onClick={() =>
                              void copyText(t, 'osp node install lts', 'templates.node.command', notify)
                            }
                          >
                            <Copy size={13} />
                            {t('templates.node.copy')}
                          </Button>
                        )}
                        <Button
                          type="button"
                          className="secondary-button"
                          disabled={refreshing}
                          onClick={() => void refreshVersions()}
                        >
                          <RefreshCw size={13} />
                          {t(refreshing ? 'common.loading' : 'templates.node.refresh')}
                        </Button>
                      </Actions>
                    </section>
                  )}
                  {hasDatabase && (
                    <section className="create-project-database" aria-label={t('common.database')}>
                      <h4>{t('common.database')}</h4>
                      <DatabaseEngineSelect
                        label={t('projectDb.engine')}
                        value={databaseEngine}
                        options={databaseOptions}
                        onChange={changeDatabaseEngine}
                      />
                      {databaseEngine !== 'none' && (
                        <>
                          <Field className="module-select">
                            <span>{t('projectDb.name')}</span>
                            <Input
                              value={dbName}
                              maxLength={63}
                              autoComplete="off"
                              aria-invalid={!validDatabaseName(dbName)}
                              onChange={(event) => setDatabaseName(event.target.value)}
                            />
                          </Field>
                          {!validDatabaseName(dbName) && (
                            <p className="modal-hint" role="alert">
                              {t('projectDb.invalidName')}
                            </p>
                          )}
                          {databaseEngine === 'sqlite' ? (
                            <p className="modal-hint">
                              <PathText
                                text={
                                  starterText(database?.sqliteHint, lang).replace('{name}', dbName) ||
                                  t('projectDb.sqliteHint', { path: `database/${dbName}.sqlite` })
                                }
                              />
                            </p>
                          ) : (
                            <>
                              <div className="create-project-db-credentials">
                                <Field className="module-select">
                                  <span>{t('projectDb.user')}</span>
                                  <Input
                                    value={databaseUser}
                                    maxLength={128}
                                    autoComplete="off"
                                    onChange={(event) => setDatabaseUser(event.target.value)}
                                  />
                                </Field>
                                <Field className="module-select">
                                  <span>{t('projectDb.password')}</span>
                                  <Input
                                    type="password"
                                    value={databasePassword}
                                    maxLength={1024}
                                    autoComplete="new-password"
                                    onChange={(event) => setDatabasePassword(event.target.value)}
                                  />
                                </Field>
                              </div>
                              <p className="modal-hint">
                                <PathText text={t('projectDb.hint')} />
                              </p>
                            </>
                          )}
                        </>
                      )}
                      {hasDatabase && dbEngines.length === 0 && (
                        <p className="modal-hint">
                          {starterText(database?.missing, lang) || t('projectDb.missing')}
                        </p>
                      )}
                    </section>
                  )}
                  {usesPort && (
                    <Field className="module-select">
                      <span>{portLabel}</span>
                      <Input
                        aria-label={portLabel}
                        type="number"
                        min={1}
                        max={65535}
                        value={backendPort}
                        aria-invalid={!validPort}
                        onChange={(event) => setBackendPort(event.target.value)}
                      />
                    </Field>
                  )}
                  <Field className="create-project-git">
                    <Input
                      type="checkbox"
                      checked={initGit}
                      onChange={(event) => setInitGit(event.target.checked)}
                    />
                    {t('projects.initGit')}
                  </Field>
                  {missingModule && (!template.node || nodeEngines.length > 0 || !httpEngine) && (
                    <p className="modal-hint" role="alert">
                      {t('templates.missingModules')}
                    </p>
                  )}
                  {!validPort && (
                    <p className="modal-hint" role="alert">
                      {t('templates.invalidPort')}
                    </p>
                  )}
                  {!template.inheritEngines && modulesToStart.length > 0 && (
                    <p className="modal-hint">
                      {t(hasInstaller ? 'projectModules.startBeforeInstall' : 'projectModules.toStart', {
                        modules: modulesToStart.join(', '),
                      })}
                    </p>
                  )}
                </>
              )}
              {!createError && missingAddon && (
                <NoticeText role="alert">
                  {t('err.projectTemplateAddon', { addon: t(`addons.${missingAddon}.title`) })}
                </NoticeText>
              )}
            </fieldset>
          </DialogBody>
        ) : (
          <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
        )}
        {recovery && <ErrorNotice className="create-project-error">{recovery.message}</ErrorNotice>}
        {createError && !createError.field && !importedProject && (
          <ErrorNotice className="create-project-error">{createError.message}</ErrorNotice>
        )}
        {composeProgress && (
          <OperationProgress
            className="compose-import-progress"
            label={t(
              cancellingCompose ? 'dockerImport.cancelling' : `dockerImport.${composeProgress.phase}`,
              {
                size: formatSize(composeProgress.bytes),
                total: formatSize(composeProgress.total ?? 0),
              },
            )}
            ariaLabel={t('dockerImport.progress')}
            received={
              !cancellingCompose && composeProgress.phase === 'copying' ? composeProgress.bytes : undefined
            }
            total={composeProgress.total}
          />
        )}
        <DialogFooter
          className={
            importedProject?.hasPackageJson ? 'modal-foot compose-import-launch-footer' : 'modal-foot'
          }
        >
          {onManageTemplates && !importedProject && (
            <Button
              variant="ghost"
              type="button"
              className="text-button"
              disabled={busy || !!recovery}
              onClick={onManageTemplates}
            >
              {t('starter.manage')}
            </Button>
          )}
          <span className="modal-path">
            {normalizedDomain ? `home/${normalizedDomain}/.osp/project.ini` : '\u00A0'}
          </span>
          <Actions className="row-actions">
            <Button
              type="button"
              className="secondary-button"
              disabled={application.pending || (busy && (!canCancelCompose || cancellingCompose))}
              onClick={canCancelCompose ? () => void cancelCompose() : onClose}
            >
              {t(canCancelCompose ? 'common.cancel' : 'common.close')}
            </Button>
            {canRestore && !dependenciesRestored && (
              <Button
                variant={importedProject?.hasPackageJson ? 'secondary' : 'primary'}
                type="button"
                className={importedProject?.hasPackageJson ? 'secondary-button' : 'primary-button'}
                disabled={busy || application.pending}
                onClick={() => void restoreDependencies()}
              >
                {t('dockerImport.restore')}
              </Button>
            )}
            {importedProject?.hasPackageJson && (
              <ProjectApplicationButton application={application} disabled={busy} />
            )}
            {!importedProject && (
              <Button
                variant="primary"
                type="button"
                className="primary-button"
                disabled={
                  busy || (!recovery && (!normalizedDomain || refreshing || !options || creationBlocked))
                }
                onClick={() => void create()}
              >
                {t(
                  recovery
                    ? 'projects.retryPublication'
                    : !importing && startOnCreate
                      ? busy
                        ? 'projectModules.starting'
                        : 'projectModules.startAndCreate'
                      : 'projects.create',
                )}
              </Button>
            )}
          </Actions>
        </DialogFooter>
      </DialogPanel>
    </DialogOverlay>
  );
}
