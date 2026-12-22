import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  askConfirm,
  changePythonVersion,
  type DownloadProgress,
  getPythonReleases,
  getPythonVersions,
  type PythonVersions as Inventory,
  openPythonTerminal,
  type PythonAction,
} from '../../ospanel';
import { documentationEntry, type Notify } from '../shared';
import { EmptyState, Notice, OperationProgress } from '../ui';
import { VersionAction, VersionLinks, VersionRow, VersionTable } from './VersionTable';

export const PYTHON_DOCS = {
  english: 'https://docs.python.org/3/',
  russian: 'https://docs.python.org/ru/3/',
};
const branchOf = (release: string) => release.split('.').slice(0, 2).join('.');
const compare = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

export function usePythonVersions(enabled: boolean, notify: Notify, onChange: () => Promise<unknown>) {
  const i18n = useI18n();
  const { t } = i18n;
  const [inventory, setInventory] = useState<Inventory | null>(null);
  const [catalog, setCatalog] = useState<string[]>([]);
  const [inventoryError, setInventoryError] = useState<unknown>(null);
  const [catalogError, setCatalogError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<{ action: PythonAction; version: string } | null>(null);
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const pending = useRef(false);

  const loadInventory = useCallback(async () => {
    try {
      setInventory(await getPythonVersions());
      setInventoryError(null);
    } catch (error) {
      setInventory(null);
      setInventoryError(error);
    }
  }, []);

  const reload = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setCatalogError(null);
    try {
      await loadInventory();
      setCatalog(await getPythonReleases());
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

  async function run(action: PythonAction, version: string, previous?: string) {
    if (!inventory || pending.current) return;
    pending.current = true;
    try {
      const runtime = t('addons.python.title');
      const confirmation = {
        install: null,
        update: previous === inventory.primary ? t('addons.python.confirm.update', { version }) : null,
        primary: t('addons.system.confirmAddonPrimary', { runtime: `${runtime} ${version}` }),
        remove: t('addons.confirm.removeAddonVersion', { runtime, version }),
      }[action];
      if (confirmation && !(await askConfirm(confirmation, t('common.confirmTitle')))) return;
      setWorking({ action, version });
      setDownload(null);
      try {
        setInventory(
          await changePythonVersion(action, version, inventory.primary, previous ?? null, setDownload),
        );
        notify(t('addons.python.done'));
      } catch (error) {
        notify(errorText(t, error, 'err.pythonOperation'));
        await loadInventory();
      } finally {
        await onChange();
      }
    } finally {
      setWorking(null);
      pending.current = false;
    }
  }

  async function openTerminal() {
    try {
      await openPythonTerminal();
    } catch (error) {
      notify(errorText(t, error, 'err.pythonOperation'));
    }
  }

  const docs = documentationEntry(PYTHON_DOCS, i18n, notify, 'addons.documentationOpenFailed');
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
    openTerminal,
    docs,
  };
}

export function PythonVersions({
  state,
  blocked,
  onOpenFolder,
}: {
  state: ReturnType<typeof usePythonVersions>;
  blocked: boolean;
  onOpenFolder?: () => void;
}) {
  const { t } = useI18n();
  const {
    inventory,
    catalog,
    loading,
    working,
    download,
    inventoryError,
    catalogError,
    run,
    openTerminal,
    docs,
  } = state;
  if (!inventory) {
    return inventoryError != null ? (
      <Notice className="notice" role="alert">
        {errorText(t, inventoryError, 'err.pythonOperation')}
      </Notice>
    ) : (
      <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
    );
  }

  const { installed, primary } = inventory;
  const runtime = t('addons.python.title');
  const latest = new Map(catalog.map((release) => [branchOf(release), release]));
  const branches = [...new Set([...installed.map(branchOf), ...latest.keys()])].sort((a, b) => compare(b, a));
  const disabled = loading || !!working || blocked;

  function button(action: PythonAction, version: string, previous?: string) {
    return (
      <VersionAction
        action={action}
        version={version}
        disabled={disabled}
        reason={action === 'remove' && version === primary ? t('addons.primarySwitchRequired') : undefined}
        onClick={() => void run(action, version, previous)}
      />
    );
  }

  return (
    <>
      {catalogError != null && (
        <Notice className="notice" role="alert">
          {errorText(t, catalogError, 'err.pythonCatalog')}
        </Notice>
      )}
      <VersionTable
        title={t('addons.runtimeVersions', { runtime })}
        loading={loading && !working}
        primary={{
          version: primary,
          description: primary ? t('addons.python.primaryDescription') : undefined,
        }}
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
        rows={branches.flatMap((branch) => {
          const local = installed.filter((version) => branchOf(version) === branch);
          if (primary && branchOf(primary) === branch) {
            local.splice(local.indexOf(primary), 1);
            local.unshift(primary);
          }
          return (local.length ? local : [undefined]).map((version, index) => {
            const available = index === 0 ? latest.get(branch) : undefined;
            const offer =
              available && !installed.includes(available) && (!version || compare(available, version) > 0);
            return (
              <VersionRow
                key={version ?? branch}
                branch={`${branch}.x`}
                installed={version}
                available={available}
                primary={version === primary}
                update={Boolean(offer && version)}
              >
                {offer && button(version ? 'update' : 'install', available, version)}
                {version && version !== primary && button('primary', version)}
                {version && button('remove', version)}
              </VersionRow>
            );
          });
        })}
        footer={
          <VersionLinks
            onOpenFolder={onOpenFolder}
            terminal={
              primary ? { onSelect: () => void openTerminal(), disabled: blocked || !!working } : undefined
            }
            documentation={docs}
          />
        }
      />
    </>
  );
}
