import {
  CircleArrowUp,
  Download,
  FolderOpen,
  Package,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Settings2,
  Star,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import { nodePackageManagerNames } from '../../nodePackageManagers';
import {
  type AddonsState,
  askConfirm,
  changeNodeVersion,
  getAddons,
  getNodeReleases,
  type NodeRelease,
  type NodeVersionAction,
  openAddonFolder,
} from '../../ospanel';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../../projectWorkspace';
import { useWindowIdleBlock } from '../../windowIdle';
import { documentationEntry, type Notify } from '../shared';
import { Actions, Badge, Button, EmptyState, Input, Notice, Panel, Tab, Tabs } from '../ui';
import { toggleNodePackageManager, useNodePackageManagers } from '../widgets/NodePackageManagerSelect';
import { PageHeader } from '../widgets/PageHeader';
import './addons.css';

const views = ['addons', 'node'] as const;
export type AddonsView = (typeof views)[number];
const actionIcons = {
  install: Download,
  update: CircleArrowUp,
  primary: Star,
  remove: Trash2,
};
const compareVersions = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });
const isNvm = (name: string) => name.toUpperCase() === 'NVM';

function versionRows(installed: string[], catalog: NodeRelease[]) {
  const grouped = new Map<number, string[]>();
  for (const version of installed) {
    const branch = Number(version.split('.')[0]);
    grouped.set(branch, [...(grouped.get(branch) ?? []), version]);
  }
  const releases = new Map(catalog.map((release) => [release.branch, release]));
  const branches = new Set([
    ...catalog.filter((release) => release.channel !== 'eol').map((release) => release.branch),
    ...grouped.keys(),
  ]);
  return [...branches]
    .sort((a, b) => b - a)
    .flatMap((branch) => {
      const release = releases.get(branch);
      const [latest, ...earlier] = (grouped.get(branch) ?? []).sort((a, b) => compareVersions(b, a));
      return [
        { branch, channel: release?.channel, version: latest, available: release?.available },
        ...earlier.map((version) => ({ branch, channel: release?.channel, version, available: undefined })),
      ];
    });
}

