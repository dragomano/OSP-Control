import { RefreshCw, RotateCcw, Star } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  askConfirm,
  type DownloadProgress,
  getSystemRuntime,
  type SystemRuntime as Runtime,
  type SystemRuntimeId,
  setSystemGoPrimary,
  setSystemNodePrimary,
  updateSystemRuntime,
} from '../../ospanel';
import type { Notify } from '../shared';
import { Badge, Button, Notice, OperationProgress } from '../ui';

export function useSystemRuntime(
  runtime: SystemRuntimeId | null,
  notify: Notify,
  onPrimaryChange: () => Promise<unknown>,
) {
  const { t } = useI18n();
  const [inventory, setInventory] = useState<Partial<Record<SystemRuntimeId, Runtime[]>>>({});
  const [loading, setLoading] = useState<Partial<Record<SystemRuntimeId, boolean>>>({});
  const [working, setWorking] = useState<{ id: SystemRuntimeId; action: 'update' | 'primary' } | null>(null);
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const pending = useRef(false);
  const requests = useRef({ go: 0, node: 0 });
  const title = t(runtime === 'go' ? 'addons.go.title' : 'addons.nodeTitle');

  const load = useCallback(async (id: SystemRuntimeId) => {
    const request = ++requests.current[id];
    setLoading((state) => ({ ...state, [id]: true }));
    try {
      const next = await getSystemRuntime(id);
      if (requests.current[id] === request) setInventory((state) => ({ ...state, [id]: next }));
    } finally {
      if (requests.current[id] === request) setLoading((state) => ({ ...state, [id]: false }));
    }
  }, []);

  const reload = useCallback(async () => {
    if (!runtime) return;
    try {
      await load(runtime);
    } catch (error) {
      notify(errorText(t, error, 'err.systemRuntimeUnavailable'));
    }
  }, [runtime, load, notify, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function update(installed: Runtime) {
    if (!runtime || !installed.updater || pending.current) return;
    pending.current = true;
    try {
      if (!(await askConfirm(t('addons.system.confirm', { runtime: title }), t('common.confirmTitle'))))
        return;
      setWorking({ id: runtime, action: 'update' });
      setDownload(null);
      const result = await updateSystemRuntime(runtime, installed.version, setDownload);
      await load(runtime);
      notify(t(`addons.system.result.${result}`, { runtime: title }));
    } catch (error) {
      notify(errorText(t, error, 'err.systemRuntimeUnavailable'));
    } finally {
      setWorking(null);
      pending.current = false;
    }
  }

  async function togglePrimary(installed: Runtime, enabled: boolean) {
    if (!runtime || !installed.canMakePrimary || pending.current) return;
    const version = enabled ? installed.version : (installed.herdPrimaryVersion ?? installed.version);
    const runtimeLabel = installed.herd
      ? `${t('addons.system.herdTitle')} · ${version}`
      : t('addons.system.title', { runtime: title });
    pending.current = true;
    try {
      if (
        !(await askConfirm(
          t(
            runtime === 'go'
              ? enabled
                ? 'addons.system.confirmAddonPrimary'
                : 'addons.system.confirmAddonRestore'
              : enabled
                ? 'addons.system.confirmPrimary'
                : 'addons.confirm.clearPrimary',
            {
              runtime: runtimeLabel,
              version,
            },
          ),
          t('common.confirmTitle'),
        ))
      )
        return;
      setWorking({ id: runtime, action: 'primary' });
      try {
        if (runtime === 'go') await setSystemGoPrimary(enabled, version);
        else await setSystemNodePrimary(enabled, version, installed.herd);
        const message =
          runtime === 'go'
            ? enabled
              ? 'addons.go.done.primary'
              : 'addons.system.addonRestored'
            : enabled
              ? 'addons.done.primary'
              : 'addons.done.clearPrimary';
        notify(t(message, { version, runtime: title }));
      } finally {
        await onPrimaryChange();
        await load(runtime);
      }
    } catch (error) {
      notify(errorText(t, error, runtime === 'go' ? 'err.goOperation' : 'err.systemNodePrimary'));
    } finally {
      setWorking(null);
      pending.current = false;
    }
  }

  return {
    installations: (runtime ? inventory[runtime] : undefined) ?? [],
    title,
    loading: runtime !== null && !!loading[runtime],
    working,
    updating: working?.id === runtime && working.action === 'update',
    download,
    reload,
    update,
    togglePrimary,
  };
}

export function SystemRuntime({
  installed,
  state,
  blocked,
}: {
  installed: Runtime;
  state: ReturnType<typeof useSystemRuntime>;
  blocked: boolean;
}) {
  const { t } = useI18n();
  const { title, working, loading, updating, download, update, togglePrimary } = state;
  const label = installed.herd
    ? 'addons.system.herdTitle'
    : installed.updater
      ? 'addons.system.title'
      : 'addons.system.pathTitle';
  const method = installed.herd
    ? 'addons.system.method.herd'
    : installed.updater
      ? `addons.system.method.${installed.updater}`
      : 'addons.system.unmanaged';
  const olderPrimary =
    installed.herdPrimaryVersion === installed.version ? undefined : installed.herdPrimaryVersion;
  function primaryButton(enabled: boolean) {
    const Icon = enabled ? Star : RotateCcw;
    return (
      <Button
        type="button"
        className="secondary-button accent-border-button"
        disabled={loading || !!working || blocked}
        onClick={() => void togglePrimary(installed, enabled)}
      >
        <Icon size={15} aria-hidden="true" />
        {t(enabled ? 'addons.action.primary' : 'addons.action.clearPrimary')}
      </Button>
    );
  }

  return (
    <Notice
      className="notice rust-tools-notice system-runtime"
      role="group"
      aria-label={t(label, { runtime: title })}
    >
      <div>
        <div className="system-runtime-name">
          <b>
            {t(label, { runtime: title })} · <code>{installed.version}</code>
          </b>
          {installed.primary && <Badge>{t('addons.primaryBadge')}</Badge>}
        </div>
        <span>{t(method)}</span>
        {installed.herdActiveVersion && installed.herdActiveVersion !== installed.version && (
          <span>{t('addons.system.herdActiveVersion', { version: installed.herdActiveVersion })}</span>
        )}
        {olderPrimary && <span>{t('addons.system.herdPrimaryVersion', { version: olderPrimary })}</span>}
      </div>
      {(installed.updater || installed.canMakePrimary) && (
        <span className="system-runtime-actions">
          {installed.canMakePrimary && primaryButton(!installed.primary)}
          {installed.canMakePrimary && olderPrimary && primaryButton(false)}
          {installed.updater && (
            <Button
              type="button"
              className="secondary-button accent-border-button"
              disabled={loading || !!working || blocked}
              onClick={() => void update(installed)}
            >
              <RefreshCw size={15} aria-hidden="true" className={updating ? 'spin' : undefined} />
              {t('addons.system.update', { runtime: title })}
            </Button>
          )}
        </span>
      )}
      {installed.updater && updating && (
        <OperationProgress
          className="addons-progress"
          label={t('addons.system.updating', { runtime: title })}
          detail={download ? t('starter.phase.downloading') : undefined}
          {...download}
        />
      )}
    </Notice>
  );
}
