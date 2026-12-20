import { CircleArrowUp, Download, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  NODE_PACKAGE_MANAGERS,
  type NodePackageManager,
  type NodePackageManagerAction,
  type NodePackageManagerDetails,
  type NodePackageManagerRelease,
  nodePackageManagerNames,
} from '../../nodePackageManagers';
import {
  askConfirm,
  changeNodePackageManager,
  type DownloadProgress,
  getNodePackageManagerDetails,
  getNodePackageManagerReleases,
} from '../../ospanel';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../../projectWorkspace';
import type { Notify } from '../shared';
import { Actions, Aura, Button, EmptyState, Input, Notice, OperationProgress, Panel } from '../ui';
import { toggleNodePackageManager, useHiddenNodePackageManagers } from '../widgets/NodePackageManagerSelect';

const icons = { install: Download, update: CircleArrowUp, remove: Trash2 };

export function useNodePackageManagerActions(enabled: boolean, notify: Notify) {
  const { t } = useI18n();
  const [installed, setInstalled] = useState<NodePackageManagerDetails[]>();
  const [releases, setReleases] = useState<NodePackageManagerRelease[]>([]);
  const [inventoryError, setInventoryError] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<{
    manager: NodePackageManager;
    action: NodePackageManagerAction;
    version?: string;
  }>();
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const pending = useRef(false);
  const catalogRevision = useRef(0);
  const inventoryRevision = useRef(0);

  const loadInventory = useCallback(async () => {
    const revision = ++inventoryRevision.current;
    try {
      const details = await getNodePackageManagerDetails();
      if (revision !== inventoryRevision.current) return;
      setInstalled(details);
      setInventoryError(false);
    } catch {
      if (revision === inventoryRevision.current) setInventoryError(true);
    }
  }, []);

  const reload = useCallback(async () => {
    const revision = ++catalogRevision.current;
    setLoading(true);
    await Promise.all([
      loadInventory(),
      (async () => {
        try {
          const catalog = await getNodePackageManagerReleases();
          if (revision !== catalogRevision.current) return;
          setReleases(catalog);
          setCatalogError(catalog.some(({ failed }) => failed));
        } catch {
          if (revision !== catalogRevision.current) return;
          setReleases([]);
          setCatalogError(true);
        }
      })(),
    ]);
    if (revision === catalogRevision.current) setLoading(false);
  }, [loadInventory]);

  useEffect(() => {
    if (!enabled) return;
    void reload();
    function refresh() {
      if (!pending.current) void reload();
    }
    window.addEventListener('focus', loadInventory);
    window.addEventListener(PROJECT_ENGINES_UPDATED_EVENT, refresh);
    return () => {
      window.removeEventListener('focus', loadInventory);
      window.removeEventListener(PROJECT_ENGINES_UPDATED_EVENT, refresh);
    };
  }, [enabled, loadInventory, reload]);

  async function run(manager: NodePackageManager, action: NodePackageManagerAction, version?: string) {
    if (pending.current) return;
    pending.current = true;
    const name = nodePackageManagerNames[manager];
    let updated = false;
    try {
      if (
        action === 'remove' &&
        !(await askConfirm(t('nodeManager.confirmRemove', { manager: name }), t('common.confirmTitle')))
      )
        return;
      setWorking({ manager, action, version });
      setDownload(null);
      const installedVersion = await changeNodePackageManager(manager, action, version, setDownload);
      updated = action === 'update';
      const completedVersion = installedVersion ?? version;
      notify(
        t(`addons.done.${action}`, { version: completedVersion ? `${name} ${completedVersion}` : name }),
      );
    } catch (error) {
      notify(errorText(t, error, 'err.nodeManagerOperation'));
    } finally {
      if (updated && manager === 'pnpm') void reload();
      else await loadInventory();
      window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT));
      setWorking(undefined);
      pending.current = false;
    }
  }

  return { installed, releases, inventoryError, catalogError, loading, working, download, run };
}

