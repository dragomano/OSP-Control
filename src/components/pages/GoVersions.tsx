import { Download, Star, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  askConfirm,
  changeGoVersion,
  type DownloadProgress,
  type GoVersionAction,
  getGoReleases,
  getGoVersions,
} from '../../ospanel';
import type { Notify } from '../shared';
import { Actions, Aura, Button, cx, EmptyState, Notice, OperationProgress, Panel } from '../ui';
import { AvailableVersion, InstalledVersion, VersionTableHeader } from './VersionTable';

const compare = (left: string, right: string) => left.localeCompare(right, 'en', { numeric: true });

function versionRows(installed: string[], catalog: string[]) {
  const branchOf = (release: string) => release.split('.').slice(0, 2).join('.');
  const branches = new Set([...installed, ...catalog].map(branchOf));
  return [...branches]
    .sort((a, b) => compare(b, a))
    .flatMap((branch) => {
      const [current, ...earlier] = installed
        .filter((release) => branchOf(release) === branch)
        .sort((a, b) => compare(b, a));
      const [available, ...other] = catalog
        .filter((release) => branchOf(release) === branch)
        .sort((a, b) => compare(b, a));
      return [
        { branch, version: current, available },
        ...earlier.map((version) => ({ branch, version, available: undefined })),
        ...other
          .filter((release) => !installed.includes(release))
          .map((available) => ({ branch, version: undefined, available })),
      ];
    });
}

export function useGoVersions(
  enabled: boolean,
  blocked: boolean,
  notify: Notify,
  onPrimaryChange: () => Promise<unknown>,
) {
  const { t } = useI18n();
  const [inventory, setInventory] = useState<Awaited<ReturnType<typeof getGoVersions>> | null>(null);
  const [catalog, setCatalog] = useState<string[]>([]);
  const [inventoryError, setInventoryError] = useState<unknown>(null);
  const [catalogError, setCatalogError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<{ action: GoVersionAction; version: string } | null>(null);
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const pending = useRef(false);

  const loadInventory = useCallback(async () => {
    try {
      setInventory(await getGoVersions());
      setInventoryError(null);
      return true;
    } catch (error) {
      setInventory(null);
      setInventoryError(error);
      return false;
    }
  }, []);

  const reload = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setCatalogError(null);
    try {
      if (await loadInventory()) setCatalog(await getGoReleases());
    } catch (error) {
      setCatalog([]);
      setCatalogError(error);
    } finally {
      setLoading(false);
      pending.current = false;
    }
  }, [loadInventory]);

  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);

  async function run(action: GoVersionAction, version: string) {
    if (!inventory || pending.current || blocked) return;
    pending.current = true;
    try {
      if (
        action !== 'install' &&
        !(await askConfirm(
          t(
            action === 'primary' && inventory.systemPrimary
              ? 'addons.system.confirmAddonRestore'
              : action === 'primary'
                ? 'addons.go.confirm.primary'
                : 'addons.confirm.removeAddonVersion',
            {
              version,
              runtime: t('addons.go.title'),
            },
          ),
          t('common.confirmTitle'),
        ))
      )
        return;
      setWorking({ action, version });
      setDownload(null);
      await changeGoVersion(action, version, inventory.primary, setDownload);
      notify(t(`addons.go.done.${action}`, { version }));
    } catch (error) {
      notify(errorText(t, error, 'err.goOperation'));
    } finally {
      await loadInventory();
      if (action === 'primary') await onPrimaryChange();
      setWorking(null);
      pending.current = false;
    }
  }

  return {
    inventory,
    catalog,
    inventoryError,
    catalogError,
    loading,
    working,
    download,
    run,
    reload,
    loadInventory,
    blocked,
  };
}

const icons = { install: Download, primary: Star, remove: Trash2 };

export function GoVersions({ state }: { state: ReturnType<typeof useGoVersions> }) {
  const { t } = useI18n();
  const { inventory, catalog, loading, working, download, inventoryError, catalogError, blocked, run } =
    state;
  const rows = versionRows(inventory?.installed ?? [], catalog);
  const versionsTitle = t('addons.runtimeVersions', { runtime: t('addons.go.title') });

  function button(action: GoVersionAction, version: string) {
    const Icon = icons[action];
    const label = t(`addons.action.${action}`);
    const install = action === 'install';
    const protectedVersion = action === 'remove' && version === inventory?.primary;
    const control = (
      <Button
        type="button"
        variant={install ? 'primary' : 'secondary'}
        className={cx(
          install ? 'primary-button' : 'secondary-button',
          action === 'primary' && 'accent-border-button',
        )}
        aria-label={`${label} ${version}`}
        title={protectedVersion ? t('addons.primarySwitchRequired') : undefined}
        disabled={loading || !!working || blocked || protectedVersion}
        onClick={() => void run(action, version)}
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

  if (!inventory) {
    return inventoryError != null ? (
      <Notice className="notice" role="alert">
        {errorText(t, inventoryError, 'err.goOperation')}
      </Notice>
    ) : (
      <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
    );
  }

  return (
    <>
      {inventory.primary && !inventory.systemPrimary && (
        <Notice className="notice addons-default">
          <span className="addon-go-icon" aria-hidden="true" />
          <div>
            <b>
              {t('addons.primary')} · <code>{inventory.primary}</code>
            </b>
            <span>{t('addons.go.primaryDescription')}</span>
          </div>
        </Notice>
      )}
      {catalogError != null && (
        <Notice className="notice" role="alert">
          {errorText(t, catalogError, 'err.goCatalog')}
        </Notice>
      )}
      <Panel className="service-list addons-panel" aria-busy={loading && !working}>
        <h2>{versionsTitle}</h2>
        {working && (
          <OperationProgress
            className="addons-progress"
            label={t(`addons.progress.${working.action}`, {
              runtime: t('addons.go.title'),
              version: working.version,
            })}
            detail={download ? t('starter.phase.downloading') : undefined}
            {...download}
          />
        )}
        <VersionTableHeader />
        <ul className="node-versions" aria-label={versionsTitle}>
          {rows.map(({ branch, version, available }) => {
            const primary = version === inventory.primary && !inventory.systemPrimary;
            const offer = available && !inventory.installed.includes(available);
            return (
              <li className="node-version-grid" key={`${branch}:${version ?? ''}:${available ?? ''}`}>
                <div className="node-version-tags">
                  <code>{branch}.x</code>
                </div>
                <InstalledVersion version={version} primary={primary} />
                <AvailableVersion
                  version={available}
                  update={Boolean(offer && version && compare(available, version) > 0)}
                />
                <Actions className="row-actions node-version-actions">
                  {offer && button('install', available)}
                  {version && (
                    <>
                      {!primary && button('primary', version)}
                      {button('remove', version)}
                    </>
                  )}
                </Actions>
              </li>
            );
          })}
        </ul>
      </Panel>
    </>
  );
}