export function Addons({
  notify,
  view,
  onViewChange,
  blocked,
  panelOnline,
  onPanelChange,
}: {
  notify: Notify;
  view: AddonsView;
  onViewChange: (view: AddonsView) => void;
  blocked?: boolean;
  panelOnline?: boolean;
  onPanelChange?: () => void;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const openFolderLabel = t('common.openFolder');
  const nodeTitle = t('addons.nodeTitle');
  const tabId = 'addons-tab';
  const tabsRef = useRef<HTMLDivElement>(null);
  const [inventory, setInventory] = useState<AddonsState | null>(null);
  const [catalog, setCatalog] = useState<NodeRelease[]>([]);
  const [loading, setLoading] = useState(true);
  const [inventoryError, setInventoryError] = useState<unknown>(null);
  const [catalogError, setCatalogError] = useState<unknown>(null);
  const [working, setWorking] = useState<{ action: NodeVersionAction; version: string } | null>(null);
  useWindowIdleBlock(working !== null);
  const pending = useRef(false);
  const isNode = view === 'node';
  const primary = inventory?.primary;
  const rows = versionRows(inventory?.installed ?? [], catalog);

  const loadInventory = useCallback(async () => {
    try {
      const next = await getAddons();
      setInventory(next);
      setInventoryError(null);
      return next;
    } catch (error) {
      setInventoryError(error);
      return null;
    }
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const next = await loadInventory();
      if (next?.nvmAvailable) {
        setCatalog(await getNodeReleases());
      } else {
        setCatalog([]);
      }
      setCatalogError(null);
    } catch (error) {
      setCatalogError(error);
    } finally {
      setLoading(false);
    }
  }, [loadInventory]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function openFolder(name: string) {
    if (import.meta.env.VITE_UI_WORKSHOP === '1') {
      notify(t('addons.folderPreview', { path: `addons\\${name}` }));
      return;
    }
    try {
      await openAddonFolder(name);
    } catch (error) {
      notify(errorText(t, error, 'projects.toastFolderFailed'));
    }
  }

  async function runAction(action: NodeVersionAction, version: string, previous?: string) {
    const changesPrimary = action === 'primary' || action === 'clearPrimary';
    if (pending.current || loading || blocked || (!changesPrimary && panelOnline === false)) return;
    pending.current = true;
    try {
      if (
        action !== 'install' &&
        !(await askConfirm(
          t(`addons.confirm.${action}`, { branch: version.split('.')[0], version }),
          t('common.confirmTitle'),
        ))
      )
        return;
      setWorking({ action, version });
      try {
        await changeNodeVersion(action, version, previous);
        notify(t(`addons.done.${action}`, { version }));
      } catch (error) {
        notify(errorText(t, error, 'err.nodeOperation'));
      } finally {
        await loadInventory();
        window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT));
        if (changesPrimary || action === 'update') onPanelChange?.();
        setWorking(null);
      }
    } finally {
      pending.current = false;
    }
  }

  function actionButton(
    action: Exclude<NodeVersionAction, 'clearPrimary'>,
    version: string,
    previous?: string,
  ) {
    const isProtected = action === 'remove' && version === primary;
    const offline = action !== 'primary' && panelOnline === false;
    const strong = action === 'install' || action === 'update';
    const label = t(`addons.action.${action}`);
    const Icon = actionIcons[action];
    return (
      <Button
        type="button"
        variant={strong ? 'primary' : 'secondary'}
        className={strong ? 'primary-button' : 'secondary-button'}
        data-node-action={action}
        aria-label={`${label} ${version}`}
        disabled={loading || Boolean(working) || Boolean(blocked) || isProtected || offline}
        title={isProtected ? t('addons.primaryProtected') : offline ? t('err.panelNotReady') : undefined}
        onClick={() => void runAction(action, version, previous)}
      >
        <Icon size={15} aria-hidden="true" />
        <span>{label}</span>
      </Button>
    );
  }

  return (
    <div className="addons-page">
      <PageHeader
        eyebrow={t('nav.workspace')}
        heading={isNode ? nodeTitle : t('nav.addons')}
        description={t(isNode ? 'addons.nodeDescription' : 'addons.description')}
        action={
          <Button
            type="button"
            className="secondary-button"
            onClick={() => {
              window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT));
              void reload();
            }}
            disabled={loading || !!working}
          >
            <RefreshCw size={15} className={loading ? 'spin' : undefined} />
            {t('addons.refresh')}
          </Button>
        }
      />
      <Tabs className="workspace-tabs" role="tablist" aria-label={t('nav.addons')} ref={tabsRef}>
        {views.map((key, index) => (
          <Tab
            key={key}
            type="button"
            role="tab"
            id={`${tabId}-${key}`}
            aria-controls={`${tabId}-panel`}
            aria-selected={view === key}
            tabIndex={view === key ? 0 : -1}
            className={view === key ? 'selected' : undefined}
            onClick={() => onViewChange(key)}
            onKeyDown={(event) => {
              const target =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? views.length - 1
                    : ['ArrowLeft', 'ArrowRight'].includes(event.key)
                      ? 1 - index
                      : -1;
              if (target < 0) return;
              event.preventDefault();
              onViewChange(views[target]);
              tabsRef.current?.querySelectorAll('button')[target]?.focus();
            }}
          >
            {key === 'node' ? (
              <span className="addon-node-icon" aria-hidden="true" />
            ) : (
              <Puzzle size={15} aria-hidden="true" />
            )}
            {key === 'node' ? nodeTitle : t('addons.all')}
          </Tab>
        ))}
      </Tabs>
      <div role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${view}`}>
        {isNode && <NodePackageManagers />}
        {inventoryError != null && (
          <Notice className="notice" role="alert">
            {errorText(t, inventoryError, 'err.nodeOperation')}
          </Notice>
        )}
        {!inventory ? (
          loading && <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
        ) : isNode ? (
          inventory.nvmAvailable ? (
            <>
              <Notice className="notice addons-default">
                <span className="addon-node-icon" aria-hidden="true" />
                <div>
                  <b>
                    {t('addons.primary')} · <code>{primary ?? t('projects.defaultNotSet')}</code>
                  </b>
                  <span>{t('addons.primaryDescription')}</span>
                </div>
                {primary && (
                  <Button
                    type="button"
                    className="secondary-button"
                    disabled={loading || Boolean(working) || Boolean(blocked)}
                    onClick={() => void runAction('clearPrimary', primary)}
                  >
                    <RotateCcw size={15} aria-hidden="true" />
                    {t('addons.action.clearPrimary')}
                  </Button>
                )}
              </Notice>
              {catalogError != null && (
                <Notice className="notice" role="alert">
                  {errorText(t, catalogError, 'err.nodeCatalog')}
                </Notice>
              )}
              {panelOnline === false && <Notice className="notice">{t('err.panelNotReady')}</Notice>}
              <Panel className="service-list addons-panel" aria-busy={loading || Boolean(working)}>
                <h2>{t('addons.versions')}</h2>
                <div className="node-version-grid node-version-head" aria-hidden="true">
                  <span>{t('addons.branch')}</span>
                  <span>{t('addons.installed')}</span>
                  <span>{t('addons.available')}</span>
                  <span>{t('common.actions')}</span>
                </div>
                <ul className="node-versions" aria-label={t('addons.versions')}>
                  {rows.map(({ branch, channel, version, available }) => {
                    const isPrimary = version === primary;
                    const update = version && available && compareVersions(available, version) > 0;
                    return (
                      <li className="node-version-grid" key={`${branch}:${version ?? ''}`}>
                        <div className="node-version-tags">
                          <code>{branch}.x</code>
                          {channel && (
                            <Badge tone={channel === 'lts' ? 'success' : 'default'}>
                              {t(`addons.channel.${channel}`)}
                            </Badge>
                          )}
                        </div>
                        <div>
                          <small className="node-mobile-label">{t('addons.installed')}</small>
                          <div className="node-version-tags">
                            <code>{version ?? '—'}</code>
                            {isPrimary && <Badge tone="primary">{t('addons.primaryBadge')}</Badge>}
                          </div>
                        </div>
                        <div>
                          <small className="node-mobile-label">{t('addons.available')}</small>
                          <code>{available ?? '—'}</code>
                          {update && <small>{t('addons.updateAvailable')}</small>}
                        </div>
                        <Actions className="row-actions node-version-actions">
                          {version ? (
                            <>
                              {update
                                ? actionButton('update', available, version)
                                : !isPrimary && actionButton('primary', version)}
                              {actionButton('remove', version)}
                            </>
                          ) : (
                            available && actionButton('install', available)
                          )}
                        </Actions>
                      </li>
                    );
                  })}
                </ul>
                {rows.length === 0 && (
                  <EmptyState className="empty-note">
                    {t(loading ? 'common.loading' : 'addons.noVersions')}
                  </EmptyState>
                )}
              </Panel>
              <p className="addons-progress" role="status">
                {working &&
                  (working.action === 'clearPrimary'
                    ? t('addons.clearingPrimary')
                    : t('addons.working', {
                        action: t(`addons.action.${working.action}`),
                        version: working.version,
                      }))}
              </p>
            </>
          ) : (
            <Notice className="notice">{t('err.nodeNvmMissing')}</Notice>
          )
        ) : (
          <Panel className="service-list addons-panel">
            <h2>{t('addons.installedAddons')}</h2>
            {inventory.addons.map(({ name, version, docs }) => {
              const isNodeAddon = isNvm(name);
              const documentation = documentationEntry(docs, i18n, notify, 'addons.documentationOpenFailed');
              return (
                <div className="addon-row" key={name}>
                  <div className="service-row-icon" aria-hidden="true">
                    {isNodeAddon ? <span className="addon-node-icon" /> : <Package size={19} />}
                  </div>
                  <div>
                    <strong>{isNodeAddon ? `${nodeTitle} (NVM)` : name}</strong>
                    {version && (
                      <small>
                        <code>{version}</code>
                      </small>
                    )}
                  </div>
                  <Actions className="row-actions addon-row-actions">
                    {isNodeAddon && inventory.nvmAvailable && (
                      <Button
                        type="button"
                        variant="primary"
                        className="primary-button"
                        onClick={() => onViewChange('node')}
                      >
                        <Settings2 size={15} aria-hidden="true" />
                        {t('addons.manage')}
                      </Button>
                    )}
                    {documentation && (
                      <Button
                        type="button"
                        variant="ghost"
                        square
                        className="icon-button"
                        aria-label={documentation.label}
                        title={documentation.label}
                        onClick={documentation.onSelect}
                      >
                        <documentation.icon size={16} aria-hidden="true" />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      square
                      className="icon-button"
                      aria-label={openFolderLabel}
                      title={openFolderLabel}
                      onClick={() => void openFolder(name)}
                    >
                      <FolderOpen size={16} aria-hidden="true" />
                    </Button>
                  </Actions>
                </div>
              );
            })}
            {inventory.addons.length === 0 && (
              <EmptyState className="empty-note">{t('addons.noAddons')}</EmptyState>
            )}
          </Panel>
        )}
      </div>
    </div>
  );
}

function NodePackageManagers() {
  const { t } = useI18n();
  const id = useId();
  const { installed, selectable, status } = useNodePackageManagers();
  return (
    <Panel className="service-list addons-panel node-package-managers" aria-busy={status === 'loading'}>
      <h2>{t('nodeManager.title')}</h2>
      <p>{t('nodeManager.hint')}</p>
      {installed.length > 0 && (
        <div className="node-package-manager-options">
          {installed.map((manager) => (
            <label key={manager} htmlFor={`${id}-${manager}`}>
              <Input
                id={`${id}-${manager}`}
                type="checkbox"
                checked={selectable.includes(manager)}
                onChange={(event) => toggleNodePackageManager(manager, event.target.checked)}
              />
              {nodePackageManagerNames[manager]}
            </label>
          ))}
        </div>
      )}
      {status === 'error' && <Notice role="alert">{t('nodeManager.detectFailed')}</Notice>}
      {installed.length === 0 && status !== 'error' && (
        <EmptyState className="empty-note">
          {t(status === 'loading' ? 'common.loading' : 'nodeManager.empty')}
        </EmptyState>
      )}
    </Panel>
  );
}
