import type { ReactNode } from 'react';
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
import { EmptyState, Notice, OperationProgress } from '../ui';
import { VersionAction, VersionRow, VersionTable } from './VersionTable';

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

export function GoVersions({
  state,
  footer,
}: {
  state: ReturnType<typeof useGoVersions>;
  footer: ReactNode;
}) {
  const { t } = useI18n();
  const { inventory, catalog, loading, working, download, inventoryError, catalogError, blocked, run } =
    state;
  const runtime = t('addons.go.title');
  const disabled = loading || !!working || blocked;

  function button(action: GoVersionAction, version: string) {
    return (
      <VersionAction
        action={action}
        version={version}
        disabled={disabled}
        reason={
          action === 'remove' && version === inventory?.primary
            ? t('addons.primarySwitchRequired')
            : undefined
        }
        onClick={() => void run(action, version)}
      />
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
      {catalogError != null && (
        <Notice className="notice" role="alert">
          {errorText(t, catalogError, 'err.goCatalog')}
        </Notice>
      )}
      <VersionTable
        title={t('addons.runtimeVersions', { runtime })}
        loading={loading && !working}
        primary={
          inventory.systemPrimary
            ? undefined
            : { version: inventory.primary, description: t('addons.go.primaryDescription') }
        }
        progress={
          working && (
            <OperationProgress
              className="addons-progress"
              label={t(`addons.progress.${working.action}`, { runtime, version: working.version })}
              detail={download ? t('starter.phase.downloading') : undefined}
              {...download}
            />
          )
        }
        rows={versionRows(inventory.installed, catalog).map(({ branch, version, available }) => {
          const primary = version === inventory.primary && !inventory.systemPrimary;
          const offer = available && !inventory.installed.includes(available);
          return (
            <VersionRow
              key={`${branch}:${version ?? ''}:${available ?? ''}`}
              branch={`${branch}.x`}
              installed={version}
              available={available}
              primary={primary}
              update={Boolean(offer && version && compare(available, version) > 0)}
            >
              {offer && button('install', available)}
              {version && !primary && button('primary', version)}
              {version && button('remove', version)}
            </VersionRow>
          );
        })}
        footer={footer}
      />
    </>
  );
}
