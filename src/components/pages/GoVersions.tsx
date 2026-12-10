import { Download, Star, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  askConfirm,
  changeGoVersion,
  type GoVersionAction,
  getGoReleases,
  getGoVersions,
} from '../../ospanel';
import type { Notify } from '../shared';
import { Actions, Aura, Badge, Button, cx, EmptyState, Notice, Panel } from '../ui';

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
        !(await askConfirm(t(`addons.go.confirm.${action}`, { version }), t('common.confirmTitle')))
      )
        return;
      setWorking({ action, version });
      await changeGoVersion(action, version, inventory.primary);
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

  return { inventory, catalog, inventoryError, catalogError, loading, working, run, reload, blocked };
}

const icons = { install: Download, primary: Star, remove: Trash2 };

export function GoVersions({ state }: { state: ReturnType<typeof useGoVersions> }) {
  const { t } = useI18n();
  const { inventory, catalog, loading, working, inventoryError, catalogError, blocked, run } = state;
  const versions = [...new Set([...(inventory?.installed ?? []), ...catalog])].sort((a, b) =>
    b.localeCompare(a, 'en', { numeric: true }),
  );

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
        title={protectedVersion ? t('addons.go.primaryProtected') : undefined}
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
      <Notice className="notice addons-default">
        <span className="addon-go-icon" aria-hidden="true" />
        <div>
          <b>
            {t('addons.primary')} · <code>{inventory.primary}</code>
          </b>
          <span>{t('addons.go.primaryDescription')}</span>
        </div>
      </Notice>
      {catalogError != null && (
        <Notice className="notice" role="alert">
          {errorText(t, catalogError, 'err.goCatalog')}
        </Notice>
      )}
      <Panel className="service-list addons-panel" aria-busy={loading || !!working}>
        <h2>{t('addons.go.versions')}</h2>
        <ul className="node-versions" aria-label={t('addons.go.versions')}>
          {versions.map((version) => {
            const primary = version === inventory.primary;
            const installed = inventory.installed.includes(version);
            return (
              <li className="node-version-grid go-version-grid" key={version}>
                <div className="node-version-tags">
                  <code>{version}</code>
                  {primary ? (
                    <Badge tone="primary">{t('addons.primaryBadge')}</Badge>
                  ) : (
                    installed && <Badge tone="default">{t('addons.installed')}</Badge>
                  )}
                </div>
                <Actions className="row-actions node-version-actions">
                  {installed ? (
                    <>
                      {!primary && button('primary', version)}
                      {button('remove', version)}
                    </>
                  ) : (
                    button('install', version)
                  )}
                </Actions>
              </li>
            );
          })}
        </ul>
      </Panel>
      <p className="addons-progress" role="status">
        {working &&
          t(`addons.progress.${working.action}`, { runtime: t('addons.go.title'), version: working.version })}
      </p>
    </>
  );
}
