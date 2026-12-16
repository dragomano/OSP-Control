import { Box, Copy, Database, ListTree, RefreshCw, Trash2, TriangleAlert, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { errorText, localeTag, useI18n } from '../../i18n';
import { useModuleUpdates } from '../../moduleUpdates';
import {
  askConfirm,
  type BackupEntry,
  type BackupKind,
  createBackup,
  createDbBackup,
  createMenuBackup,
  createProjectBackup,
  deleteBackup,
  listBackups,
  type OsPanelProject,
  openBackupsFolder,
  restoreBackup,
  restoreDbBackup,
  restoreMenuBackup,
  restoreModule,
  restoreProjectBackup,
} from '../../ospanel';
import { displayProjectDomain } from '../../projectDomain';
import { useWindowIdleBlock } from '../../windowIdle';
import { localizedSizeFormatter, type Notify, type Service } from '../shared';
import { Actions, Aura, Button, EmptyState, Field, FormRow, Panel, PathText, Select } from '../ui';
import { BackupExclusions } from '../widgets/BackupExclusions';
import { PageHeader } from '../widgets/PageHeader';
import '../widgets/formControls.css';

// "All" sentinel for the backup subject selects: '*' can never collide with a module or domain name.
const ALL_TARGETS = '*';
const usesProfileBackup = (name: string) => name === 'PocketBase' || /^MongoDB-\d+\.\d+$/.test(name);
export type BackupFilter = BackupKind | 'all';
const FILTER_KEYS = {
  all: 'settings.backupsAll',
  config: 'nav.configs',
  db: 'services.group.database',
  project: 'nav.projects',
  menu: 'settings.backupsKindMenu',
  module: 'nav.services',
} satisfies Record<BackupFilter, string>;

// Per-kind wording and action of a restore.
type RestorePlan = {
  confirmKey: string;
  confirmVars: Record<string, string>;
  doneKey: string;
  restore: () => Promise<void>;
};

// A dedicated "Backups" page (moved out of the settings — it lives in the sidebar
// under the "Settings" button).
export function Backups({
  notify,
  services,
  projects,
  filter,
  onFilterChange,
  menuDirty = false,
  blocked = false,
  onMenuRestored,
  onBackupRestored,
  onModuleBackupsChanged,
  onDbBackupFinished,
  onMenuRestoreBusyChange,
  onRestart,
}: {
  notify: Notify;
  services: Service[];
  projects: OsPanelProject[];
  filter: BackupFilter;
  onFilterChange: (filter: BackupFilter) => void;
  menuDirty?: boolean;
  blocked?: boolean;
  onMenuRestored?: () => void;
  onBackupRestored?: () => void;
  onModuleBackupsChanged?: () => Promise<unknown>;
  onDbBackupFinished?: () => Promise<unknown>;
  onMenuRestoreBusyChange?: (busy: boolean) => void;
  onRestart?: () => void;
}) {
  const { t, plural, lang } = useI18n();
  const formatBackupSize = localizedSizeFormatter(lang, t);
  const moduleUpdates = useModuleUpdates();
  const createLabel = (section: string) => `${t('settings.backupsCreate')} — ${t(section)}`;
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [loadError, setLoadError] = useState(false);
  const [restoreWarning, setRestoreWarning] = useState<Error | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  useWindowIdleBlock(busy);
  const restoringRef = useRef(false);
  const disabled = busy || (blocked && import.meta.env.VITE_UI_WORKSHOP !== '1');
  const visibleBackups = backups.filter((item) => filter === 'all' || item.kind === filter);
  const dbModules = useMemo(
    () =>
      services
        .filter(
          ({ kind, name, status }) =>
            kind === 'database' &&
            (usesProfileBackup(name)
              ? status === 'running' || status === 'stopped'
              : status === 'running' && /^(MySQL|MariaDB|Postgre)/.test(name)),
        )
        .map(({ name }) => name),
    [services],
  );
  const projectDomains = useMemo(() => projects.map((project) => project.domain), [projects]);
  const [dbModule, setDbModule] = useState('');
  const [projectDomain, setProjectDomain] = useState('');
  const dbChoices = dbModules.length > 0 ? [ALL_TARGETS, ...dbModules] : [];
  const projectChoices = projectDomains.length > 0 ? [ALL_TARGETS, ...projectDomains] : [];
  const selectedDbModule = dbChoices.includes(dbModule) ? dbModule : (dbChoices[0] ?? '');
  const selectedProjectDomain = projectChoices.includes(projectDomain)
    ? projectDomain
    : (projectChoices[0] ?? '');
  const refreshBackups = useCallback(async () => {
    try {
      setBackups(await listBackups());
      setLoadError(false);
      return true;
    } catch {
      setLoadError(true);
      return false;
    }
  }, []);

  useEffect(() => {
    void refreshBackups();
  }, [refreshBackups]);

  useEffect(() => {
    if (restoreWarning) historyRef.current?.scrollIntoView?.({ block: 'start' });
  }, [restoreWarning]);

  const createNewBackup = async () => {
    setBusy(true);
    try {
      const entry = await createBackup();
      notify(plural('configs.toastBackupDone', entry.files));
      await refreshBackups();
    } catch (error) {
      notify(errorText(t, error, 'configs.toastBackupFailed'));
    } finally {
      setBusy(false);
    }
  };
  const createNewMenuBackup = async () => {
    setBusy(true);
    try {
      await createMenuBackup();
      notify(t('settings.backupsMenuCreated'));
      await refreshBackups();
    } catch (error) {
      notify(errorText(t, error, 'configs.toastBackupFailed'));
    } finally {
      setBusy(false);
    }
  };
  // Bulk creation over the chosen targets: the loop, the notifications and the busy handling
  // are shared by database and project backups.
  const createBackupsFor = async (
    targets: string[],
    runOne: (target: string) => Promise<unknown>,
    keys: { one: string; many: string },
    subjectVar: 'module' | 'domain',
    after?: () => Promise<unknown>,
  ) => {
    if (targets.length === 0) return;

    setBusy(true);

    let created = 0;
    let failure: unknown = null;

    try {
      for (const target of targets) {
        await runOne(target);
        created += 1;
      }
      notify(
        targets.length > 1
          ? plural(keys.many, created)
          : t(keys.one, {
              [subjectVar]: subjectVar === 'domain' ? displayProjectDomain(targets[0]) : targets[0],
            }),
      );
    } catch (error) {
      failure = error;
    } finally {
      await refreshBackups();
      await after?.().catch(() => {});
      setBusy(false);
    }

    if (failure !== null) notify(errorText(t, failure, 'configs.toastBackupFailed'));
  };
  const createNewDbBackup = () => {
    const targets = selectedDbModule === ALL_TARGETS ? dbModules : [selectedDbModule];
    return createBackupsFor(
      targets,
      createDbBackup,
      { one: 'settings.backupsDbCreated', many: 'settings.backupsDbCreatedCount' },
      'module',
      targets.some(usesProfileBackup) ? onDbBackupFinished : undefined,
    );
  };
  const createNewProjectBackup = () =>
    createBackupsFor(
      selectedProjectDomain === ALL_TARGETS ? projectDomains : [selectedProjectDomain],
      createProjectBackup,
      { one: 'settings.backupsProjectCreated', many: 'settings.backupsProjectCreatedCount' },
      'domain',
    );
  // Backup kind label for the list row, including the subject when applicable.
  const backupKindLabel = (item: BackupEntry) => {
    if (item.kind === 'module') return t('settings.backupsKindModule', { name: item.subject ?? '' });
    return item.kind === 'db'
      ? t(item.profile ? 'settings.backupsKindDbProfile' : 'settings.backupsKindDb', {
          module: item.subject ?? '',
          profile: item.profile ?? '',
        })
      : item.kind === 'project'
        ? t('settings.backupsKindProject', { domain: displayProjectDomain(item.subject ?? '') })
        : item.kind === 'menu'
          ? t('settings.backupsKindMenu')
          : t('nav.configs');
  };
  // The timestamp shown in the list and in the restore/delete confirmations.
  const formatWhen = (item: BackupEntry) => new Date(item.createdAt * 1000).toLocaleString(localeTag(lang));
  const restoreFromBackup = async (item: BackupEntry) => {
    if (disabled || item.damaged || restoringRef.current) return;
    const date = formatWhen(item);
    const subject = item.subject ?? '';
    const plans: Record<BackupKind, RestorePlan> = {
      db: {
        confirmKey: usesProfileBackup(subject)
          ? 'settings.backupsConfirmDbProfile'
          : 'settings.backupsConfirmDb',
        confirmVars: {
          date,
          module: item.profile ? `${subject} / ${item.profile}` : subject,
        },
        doneKey: 'settings.backupsDoneDb',
        restore: () => restoreDbBackup(item.id),
      },
      project: {
        confirmKey: 'settings.backupsConfirmProject',
        confirmVars: { date, domain: displayProjectDomain(subject) },
        doneKey: 'settings.backupsDoneProject',
        restore: () => restoreProjectBackup(item.id),
      },
      config: {
        confirmKey: 'settings.backupsConfirm',
        confirmVars: { date },
        doneKey: 'settings.backupsDone',
        restore: () => restoreBackup(item.id),
      },
      menu: {
        confirmKey: 'settings.backupsConfirmMenu',
        confirmVars: { date },
        doneKey: 'settings.backupsDoneMenu',
        restore: () => restoreMenuBackup(item.id),
      },
      module: {
        confirmKey: 'settings.backupsConfirmModule',
        confirmVars: { name: subject, date },
        doneKey: 'services.restored',
        restore: () => restoreModule(item.id),
      },
    };
    const plan = plans[item.kind];

    restoringRef.current = true;
    setBusy(true);
    if (item.kind === 'menu') onMenuRestoreBusyChange?.(true);
    try {
      // The discard warning is folded into the restore question so a dirty menu editor
      // never raises two native dialogs in a row.
      const dirtyMenuRestore = item.kind === 'menu' && menuDirty;
      const confirmed = await askConfirm(
        t(dirtyMenuRestore ? 'settings.backupsConfirmMenuDirty' : plan.confirmKey, plan.confirmVars),
        t('common.confirmTitle'),
      );
      if (!confirmed) return;
      await plan.restore();
      if (item.kind === 'db' && restoreWarning?.message !== 'err.backupRestoreRollback') {
        setRestoreWarning(null);
      }
      if (item.kind === 'menu') {
        onMenuRestored?.();
        notify(
          t(plan.doneKey),
          onRestart ? { label: t('projects.restartPanel'), run: onRestart } : undefined,
        );
      } else if (item.kind === 'module') {
        moduleUpdates.forgetModule(subject);
        await onModuleBackupsChanged?.();
        notify(t(plan.doneKey, { name: subject }));
      } else {
        notify(t(plan.doneKey));
      }
      onBackupRestored?.();
      await refreshBackups();
    } catch (error) {
      const interrupted =
        error instanceof Error &&
        (error.message === 'err.backupRestoreRollback' ||
          (item.kind === 'db' &&
            (error.message === 'err.postgresImportPartial' ||
              error.message === 'err.postgresImportInterrupted')));
      // Keep a partial restore visible even when routine notifications are disabled.
      if (interrupted && historyRef.current) setRestoreWarning(error);
      else notify(errorText(t, error, 'settings.backupsFailed'));
      const damaged =
        error instanceof Error &&
        (error.message === 'err.backupDamaged' || error.message === 'err.dbProfileArchive');
      if (
        item.kind === 'config' ||
        item.kind === 'project' ||
        item.kind === 'menu' ||
        interrupted ||
        damaged
      ) {
        await refreshBackups();
      }
    } finally {
      restoringRef.current = false;
      setBusy(false);
      if (item.kind === 'menu') onMenuRestoreBusyChange?.(false);
    }
  };
  const deleteFromBackup = async (item: BackupEntry) => {
    const date = formatWhen(item);

    const confirmed = await askConfirm(
      t('settings.backupsDeleteConfirm', { date }),
      t('common.confirmTitle'),
    ).catch(() => false);
    if (!confirmed) return;

    setBusy(true);
    try {
      await deleteBackup(item.id);
      if (item.kind === 'module') await onModuleBackupsChanged?.();
      notify(t('settings.backupsDeleteDone'));
      await refreshBackups();
    } catch (error) {
      notify(errorText(t, error, 'settings.backupsDeleteFailed'));
    } finally {
      setBusy(false);
    }
  };
  // Bulk delete over the listed copies: the filter above narrows the set, so the
  // button never removes rows the user cannot see. Each id goes through the same
  // per-kind command as a single delete (menu copies included).
  const deleteAllFromBackups = async () => {
    const targets = visibleBackups;
    if (disabled || targets.length === 0) return;

    const confirmed = await askConfirm(
      t('settings.backupsDeleteAllConfirm', { count: targets.length }),
      t('common.confirmTitle'),
    ).catch(() => false);
    if (!confirmed) return;

    setBusy(true);
    let deleted = 0;
    let failure: unknown = null;
    try {
      for (const item of targets) {
        await deleteBackup(item.id);
        deleted += 1;
      }
    } catch (error) {
      failure = error;
    } finally {
      if (targets.slice(0, deleted).some((item) => item.kind === 'module')) await onModuleBackupsChanged?.();
      await refreshBackups();
      setBusy(false);
    }
    if (deleted > 0) notify(t('settings.backupsDeleteAllDone', { count: deleted }));
    if (failure !== null) notify(errorText(t, failure, 'settings.backupsDeleteFailed'));
  };
  // All dumps live in the same backups/ folder — open it; the command validates the path itself.
  const openBackupFolder = async () => {
    try {
      if (import.meta.env.VITE_UI_WORKSHOP === '1') {
        notify(t('settings.backupsFolderPreview'));
        return;
      }
      await openBackupsFolder();
    } catch (error) {
      notify(errorText(t, error, 'settings.backupsOpenFolderFailed'));
    }
  };

  return (
    <>
      <PageHeader eyebrow={t('nav.system')} heading={t('nav.backups')} description={t('backups.subtitle')} />
      <Panel className="settings-card backup-create-card">
        <FormRow className="setting-block">
          <div>
            <h3>{t('settings.backupsTitle')}</h3>
            <p>
              <PathText text={t('settings.backupsText')} />
            </p>
          </div>
          <Button
            variant="primary"
            type="button"
            className="primary-button"
            disabled={disabled}
            onClick={() => void createNewBackup()}
            aria-label={createLabel('settings.backupsTitle')}
            title={createLabel('settings.backupsTitle')}
          >
            <Copy size={15} />
            {t('settings.backupsCreate')}
          </Button>
        </FormRow>
        <FormRow className="setting-block">
          <div>
            <h3>{t('settings.backupsMenuTitle')}</h3>
            <p>
              <PathText text={t('settings.backupsMenuText')} />
            </p>
          </div>
          <Button
            variant="primary"
            type="button"
            className="primary-button"
            disabled={disabled}
            onClick={() => void createNewMenuBackup()}
            aria-label={createLabel('settings.backupsMenuTitle')}
            title={createLabel('settings.backupsMenuTitle')}
          >
            <ListTree size={15} />
            {t('settings.backupsCreate')}
          </Button>
        </FormRow>
        <FormRow className="setting-block">
          <div>
            <h3>{t('settings.backupsDbTitle')}</h3>
            <p>{t('settings.backupsDbText')}</p>
          </div>
          <div className="backup-actions">
            {dbModules.length > 0 ? (
              <Field className="backup-select">
                <Select
                  aria-label={t('settings.backupsDbTitle')}
                  value={selectedDbModule}
                  onChange={(event) => setDbModule(event.target.value)}
                >
                  <option value={ALL_TARGETS}>{t('settings.backupsAll')}</option>
                  {dbModules.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <span className="select-hint">{t('settings.backupsDbNone')}</span>
            )}
            <Button
              variant="primary"
              type="button"
              className="primary-button"
              disabled={disabled || !selectedDbModule}
              onClick={() => void createNewDbBackup()}
              aria-label={createLabel('settings.backupsDbTitle')}
              title={createLabel('settings.backupsDbTitle')}
            >
              <Database size={15} />
              {t('settings.backupsCreate')}
            </Button>
          </div>
        </FormRow>
        <FormRow className="setting-block">
          <div>
            <h3>{t('settings.backupsProjectTitle')}</h3>
            <p>
              <PathText text={t('settings.backupsProjectText')} />
            </p>
          </div>
          <div className="backup-actions">
            {projectDomains.length > 0 ? (
              <Field className="backup-select">
                <Select
                  aria-label={t('settings.backupsProjectTitle')}
                  value={selectedProjectDomain}
                  onChange={(event) => setProjectDomain(event.target.value)}
                >
                  <option value={ALL_TARGETS}>{t('settings.backupsAll')}</option>
                  {projectDomains.map((domain) => (
                    <option key={domain} value={domain}>
                      {displayProjectDomain(domain)}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : (
              <span className="select-hint">{t('settings.backupsProjectNone')}</span>
            )}
            <Button
              variant="primary"
              type="button"
              className="primary-button"
              disabled={disabled || !selectedProjectDomain}
              onClick={() => void createNewProjectBackup()}
              aria-label={createLabel('settings.backupsProjectTitle')}
              title={createLabel('settings.backupsProjectTitle')}
            >
              <Box size={15} />
              {t('settings.backupsCreate')}
            </Button>
          </div>
        </FormRow>
      </Panel>
      <BackupExclusions />
      <Panel className="settings-card backup-history-card">
        <div className="backup-filter" ref={historyRef}>
          <span>{t('backups.filter')}</span>
          <Field className="backup-select">
            <Select
              id="backups.filter"
              aria-label={t('backups.filter')}
              value={filter}
              onChange={(event) => onFilterChange(event.target.value as BackupFilter)}
            >
              {Object.entries(FILTER_KEYS).map(([kind, key]) => (
                <option key={kind} value={kind}>
                  {t(key)}
                </option>
              ))}
            </Select>
          </Field>
          <Button
            type="button"
            className="secondary-button backup-delete-all"
            disabled={disabled || visibleBackups.length === 0}
            onClick={() => void deleteAllFromBackups()}
          >
            <Trash2 size={14} />
            {t('settings.backupsDeleteAll')}
          </Button>
        </div>
        {restoreWarning && (
          <div className="backup-load-error backup-restore-warning" role="alert">
            <TriangleAlert size={17} aria-hidden="true" />
            <PathText text={errorText(t, restoreWarning, 'settings.backupsFailed')} />
            <Button
              variant="ghost"
              square
              type="button"
              aria-label={t('common.close')}
              onClick={() => setRestoreWarning(null)}
            >
              <X size={15} />
            </Button>
          </div>
        )}
        {loadError && (
          <div className="backup-load-error" role="alert">
            <span>{t('settings.backupsLoadFailed')}</span>
            <Button
              variant="ghost"
              type="button"
              className="text-button"
              onClick={() => void refreshBackups()}
              disabled={disabled}
            >
              <RefreshCw size={14} />
              {t('settings.backupsRetry')}
            </Button>
          </div>
        )}
        {visibleBackups.length === 0 && !loadError && (
          <EmptyState className="empty-note">
            {t(filter === 'all' ? 'settings.backupsNone' : 'backups.filteredNone')}
          </EmptyState>
        )}
        {visibleBackups.length > 0 && (
          <div className="backup-list">
            {visibleBackups.map((item) => (
              <div className="backup-row" key={item.id}>
                <div className="backup-details">
                  <b>{formatWhen(item)}</b>
                  <span className="backup-kind">{backupKindLabel(item)}</span>
                  {item.damaged ? (
                    <span className="backup-damaged">{t('err.backupDamaged')}</span>
                  ) : (
                    <span>
                      {plural('settings.backupsFiles', item.files, {
                        size: formatBackupSize(item.sizeBytes),
                      })}
                    </span>
                  )}
                </div>
                <Actions className="row-actions">
                  <Button
                    type="button"
                    className="secondary-button accent-border-button backup-restore"
                    disabled={
                      disabled ||
                      item.damaged ||
                      (item.kind === 'module' &&
                        services.some(({ name }) => name.toLowerCase() === item.subject?.toLowerCase()))
                    }
                    onClick={() => void restoreFromBackup(item)}
                  >
                    {t('settings.backupsRestore')}
                  </Button>
                  <Button
                    type="button"
                    className="secondary-button backup-open-folder"
                    disabled={disabled}
                    onClick={() => void openBackupFolder()}
                  >
                    {t('common.openFolder')}
                  </Button>
                  <Aura variant="dual" tone="error">
                    <Button
                      type="button"
                      className="secondary-button backup-delete"
                      disabled={disabled}
                      onClick={() => void deleteFromBackup(item)}
                    >
                      {t('common.delete')}
                    </Button>
                  </Aura>
                </Actions>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </>
  );
}
