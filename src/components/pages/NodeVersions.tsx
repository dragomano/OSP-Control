import { RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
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
import { Badge, Button, EmptyState, Notice, OperationProgress } from '../ui';
import { VersionAction, VersionRow, VersionTable } from './VersionTable';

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
  footer,
}: {
  inventory: AddonsState | null;
  inventoryError: unknown;
  state: ReturnType<typeof useNodeVersions>;
  systemPrimary?: boolean;
  blocked: boolean;
  footer: ReactNode;
}) {
  const { t } = useI18n();
  const nodeTitle = t('common.node');
  const { catalog, catalogError, loading, panelOnline, working, runAction } = state;
  const primary = inventory?.primary;
  const rows = versionRows(inventory?.installed ?? [], catalog);
  const actionsDisabled = loading || Boolean(working) || blocked;

  function actionButton(
    action: Exclude<NodeVersionAction, 'clearPrimary'>,
    version: string,
    previous?: string,
  ) {
    const protectedVersion = action === 'remove' && version === primary;
    const offline = action !== 'primary' && panelOnline === false;
    return (
      <VersionAction
        action={action}
        version={version}
        disabled={actionsDisabled}
        reason={
          protectedVersion ? t('addons.primaryProtected') : offline ? t('err.panelNotReady') : undefined
        }
        onClick={() => void runAction(action, version, previous)}
      />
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
          {catalogError != null && (
            <Notice className="notice" role="alert">
              {errorText(t, catalogError, 'err.nodeCatalog')}
            </Notice>
          )}
          {panelOnline === false && <Notice className="notice">{t('err.panelNotReady')}</Notice>}
          <VersionTable
            title={t('addons.versions')}
            loading={loading && !working}
            primary={
              systemPrimary
                ? undefined
                : {
                    version: primary,
                    description: t('addons.primaryDescription'),
                    action: primary && (
                      <Button
                        type="button"
                        className="secondary-button"
                        disabled={actionsDisabled}
                        onClick={() => void runAction('clearPrimary', primary)}
                      >
                        <RotateCcw size={15} aria-hidden="true" />
                        {t('addons.action.clearPrimary')}
                      </Button>
                    ),
                  }
            }
            progress={
              working && (
                <OperationProgress
                  className="addons-progress"
                  label={t(`addons.progress.${working.action}`, {
                    runtime: nodeTitle,
                    version: working.version,
                  })}
                />
              )
            }
            rows={rows.map(({ branch, channel, version, available }) => {
              const isPrimary = version === primary;
              const update = version && available && compareVersions(available, version) > 0;
              return (
                <VersionRow
                  key={`${branch}:${version ?? ''}`}
                  branch={`${branch}.x`}
                  badge={
                    channel && (
                      <Badge tone={channel === 'lts' ? 'success' : 'default'}>
                        {t(`addons.channel.${channel}`)}
                      </Badge>
                    )
                  }
                  installed={version}
                  available={available}
                  primary={isPrimary}
                  update={Boolean(update)}
                >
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
                </VersionRow>
              );
            })}
            footer={footer}
          />
        </>
      ) : (
        <Notice className="notice">{t('err.nodeNvmMissing')}</Notice>
      )}
    </>
  );
}