export function NodePackageManagers({
  state,
  blocked,
}: {
  state: ReturnType<typeof useNodePackageManagerActions>;
  blocked: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const hidden = useHiddenNodePackageManagers();
  const { installed, releases, inventoryError, catalogError, loading, working, download, run } = state;

  function button(
    manager: NodePackageManager,
    action: NodePackageManagerAction,
    version?: string,
    reason?: string,
  ) {
    const name = nodePackageManagerNames[manager];
    const Icon = icons[action];
    const label = t(`addons.action.${action}`);
    const remove = action === 'remove';
    const control = (
      <Button
        type="button"
        variant={remove ? 'secondary' : 'primary'}
        className={remove ? 'secondary-button' : 'primary-button'}
        aria-label={`${label} ${name}`}
        title={reason}
        disabled={blocked || Boolean(working) || inventoryError || Boolean(reason) || (!remove && loading)}
        onClick={() => void run(manager, action, version)}
      >
        <Icon size={15} aria-hidden="true" />
        <span>{label}</span>
      </Button>
    );
    return remove && !reason ? (
      <Aura variant="dual" tone="error">
        {control}
      </Aura>
    ) : (
      control
    );
  }

  return (
    <Panel className="service-list addons-panel node-package-managers" aria-busy={loading && !working}>
      <h2 id={id}>{t('nodeManager.title')}</h2>
      <p className="node-manager-hint">{t('nodeManager.hint')}</p>
      {inventoryError && (
        <Notice className="notice" role="alert">
          {t('err.nodeManagerDetect')}
        </Notice>
      )}
      {catalogError && (
        <Notice className="notice" role="status">
          {t('err.nodeManagerCatalog')}
        </Notice>
      )}
      {!installed && !inventoryError && <EmptyState className="empty-note">{t('common.loading')}</EmptyState>}
      {installed && (
        <ul className="node-versions node-manager-list" aria-labelledby={id}>
          {NODE_PACKAGE_MANAGERS.map((manager) => {
            const name = nodePackageManagerNames[manager];
            const detail = installed.find((item) => item.manager === manager);
            const source = detail?.source ?? 'missing';
            const present = source !== 'missing';
            const version = detail?.version ?? undefined;
            const release = releases.find((item) => item.manager === manager);
            const available = release?.version ?? undefined;
            const update =
              version && available && available.localeCompare(version, 'en', { numeric: true }) > 0;
            const busy = working?.manager === manager;
            return (
              <li className="node-manager-row" key={manager}>
                <Input
                  id={`${id}-${manager}`}
                  type="checkbox"
                  disabled={!present || Boolean(working) || inventoryError}
                  checked={present && !hidden.includes(manager)}
                  onChange={(event) => toggleNodePackageManager(manager, event.target.checked)}
                />
                <div className="node-manager-info">
                  <label htmlFor={`${id}-${manager}`}>{name}</label>
                  <small>
                    {version ? <code>{version}</code> : present && <span>{t('nav.versionUnknown')}</span>}
                    {update && <span>{t('nodeManager.availableVersion', { version: available })}</span>}
                    {(source === 'bundled' || source === 'missing') && (
                      <span>
                        {t(source === 'bundled' ? 'nodeManager.source.bundled' : 'common.notInstalled')}
                      </span>
                    )}
                    {source === 'missing' && !loading && release && !release.failed && !available && (
                      <span>{t('nodeManager.compatibleNodeRequired')}</span>
                    )}
                  </small>
                </div>
                <Actions className="row-actions node-version-actions node-manager-actions">
                  {present ? (
                    <>
                      {update && button(manager, 'update', available)}
                      {source !== 'external' &&
                        button(
                          manager,
                          'remove',
                          version,
                          source === 'managed' ? undefined : t('nodeManager.removeUnavailable'),
                        )}
                    </>
                  ) : (
                    button(
                      manager,
                      'install',
                      available,
                      available ? undefined : t('nodeManager.releaseUnavailable'),
                    )
                  )}
                </Actions>
                {busy && (
                  <OperationProgress
                    className="addons-progress"
                    label={t(`addons.progress.${working.action}`, {
                      runtime: name,
                      version: working.version ?? '',
                    })}
                    detail={download ? t('starter.phase.downloading') : undefined}
                    {...download}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
