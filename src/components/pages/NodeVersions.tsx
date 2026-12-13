import { CircleArrowUp, Download, RotateCcw, Star, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  type AddonsState,
  askConfirm,
  changeNodeVersion,
  getNodeReleases,
  type NodeRelease,
  type NodeVersionAction,
} from '../../ospanel';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../../projectWorkspace';
import type { Notify } from '../shared';
import { Actions, Aura, Badge, Button, cx, EmptyState, Notice, OperationProgress, Panel } from '../ui';
import { AvailableVersion, InstalledVersion, VersionTableHeader } from './VersionTable';

const actionIcons = {
  install: Download,
  update: CircleArrowUp,
  primary: Star,
  remove: Trash2,
};
const compareVersions = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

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

export function useNodeVersions({
  loadInventory,
  notify,
  panelOnline,
  onPanelChange,
}: {
  loadInventory: () => Promise<AddonsState | null>;
  notify: Notify;
  panelOnline?: boolean;
  onPanelChange?: () => void;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<NodeRelease[]>([]);
  const [catalogError, setCatalogError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState<{ action: NodeVersionAction; version: string } | null>(null);
  const pending = useRef(false);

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

  async function runAction(action: NodeVersionAction, version: string, previous?: string) {
    const changesPrimary = action === 'primary' || action === 'clearPrimary';
    if (pending.current || loading || (!changesPrimary && panelOnline === false)) return;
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

  return { catalog, catalogError, loading, panelOnline, reload, runAction, working };
}

export function NodeVersions({
  inventory,
  inventoryError,
  state,
  systemPrimary,
  blocked,
}: {
  inventory: AddonsState | null;
  inventoryError: unknown;
  state: ReturnType<typeof useNodeVersions>;
  systemPrimary?: boolean;
  blocked: boolean;
}) {
  const { t } = useI18n();
  const nodeTitle = t('addons.nodeTitle');
  const { catalog, catalogError, loading, panelOnline, working, runAction } = state;
  const primary = inventory?.primary;
  const rows = versionRows(inventory?.installed ?? [], catalog);
  const actionsDisabled = loading || Boolean(working) || blocked;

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
    const control = (
      <Button
        type="button"
        variant={strong ? 'primary' : 'secondary'}
        className={cx(
          strong ? 'primary-button' : 'secondary-button',
          action === 'primary' && 'accent-border-button',
        )}
        data-node-action={action}
        aria-label={`${label} ${version}`}
        disabled={actionsDisabled || isProtected || offline}
        title={isProtected ? t('addons.primaryProtected') : offline ? t('err.panelNotReady') : undefined}
        onClick={() => void runAction(action, version, previous)}
      >
        <Icon size={15} aria-hidden="true" />
        <span>{label}</span>
      </Button>
    );
    return action === 'remove' ? (
      <Aura variant="dual" tone="error">
        {control}
      </Aura>
    ) : (
      control
    );
  }

  return (
    <>
      {inventoryError != null && (
        <Notice className="notice" role="alert">
          {errorText(t, inventoryError, 'err.nodeOperation')}
        </Notice>
      )}
      {!inventory ? (
        loading && <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
      ) : inventory.nvmAvailable ? (
        <>
          {!systemPrimary && (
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
                  disabled={actionsDisabled}
                  onClick={() => void runAction('clearPrimary', primary)}
                >
                  <RotateCcw size={15} aria-hidden="true" />
                  {t('addons.action.clearPrimary')}
                </Button>
              )}
            </Notice>
          )}
          {catalogError != null && (
            <Notice className="notice" role="alert">
              {errorText(t, catalogError, 'err.nodeCatalog')}
            </Notice>
          )}
          {panelOnline === false && <Notice className="notice">{t('err.panelNotReady')}</Notice>}
          <Panel className="service-list addons-panel" aria-busy={loading && !working}>
            <h2>{t('addons.versions')}</h2>
            {working && (
              <OperationProgress
                className="addons-progress"
                label={t(`addons.progress.${working.action}`, {
                  runtime: nodeTitle,
                  version: working.version,
                })}
              />
            )}
            <VersionTableHeader />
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
                    <InstalledVersion version={version} primary={isPrimary} />
                    <AvailableVersion version={available} update={Boolean(update)} />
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
        </>
      ) : (
        <Notice className="notice">{t('err.nodeNvmMissing')}</Notice>
      )}
    </>
  );
}
