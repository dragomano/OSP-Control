import { Copy, FileCode2, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import type { NodePackageManager } from '../../nodePackageManagers';
import {
  type CreatedProject,
  createProject,
  type GlobalProjectEngines,
  getGlobalProjectEngines,
  getProjectModuleOptions,
  type ProjectModuleOptions,
} from '../../ospanel';
import { projectDatabaseEngines, suggestedDatabaseName, validDatabaseName } from '../../projectDatabase';
import { displayProjectDomain, normalizeProjectDomain } from '../../projectDomain';
import { modulesNeedingStart, preferRunningModules } from '../../projectModuleStatus';
import { listProjectStarters } from '../../projectStarters';
import {
  BUILTIN_TEMPLATES,
  compatibleStarterNodeEngines,
  compatibleStarterPhpEngines,
  DEFAULT_TEMPLATE_ID,
  PROJECT_TEMPLATES,
  type ProjectTemplate,
  type ProjectTemplateId,
  preferredTemplateEngine,
  preferredTemplateHttpEngine,
  projectTemplate,
  starterFilePaths,
  starterTemplate,
  starterText,
} from '../../projectTemplates';
import { copyText, type Notify, statusLabel, useDismiss } from '../shared';
import {
  Actions,
  Button,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPanel,
  EmptyState,
  Field,
  Input,
  NoticeText,
} from '../ui';
import { MenuSelect } from '../widgets/MenuSelect';
import { NodePackageManagerSelect, useNodePackageManagers } from '../widgets/NodePackageManagerSelect';
import { PathText } from '../widgets/PathText';
import { useProjectEngineUpdates } from '../widgets/useProjectEngineUpdates';
import { defaultEngineLabel, ModuleSelect } from './ModuleSelect';
import './createProject.css';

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
  const family = template.starter?.manifest.database.defaultEngine;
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
  onCreated,
  onConfigure,
  onRestartPanel,
  onClose,
  onManageTemplates,
}: {
  notify: Notify;
  onCreated: (created: CreatedProject) => void;
  onConfigure?: (created: CreatedProject) => void;
  onRestartPanel: () => void;
  onClose: () => void;
  onManageTemplates?: () => void;
}) {
  const { t, lang } = useI18n();
  const [options, setOptions] = useState<ProjectModuleOptions | null>(null);
  const [domain, setDomain] = useState('');
  const [templateId, setTemplateId] = useState<ProjectTemplateId>(DEFAULT_TEMPLATE_ID);
  const [globalEngines, setGlobalEngines] = useState<GlobalProjectEngines | null>(null);
  useProjectEngineUpdates(setOptions, setGlobalEngines);
  const [backendPort, setBackendPort] = useState('3000');
  const [databaseEngine, setDatabaseEngine] = useState('none');
  const [databaseName, setDatabaseName] = useState<string | null>(null);
  const [databaseUser, setDatabaseUser] = useState('root');
  const [databasePassword, setDatabasePassword] = useState('');
  const [templates, setTemplates] = useState(PROJECT_TEMPLATES);
  const template = templates.find((item) => item.id === templateId) ?? projectTemplate(DEFAULT_TEMPLATE_ID);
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
  const [phpEngine, setPhpEngine] = useState('auto');
  const [nodeEngine, setNodeEngine] = useState('auto');
  const [nodePackageManager, setNodePackageManager] = useState<NodePackageManager | null>(null);
  const effectiveNode = nodeEngine === 'auto' ? (globalEngines?.nodeEngine ?? '') : nodeEngine;
  const hasNode = nodeEngines.includes(effectiveNode);
  const { selectable: packageManagers } = useNodePackageManagers(hasNode, effectiveNode);
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const windowRef = useRef<HTMLDivElement>(null);
  const domainRef = useRef<HTMLInputElement>(null);
  const normalizedDomain = normalizeProjectDomain(domain);
  const hasDatabase = template.starter?.manifest.database.enabled ?? false;
  const dbName = databaseName ?? suggestedDatabaseName(normalizedDomain ?? '');
  const dbEngines = projectDatabaseEngines(template, options?.databaseEngines ?? []);
  const supportsSqlite = template.starter?.manifest.database.engines.includes('sqlite') ?? false;
  const statuses = options?.moduleStatuses;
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
      { value: 'none', label: t('projectDb.later') },
    ],
    [supportsSqlite, dbEngines, moduleLabel, t],
  );
  const changeDatabaseEngine = useCallback((engine: string) => {
    setDatabaseEngine(engine);
    setDatabaseUser(engine.startsWith('PostgreSQL-') ? 'postgres' : 'root');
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
    databaseEngine === 'none' ||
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
  const validPort =
    !template.node || (/^\d+$/.test(backendPort) && +backendPort >= 1 && +backendPort <= 65535);
  const hasInstaller = !!template.starter?.manifest.install;
  const modulesToStart = modulesNeedingStart(statuses, [
    httpEngine,
    phpEngine,
    ...(hasDatabase ? [databaseEngine] : []),
  ]);
  const startOnCreate = !template.inheritEngines && !hasInstaller && modulesToStart.length > 0;

  // Focus after mounting — otherwise the browser returns it to the previous element.
  const loaded = options !== null;
  useEffect(() => {
    if (loaded) domainRef.current?.focus();
  }, [loaded]);

  const refreshVersions = async () => {
    if (refreshing || busy) return;
    setRefreshing(true);
    try {
      const available = await getProjectModuleOptions();
      setOptions(available);
      if (template.starter?.manifest.install?.archive?.sha256ByPhpVersion) {
        const compatible = compatibleStarterPhpEngines(template, available.phpEngines);
        setPhpEngine((current) =>
          compatible.includes(current)
            ? current
            : preferredTemplateEngine(
                preferRunningModules(compatible, available.moduleStatuses),
                globalEngines?.phpEngine,
              ),
        );
      }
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

  useDismiss(windowRef, onClose, !busy);
  const selectTemplate = (id: ProjectTemplateId) => {
    setTemplateId(id);
    setCreateError('');
    const next = templates.find((item) => item.id === id) ?? projectTemplate(id);
    const engines = preferRunningModules(
      projectDatabaseEngines(next, options?.databaseEngines ?? []),
      statuses,
    );
    const defaultEngine = next.starter?.manifest.database.defaultEngine;
    const engine =
      defaultEngine === 'sqlite' || defaultEngine === 'none'
        ? defaultEngine
        : preferredDatabaseEngine(next, engines) || preferredTemplateEngine(engines, '') || 'none';
    setDatabaseEngine(engine);
    setDatabaseUser(engine.startsWith('PostgreSQL-') ? 'postgres' : 'root');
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

  const create = async () => {
    if (busy || refreshing || missingModule || !validPort || !databaseValid) return;
    if (!normalizedDomain) {
      notify(t('err.invalidDomain'));
      return;
    }

    setBusy(true);
    setCreateError('');

    try {
      const created = await createProject({
        language: lang,
        domain: normalizedDomain,
        httpEngine: httpEngine === 'auto' ? undefined : httpEngine,
        phpEngine: phpEngine === 'auto' ? undefined : phpEngine,
        ...(hasDatabase
          ? {
              database: {
                engine: databaseEngine,
                name: databaseEngine === 'none' ? '' : dbName,
                username: databaseEngine === 'sqlite' || databaseEngine === 'none' ? '' : databaseUser.trim(),
                password: databaseEngine === 'sqlite' || databaseEngine === 'none' ? '' : databasePassword,
              },
            }
          : {}),
        nodeEngine: nodeEngine === 'auto' ? undefined : nodeEngine,
        ...(hasNode && nodePackageManager && packageManagers.includes(nodePackageManager)
          ? { nodePackageManager }
          : {}),
        ...(!template.inheritEngines && !hasInstaller && statuses
          ? { approvedModuleStarts: modulesToStart }
          : {}),
        ...(template.id === DEFAULT_TEMPLATE_ID
          ? {}
          : { template: templateId, ...(template.node ? { backendPort: +backendPort } : {}) }),
      });

      onCreated(created);
      if (hasDatabase || nodeTools) onConfigure?.(created);
      const domain = displayProjectDomain(created.domain);
      // Starter packages carry their own created message; the generic fallback stays in the dictionary.
      const message =
        starterText(template.starter?.manifest.createdMessage, lang).replace('{domain}', domain) ||
        t(template.inheritEngines ? 'projects.toastCreated' : 'templates.created', { domain });
      notify(message, {
        label: t('projects.restartPanel'),
        run: onRestartPanel,
      });
      onClose();
    } catch (error) {
      const message = errorText(t, error, 'projects.toastCreateFailed');
      if (template.inheritEngines) notify(message);
      else {
        setCreateError(message);
        await getProjectModuleOptions()
          .then(setOptions)
          .catch(() => {});
      }
    } finally {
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
            disabled={busy}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </Button>
        </DialogHeader>
        <p className="modal-hint">
          <PathText text={t('projects.createHint')} />
        </p>
        {options ? (
          <DialogBody className="modal-body create-project-body">
            <fieldset className="create-project-fields" disabled={busy}>
              <Field className="module-select">
                <span>{t('projects.createDomain')}</span>
                <Input
                  ref={domainRef}
                  type="text"
                  value={domain}
                  aria-invalid={!!domain.trim() && !normalizedDomain}
                  onChange={(event) => setDomain(event.target.value)}
                  placeholder={t('projects.createDomainPlaceholder')}
                />
              </Field>
              {domain.trim() && !normalizedDomain && (
                <p className="modal-hint" role="alert">
                  {t('err.invalidDomain')}
                </p>
              )}
              {normalizedDomain && !normalizedDomain.includes('.') && (
                <div className="modal-hint">
                  <p>{t('projects.domainZoneHint')}</p>
                  <Button
                    variant="ghost"
                    type="button"
                    className="text-button"
                    onClick={() => setDomain(`${normalizedDomain}.test`)}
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
                  options={templates.map((template) => ({
                    value: template.id,
                    label: starterText(template.name, lang),
                  }))}
                  onChange={selectTemplate}
                />
              </div>
              <section className="project-template-preview" aria-label={t('templates.preview')}>
                <p>
                  <PathText text={starterText(template.description, lang)} />
                </p>
                {(template.projectRoot || template.webRoot || template.nextStep) && (
                  <>
                    <dl>
                      <div>
                        <dt>{t('workspace.projectRoot')}</dt>
                        <dd>{template.projectRoot}</dd>
                      </div>
                      <div>
                        <dt>{t('workspace.webRoot')}</dt>
                        <dd>{template.webRoot}</dd>
                      </div>
                    </dl>
                    <p className="template-next-step">{starterText(template.nextStep, lang)}</p>
                  </>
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
                      ...filePaths.map((file) => file.replace(/\{domain\}/g, normalizedDomain ?? '<domain>')),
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
                <ModuleSelect
                  label={t('workspace.phpEngine')}
                  value={phpEngine}
                  options={phpEngines}
                  optionLabel={moduleLabel}
                  autoLabel={defaultLabel(globalEngines?.phpEngine ?? '')}
                  includeAuto={template.inheritEngines}
                  globalHint={null}
                  noneLabel={template.inheritEngines || template.php ? undefined : t('templates.unused')}
                  onChange={setPhpEngine}
                />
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
                    noneLabel={template.inheritEngines || template.node ? undefined : t('templates.unused')}
                    onChange={setNodeEngine}
                  />
                )}
              </div>
              {hasNode && (
                <Field className="create-project-package-manager">
                  <span>{t('nodeManager.label')}</span>
                  <NodePackageManagerSelect
                    available={packageManagers}
                    value={
                      nodePackageManager && packageManagers.includes(nodePackageManager)
                        ? nodePackageManager
                        : null
                    }
                    onChange={setNodePackageManager}
                  />
                </Field>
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
                <section className="create-project-database" aria-label={t('projectDb.title')}>
                  <h4>{t('projectDb.title')}</h4>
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
                              starterText(template.starter?.manifest.database.sqliteHint, lang).replace(
                                '{name}',
                                dbName,
                              ) || t('projectDb.sqliteHint', { path: `database/${dbName}.sqlite` })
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
                      {starterText(template.starter?.manifest.database.missing, lang) ||
                        t('projectDb.missing')}
                    </p>
                  )}
                </section>
              )}
              {template.node && (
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
              {createError && <NoticeText role="alert">{createError}</NoticeText>}
            </fieldset>
          </DialogBody>
        ) : (
          <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
        )}
        <DialogFooter className="modal-foot">
          {onManageTemplates && (
            <Button
              variant="ghost"
              type="button"
              className="text-button"
              disabled={busy}
              onClick={onManageTemplates}
            >
              {t('starter.manage')}
            </Button>
          )}
          <span className="modal-path">
            {normalizedDomain ? `home/${normalizedDomain}/.osp/project.ini` : '\u00A0'}
          </span>
          <Actions className="row-actions">
            <Button type="button" className="secondary-button" disabled={busy} onClick={onClose}>
              {t('common.close')}
            </Button>
            <Button
              variant="primary"
              type="button"
              className="primary-button"
              disabled={
                !normalizedDomain ||
                busy ||
                refreshing ||
                !options ||
                missingModule ||
                !validPort ||
                !databaseValid
              }
              onClick={() => void create()}
            >
              {t(
                startOnCreate
                  ? busy
                    ? 'projectModules.starting'
                    : 'projectModules.startAndCreate'
                  : 'projects.create',
              )}
            </Button>
          </Actions>
        </DialogFooter>
      </DialogPanel>
    </DialogOverlay>
  );
}
