import {
  Archive,
  ChevronDown,
  ChevronRight,
  Download,
  Layers,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import { ModuleUpdateAction, ModuleUpdateToolbar, useModuleUpdates } from '../../moduleUpdates';
import {
  askConfirm,
  type ConsolePhp,
  clearConsolePhpConflict,
  getConsolePhp,
  type RemovedModule,
  setConsolePhp,
} from '../../ospanel';
import { ModuleConnectionAction } from '../dialogs/ModuleConnectionDialog';
import {
  type Notify,
  SERVICE_GROUPS,
  type Service,
  type ServiceGroupId,
  type ServiceGroupView,
  serviceGroupSummary,
  serviceMenuEntries,
  statusLabel,
  stopStartAction,
} from '../shared';
import { Actions, Badge, Button, Notice, OperationProgress, Panel, StatusBadge } from '../ui';
import { PageHeader } from '../widgets/PageHeader';
import { RowMenu } from '../widgets/RowMenu';
import { StatusDot } from '../widgets/StatusDot';

export const serviceRowId = (name: string) => `service-${name}`;

export function Services({
  services,
  searchFocus,
  removedModules = [],
  installablePhpModules = [],
  onRemoveModule,
  onRestoreModule,
  changingModule = false,
  onToggle,
  onAction,
  notify,
  onSync,
  onRestartAll,
  panelRestarting = false,
  pendingServices,
  onProfiles,
  onComponents,
  consolePhpEnabled = false,
  installationPath,
  onOpenMail,
  panelOnline = true,
}: {
  services: Service[];
  searchFocus?: { id: string };
  removedModules?: RemovedModule[];
  installablePhpModules?: string[];
  onRemoveModule?: (name: string) => Promise<boolean>;
  onRestoreModule?: (name: string, backupId: string) => Promise<boolean>;
  changingModule?: boolean;
  onToggle: (index: number) => void;
  onAction: (service: Service, action: 'start' | 'stop' | 'restart') => void;
  notify: Notify;
  onSync: () => Promise<boolean>;
  onRestartAll: () => Promise<void>;
  // The panel restart lives in App: the lock has to survive leaving this page, so a service
  // command cannot be sent to a panel that is still starting.
  panelRestarting?: boolean;
  pendingServices?: ReadonlySet<string>;
  onProfiles?: (service: Service) => void;
  onComponents?: (name: string) => void;
  consolePhpEnabled?: boolean;
  installationPath?: string;
  onOpenMail?: () => void;
  // When the panel is stopped, module start/stop is disabled.
  panelOnline?: boolean;
}) {
  const { t, lang } = useI18n();
  const updates = useModuleUpdates();
  const [filter, setFilter] = useState<'all' | ServiceGroupId>('all');
  const [syncing, setSyncing] = useState(false);
  const [restartingAll, setRestartingAll] = useState(false);
  const [collapsed, setCollapsed] = useState<Partial<Record<ServiceGroupId, boolean>>>({});
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [consolePhp, setConsolePhpState] = useState<ConsolePhp>();
  const [consolePhpBusy, setConsolePhpBusy] = useState(false);
  const phpModules = services.filter(({ name }) => /^PHP-\d+\.\d+$/.test(name)).map(({ name }) => name);
  useEffect(() => {
    if (!consolePhpEnabled || consolePhpBusy) return;
    let current = true;
    const refresh = () => {
      void getConsolePhp(installationPath).then(
        (state) => {
          if (current) setConsolePhpState(state);
        },
        () => {},
      );
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      current = false;
      window.removeEventListener('focus', refresh);
    };
  }, [consolePhpEnabled, consolePhpBusy, installationPath]);

  const updateConsolePhp = async (change: () => Promise<ConsolePhp>) => {
    setConsolePhpBusy(true);
    try {
      const state = await change();
      setConsolePhpState(state);
      notify(t(state.conflict ? 'consolePhp.conflictTitle' : 'consolePhp.reopen'));
    } catch (error) {
      notify(errorText(t, error, 'err.consolePhpPath'));
    } finally {
      setConsolePhpBusy(false);
    }
  };

  const resolveConsolePhpConflict = async (revision: string) => {
    if (await askConfirm(t('consolePhp.clearConflictConfirm'), t('consolePhp.conflictTitle'))) {
      await updateConsolePhp(() => clearConsolePhpConflict(revision));
    }
  };

  const consolePhpConflict = consolePhp?.conflict;
  const conflictRevision = consolePhpConflict?.revision;
  const staleConsolePhp =
    consolePhp?.configured && (!consolePhp.selected || !phpModules.includes(consolePhp.selected));
  // A service is busy either because its own command is running or because the panel restarts.
  const isBusy = (name: string) =>
    panelRestarting || Boolean(updates.active[name]) || Boolean(pendingServices?.has(name));
  // With the panel stopped, module start/stop is unavailable.
  const controlsDisabled = !panelOnline;
  const removalBlocked = changingModule || panelRestarting || updates.busy || Boolean(pendingServices?.size);
  const archivedModules = removedModules.filter(({ name }) => !installablePhpModules.includes(name));
  const restore = async (name: string, backupId: string) => {
    if (await onRestoreModule?.(name, backupId)) updates.forgetModule(name);
  };
  // Indices are positions in the overall services array: onToggle/onAction work with them.
  const items = services.map((service, index) => ({ service, index }));
  // Groups with at least one service: the declared sections plus the leftovers in "other".
  // The "other" group is a named constant so its id keeps the ServiceGroupId type.
  const otherGroup: ServiceGroupView = {
    id: 'other',
    label: t('services.group.other'),
    items: items.filter(({ service }) => !SERVICE_GROUPS.some((group) => group.kinds.includes(service.kind))),
  };
  const visibleGroups: ServiceGroupView[] = [
    ...SERVICE_GROUPS.map((group) => ({
      id: group.id,
      label: t(`services.group.${group.id}`),
      items: items.filter(({ service }) => group.kinds.includes(service.kind)),
    })),
    otherGroup,
  ].filter((group) => group.items.length > 0);
  const searchGroup = searchFocus
    ? visibleGroups.find(({ items }) =>
        items.some(({ service }) => serviceRowId(service.name) === searchFocus.id),
      )?.id
    : undefined;
  useLayoutEffect(() => {
    if (!searchFocus || !searchGroup || document.getElementById(searchFocus.id)) return;

    setFilter((current) => (current === searchGroup ? current : 'all'));
    setCollapsed((current) => ({ ...current, [searchGroup]: false }));
    const frame = requestAnimationFrame(() => {
      const row = document.getElementById(searchFocus.id);
      row?.focus({ preventScroll: true });
      row?.scrollIntoView?.({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [searchFocus, searchGroup]);
  const selectFilter = (id: 'all' | ServiceGroupId) => {
    setFilter(id);

    if (id !== 'all') setCollapsed((current) => ({ ...current, [id]: false }));
  };

  return (
    <>
      <PageHeader
        eyebrow={t('nav.workspace')}
        heading={t('nav.services')}
        description={t('services.subtitle')}
        action={
          <Button
            variant="primary"
            type="button"
            className="primary-button"
            disabled={restartingAll || changingModule || panelRestarting || updates.busy || controlsDisabled}
            onClick={() => {
              setRestartingAll(true);
              void onRestartAll().finally(() => setRestartingAll(false));
            }}
          >
            <RefreshCw size={16} className={panelRestarting ? 'spin' : undefined} />
            {panelRestarting ? t('services.restartingPanel') : t('services.restartAll')}
          </Button>
        }
      />
      <ModuleUpdateToolbar />
      <Notice className="notice">
        <ShieldCheck size={18} />
        <div>
          <b>{t('services.synced')}</b>
          <span>{t('services.syncedNote')}</span>
        </div>
        <Button
          type="button"
          className="secondary-button"
          disabled={syncing}
          aria-busy={syncing}
          onClick={() => {
            setSyncing(true);
            void onSync()
              .then((success) => {
                if (success) notify(t('services.toastChecked'));
              })
              .finally(() => setSyncing(false));
          }}
        >
          <RefreshCw size={14} className={syncing ? 'spin' : undefined} aria-hidden="true" />
          {t('common.checkAgain')}
        </Button>
      </Notice>
      {consolePhpEnabled && (consolePhpConflict || staleConsolePhp) && (
        <Notice className="notice service-console-php-notice" role="status">
          <Terminal size={18} />
          <div>
            <b>{t(consolePhpConflict ? 'consolePhp.conflictTitle' : 'consolePhp.title')}</b>
            <span>
              {consolePhpConflict
                ? t(conflictRevision ? 'consolePhp.osPanelConflict' : 'consolePhp.externalConflict', {
                    path: consolePhpConflict.path,
                  })
                : t('consolePhp.unavailable')}
            </span>
          </div>
          {conflictRevision && !staleConsolePhp ? (
            <Button
              variant="ghost"
              className="text-button"
              type="button"
              disabled={consolePhpBusy || changingModule || updates.busy}
              onClick={() => void resolveConsolePhpConflict(conflictRevision)}
            >
              {t('consolePhp.clearConflict')}
            </Button>
          ) : (
            staleConsolePhp && (
              <Button
                variant="ghost"
                className="text-button"
                type="button"
                disabled={consolePhpBusy || changingModule || updates.busy}
                onClick={() => void updateConsolePhp(() => setConsolePhp(null))}
              >
                {t('consolePhp.clear')}
              </Button>
            )
          )}
        </Notice>
      )}
      {archivedModules.length > 0 && onRestoreModule && (
        <section className="service-group">
          <Button
            variant="ghost"
            type="button"
            className="service-group-head"
            aria-expanded={archiveExpanded}
            onClick={() => setArchiveExpanded((expanded) => !expanded)}
          >
            {archiveExpanded ? (
              <ChevronDown size={13} aria-hidden="true" />
            ) : (
              <ChevronRight size={13} aria-hidden="true" />
            )}
            <span className="service-group-name">{t('services.removedTitle')}</span>{' '}
            <span className="service-group-count">{archivedModules.length}</span>
          </Button>
          {archiveExpanded && (
            <div className="service-list">
              {archivedModules.map(({ name, backupId }) => (
                <Panel className="service-row service-archive-row" key={name} aria-busy={isBusy(name)}>
                  <div className="service-row-icon">
                    <Archive size={17} />
                  </div>
                  <div className="service-archive-details">
                    <h3>{name}</h3>
                    <span>{t('services.backupAvailable')}</span>
                  </div>
                  <Button
                    variant="primary"
                    type="button"
                    className="primary-button"
                    disabled={removalBlocked}
                    onClick={() => void restore(name, backupId)}
                  >
                    <RotateCcw size={14} className={pendingServices?.has(name) ? 'spin' : undefined} />
                    {t('settings.backupsRestore')}
                  </Button>
                </Panel>
              ))}
            </div>
          )}
        </section>
      )}
      {visibleGroups.length > 0 && (
        <div className="service-filter">
          <Button
            selected={Boolean(filter === 'all')}
            variant="ghost"
            type="button"
            className={`filter-chip ${filter === 'all' ? 'active' : ''}`}
            onClick={() => selectFilter('all')}
          >
            {t('common.all')}
            <span className="filter-chip-count">{services.length}</span>
          </Button>
          {visibleGroups.map((group) => (
            <Button
              selected={Boolean(filter === group.id)}
              variant="ghost"
              type="button"
              key={group.id}
              className={`filter-chip ${filter === group.id ? 'active' : ''}`}
              onClick={() => selectFilter(group.id)}
            >
              {group.label}
              <span className="filter-chip-count">{group.items.length}</span>
            </Button>
          ))}
        </div>
      )}
      {(filter === 'all' || filter === 'runtime') && installablePhpModules.length > 0 && (
        <section className="service-group" aria-labelledby="php-install-heading">
          <h2 className="service-archive-heading" id="php-install-heading">
            {t('services.phpInstallTitle')}
          </h2>
          <div className="service-list">
            {installablePhpModules.map((name) => {
              const progress = updates.active[name];
              const result = updates.results[name];
              const backup = removedModules.find((module) => module.name === name);
              return (
                <Panel className="service-row" key={name} aria-busy={isBusy(name)}>
                  <div className="service-archive-row">
                    <div className="service-row-icon">
                      <Download size={17} />
                    </div>
                    <div className="service-archive-details">
                      <h3>{name}</h3>
                      <span>{t(backup ? 'services.backupAvailable' : 'services.phpInstallBuild')}</span>
                    </div>
                    <Actions>
                      {backup && onRestoreModule && (
                        <Button
                          type="button"
                          className="secondary-button"
                          disabled={removalBlocked}
                          onClick={() => void restore(name, backup.backupId)}
                        >
                          <RotateCcw size={14} className={pendingServices?.has(name) ? 'spin' : undefined} />
                          {t('settings.backupsRestore')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="primary"
                        className="primary-button"
                        disabled={removalBlocked || updates.checking}
                        onClick={() => void updates.installMissing(name)}
                      >
                        {t('addons.action.install')}
                      </Button>
                    </Actions>
                  </div>
                  {(progress || result) && (
                    <div className="module-update-action">
                      {progress ? (
                        <OperationProgress
                          label={t(
                            progress.phase === 'install'
                              ? 'services.phpInstalling'
                              : `updates.phase.${progress.phase}`,
                          )}
                          {...progress}
                        />
                      ) : (
                        <span role="status">{result}</span>
                      )}
                    </div>
                  )}
                </Panel>
              );
            })}
          </div>
        </section>
      )}
      {visibleGroups
        .filter((group) => filter === 'all' || filter === group.id)
        .map((group) => {
          const isCollapsed = Boolean(collapsed[group.id]);
          const summary = serviceGroupSummary(group.items, t);
          return (
            <section className="service-group" key={group.id}>
              <Button
                variant="ghost"
                type="button"
                className="service-group-head"
                aria-expanded={!isCollapsed}
                onClick={() => setCollapsed((current) => ({ ...current, [group.id]: !isCollapsed }))}
              >
                {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <span className="service-group-name">{group.label}</span>
                <span className="service-group-count">{group.items.length}</span>
                <span className={`service-group-summary ${summary.tone}`}>{summary.text}</span>
              </Button>
              {!isCollapsed && (
                <div className="service-list">
                  {group.items.map(({ service, index }) => {
                    const toggle = stopStartAction(service, t);
                    const busy = isBusy(service.name);
                    // ModuleUpdateAction already shows the current update phase beneath the row.
                    const commandProgress =
                      busy && !updates.active[service.name]
                        ? t(panelRestarting ? 'services.restartingPanel' : 'services.pendingAction')
                        : undefined;
                    const toggleDisabled =
                      toggle.disabled || busy || changingModule || updates.busy || controlsDisabled;
                    const mustStop = panelOnline && service.status !== 'stopped';
                    const profileName = service.profile || t('common.unknown');
                    const profilesLabel = t('profiles.open', { name: service.name, profile: profileName });
                    const phpModule = phpModules.includes(service.name);
                    const selectedPhp = consolePhp?.selected === service.name;
                    const entries = serviceMenuEntries(
                      service,
                      onAction,
                      { t, lang },
                      notify,
                      busy || changingModule || updates.busy,
                      controlsDisabled,
                      {
                        settings:
                          onComponents && phpModule
                            ? {
                                label: t('phpComponents.menu'),
                                icon: Puzzle,
                                disabled: busy || changingModule || updates.busy,
                                onSelect: () => onComponents(service.name),
                              }
                            : undefined,
                        consoleDefault:
                          consolePhpEnabled && phpModule
                            ? {
                                label: t(selectedPhp ? 'consolePhp.clear' : 'consolePhp.select'),
                                icon: Terminal,
                                disabled: consolePhpBusy || busy || changingModule || updates.busy,
                                onSelect: () =>
                                  void updateConsolePhp(() =>
                                    setConsolePhp(selectedPhp ? null : service.name),
                                  ),
                              }
                            : undefined,
                      },
                    );
                    if (onRemoveModule) {
                      entries.push({
                        label: t('common.delete'),
                        title: mustStop ? t('err.moduleRemoveRunning', { name: service.name }) : undefined,
                        icon: Trash2,
                        separatorBefore: true,
                        danger: true,
                        disabled: removalBlocked || mustStop,
                        onSelect: () =>
                          void onRemoveModule(service.name).then((changed) => {
                            if (changed) updates.forgetModule(service.name);
                          }),
                      });
                    }

                    return (
                      <Panel
                        className={`service-row ${busy ? 'busy' : ''}`}
                        id={serviceRowId(service.name)}
                        tabIndex={-1}
                        aria-busy={busy}
                        key={service.name}
                      >
                        <div className="service-row-main">
                          <div className="service-row-icon">
                            <service.icon size={19} />
                          </div>
                          <div className="service-row-name">
                            <h3>
                              {onOpenMail && /^(mailpit|smtp4dev)$/i.test(service.name) ? (
                                <Button
                                  type="button"
                                  variant="link"
                                  className="service-mail-link"
                                  onClick={onOpenMail}
                                  title={t('nav.mail')}
                                >
                                  {service.name}
                                </Button>
                              ) : (
                                service.name
                              )}
                            </h3>
                            <span>{t(service.detail)}</span>
                          </div>
                          <div className="service-meta">
                            <b>{updates.versions[service.name] ?? service.version}</b>
                            <span>{service.port}</span>
                          </div>
                          <div className="service-state-group">
                            <StatusBadge
                              tone={
                                service.status === 'running'
                                  ? 'success'
                                  : service.status === 'warning'
                                    ? 'warning'
                                    : 'default'
                              }
                              className="service-state"
                            >
                              <StatusDot status={service.status} />
                              <span>{statusLabel(service.status, t)}</span>
                            </StatusBadge>
                            {commandProgress && (
                              <Badge className="service-busy-badge">{commandProgress}</Badge>
                            )}
                            {consolePhpEnabled && consolePhp?.active === service.name && (
                              <Badge className="service-console-php-badge">{t('consolePhp.title')}</Badge>
                            )}
                          </div>
                          <Actions className="row-actions">
                            {service.connection && (
                              <ModuleConnectionAction name={service.name} endpoint={service.connection} />
                            )}
                            {onProfiles && (
                              <Button
                                type="button"
                                className="secondary-button profiles-trigger"
                                disabled={busy || changingModule || updates.busy}
                                onClick={() => onProfiles(service)}
                                aria-label={profilesLabel}
                                title={profilesLabel}
                              >
                                <Layers size={14} />
                                <span className="profiles-trigger-name">{profileName}</span>
                                <ChevronDown size={12} />
                              </Button>
                            )}
                            <Actions className="service-command-actions">
                              <Button
                                type="button"
                                className="secondary-button"
                                disabled={toggleDisabled}
                                title={commandProgress}
                                onClick={() => {
                                  if (!toggleDisabled) onToggle(index);
                                }}
                              >
                                <toggle.icon size={14} className={commandProgress ? 'spin' : undefined} />
                                {(!panelRestarting && commandProgress) || toggle.label}
                              </Button>
                              <RowMenu entries={entries} />
                            </Actions>
                          </Actions>
                        </div>
                        <ModuleUpdateAction
                          name={service.name}
                          disabled={
                            changingModule || panelRestarting || Boolean(pendingServices?.has(service.name))
                          }
                        />
                      </Panel>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      {visibleGroups.length === 0 && <div className="service-list" />}
    </>
  );
}
