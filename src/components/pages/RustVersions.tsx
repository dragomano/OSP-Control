import {
  BookOpen,
  Download,
  ExternalLink,
  FolderOpen,
  RefreshCw,
  RotateCcw,
  Star,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  askConfirm,
  changeRustAddon,
  type DownloadProgress,
  getRustAddon,
  getRustReleases,
  openInBrowser,
  openRustAddon,
  type RustAction,
  type RustAddon,
  type RustReleases,
} from '../../ospanel';
import type { Notify } from '../shared';
import {
  Actions,
  Aura,
  Badge,
  Button,
  EmptyState,
  Input,
  Notice,
  OperationProgress,
  Panel,
  PathText,
} from '../ui';
import { AvailableVersion, InstalledVersion, VersionTableHeader } from './VersionTable';

export const RUSTUP_URL = 'https://rustup.rs/';
const BUILD_TOOLS_URL = 'https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio';
const channelPattern = String.raw`stable|beta|nightly|[0-9]+\.[0-9]+\.[0-9]+`;

export function useRustAddon(
  enabled: boolean,
  blocked: boolean,
  notify: Notify,
  onChange: () => Promise<unknown>,
) {
  const { t } = useI18n();
  const [inventory, setInventory] = useState<RustAddon | null>(null);
  const [releases, setReleases] = useState<RustReleases>({});
  const [catalogError, setCatalogError] = useState<unknown>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<RustAction | null>(null);
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const pending = useRef(false);

  const load = useCallback(async () => {
    try {
      const next = await getRustAddon();
      setInventory(next);
      setError(null);
      return next;
    } catch (error) {
      setInventory(null);
      setError(error);
    }
  }, []);

  const loadReleases = useCallback(async (ready: boolean) => {
    try {
      setReleases(ready ? await getRustReleases() : {});
      setCatalogError(null);
    } catch (error) {
      setReleases({});
      setCatalogError(error);
    }
  }, []);

  const reload = useCallback(async () => {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    try {
      const next = await load();
      await loadReleases(Boolean(next?.ready));
    } finally {
      setLoading(false);
      pending.current = false;
    }
  }, [load, loadReleases]);

  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);

  async function run(action: RustAction, toolchain = '') {
    if (!inventory || pending.current || blocked) return;
    pending.current = true;
    try {
      const changesSource =
        action === 'primarySystem' ||
        action === 'clearSystemPrimary' ||
        (action === 'primary' && inventory.systemPrimary);
      if (
        changesSource &&
        !(await askConfirm(
          t(
            action === 'primarySystem'
              ? 'addons.system.confirmAddonPrimary'
              : 'addons.system.confirmAddonRestore',
            {
              runtime: t('addons.rust.title'),
            },
          ),
          t('common.confirmTitle'),
        ))
      )
        return;
      if (
        action === 'remove' &&
        !(await askConfirm(t('addons.rust.confirmRemove', { toolchain }), t('common.confirmTitle')))
      ) {
        return;
      }
      setWorking(action);
      setDownload(null);
      const next = await changeRustAddon(action, toolchain, setDownload);
      setInventory(next);
      await onChange();
      notify(t(action === 'updateSystem' ? 'addons.rust.systemUpdated' : 'addons.rust.done'));
      if (!changesSource && action !== 'updateSystem') await loadReleases(next.ready);
    } catch (error) {
      notify(errorText(t, error, 'err.rustOperation'));
      await load();
    } finally {
      setWorking(null);
      pending.current = false;
    }
  }

  async function open(target: string | boolean) {
    try {
      if (typeof target === 'string') await openInBrowser(target);
      else await openRustAddon(target);
    } catch (error) {
      notify(errorText(t, error, 'err.rustOperation'));
    }
  }

  return { inventory, releases, error, catalogError, loading, working, download, reload, run, open, blocked };
}

export function RustVersions({ state }: { state: ReturnType<typeof useRustAddon> }) {
  const { t } = useI18n();
  const [channel, setChannel] = useState('stable');
  const { inventory, releases, error, catalogError, loading, working, download, run, open, blocked } = state;
  const busy = loading || !!working;
  const disabled = busy || blocked;
  const updatingSystem = working === 'updateSystem';
  const changingSystemPrimary = working === 'primarySystem' || working === 'clearSystemPrimary';
  const progress = working && (
    <OperationProgress
      className="addons-progress"
      label={t(`addons.rust.progress.${changingSystemPrimary ? 'primary' : working}`)}
      detail={download ? t('starter.phase.downloading') : undefined}
      {...download}
    />
  );

  if (!inventory) {
    return error != null ? (
      <Notice className="notice" role="alert">
        {errorText(t, error, 'err.rustOperation')}
      </Notice>
    ) : (
      <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
    );
  }

  return (
    <>
      {(inventory.system || inventory.systemPrimary) && (
        <Notice
          className="notice rust-tools-notice system-runtime"
          role="group"
          aria-label={t('addons.rust.system')}
        >
          <div>
            <div className="system-runtime-name">
              <b>
                {t('addons.rust.system')}
                {inventory.system && (
                  <>
                    {' '}
                    · <code>{inventory.system.version}</code>
                  </>
                )}
              </b>
              {inventory.systemPrimary && <Badge>{t('addons.primaryBadge')}</Badge>}
            </div>
            {inventory.system && !inventory.system.canUpdate && (
              <span>{t('addons.rust.systemUnmanaged')}</span>
            )}
          </div>
          <span className="system-runtime-actions">
            {(inventory.systemPrimary || inventory.system?.canMakePrimary) && (
              <Button
                type="button"
                className="secondary-button accent-border-button"
                disabled={disabled}
                onClick={() =>
                  void run(
                    inventory.systemPrimary ? 'clearSystemPrimary' : 'primarySystem',
                    inventory.system?.version,
                  )
                }
              >
                {inventory.systemPrimary ? (
                  <RotateCcw size={15} aria-hidden="true" />
                ) : (
                  <Star size={15} aria-hidden="true" />
                )}
                {t(inventory.systemPrimary ? 'addons.action.clearPrimary' : 'addons.action.primary')}
              </Button>
            )}
            {inventory.system?.canUpdate && (
              <Button
                type="button"
                className="secondary-button accent-border-button"
                disabled={disabled}
                onClick={() => void run('updateSystem')}
              >
                <RefreshCw size={15} aria-hidden="true" />
                {t('addons.rust.updateSystem')}
              </Button>
            )}
          </span>
          {(updatingSystem || changingSystemPrimary) && progress}
        </Notice>
      )}
      {!inventory.buildTools && (
        <Notice className="notice rust-tools-notice">
          <div>
            <b>{t('addons.rust.buildTools')}</b>
            <span>{t('addons.rust.buildToolsDescription')}</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            className="secondary-button"
            onClick={() => void open(BUILD_TOOLS_URL)}
          >
            <ExternalLink size={15} aria-hidden="true" />
            {t('addons.rust.buildToolsLink')}
          </Button>
        </Notice>
      )}
      {catalogError != null && (
        <Notice className="notice" role="alert">
          {errorText(t, catalogError, 'err.rustCatalog')}
        </Notice>
      )}
      <Panel className="service-list addons-panel" aria-busy={loading && !working}>
        <h2>{t('addons.rust.versions')}</h2>
        {!updatingSystem && !changingSystemPrimary && progress}
        {inventory.ready ? (
          <>
            <form
              className="rust-controls"
              onSubmit={(event) => {
                event.preventDefault();
                void run('install', channel);
              }}
            >
              <div className="rust-channel">
                <label htmlFor="rust-channel">{t('addons.rust.channel')}</label>
                <Input
                  id="rust-channel"
                  aria-describedby="rust-channel-hint"
                  value={channel}
                  onChange={(event) => setChannel(event.currentTarget.value.trim())}
                  pattern={channelPattern}
                  maxLength={30}
                  required
                  disabled={disabled}
                />
                <small id="rust-channel-hint">{t('addons.rust.channelHint')}</small>
              </div>
              <Button type="submit" variant="primary" className="primary-button" disabled={disabled}>
                <Download size={15} aria-hidden="true" />
                {t('addons.action.install')}
              </Button>
              <Button
                type="button"
                className="secondary-button accent-border-button"
                disabled={disabled}
                onClick={() => void run('update')}
              >
                <RefreshCw size={15} aria-hidden="true" />
                {t('addons.rust.update')}
              </Button>
            </form>
            <VersionTableHeader />
            <ul className="node-versions" aria-label={t('addons.rust.versions')}>
              {inventory.installed.map((name) => {
                const primary = name === inventory.primary;
                const [branch, host] = name.split(/-(?=(?:x86_64|i686|aarch64)-pc-windows-msvc$)/);
                const primaryLabel = t('addons.action.primary');
                const removeLabel = t('addons.action.remove');
                return (
                  <li className="node-version-grid rust-version" key={name}>
                    <div>
                      <code>{branch}</code>
                      {host && <small>{host}</small>}
                    </div>
                    <InstalledVersion
                      version={inventory.toolchainVersions[name]}
                      primary={primary && !inventory.systemPrimary}
                    />
                    <AvailableVersion version={releases[name]?.version} update={releases[name]?.update} />
                    <Actions className="row-actions node-version-actions">
                      {(!primary || inventory.systemPrimary) && (
                        <Button
                          type="button"
                          className="secondary-button accent-border-button"
                          aria-label={`${primaryLabel} ${name}`}
                          disabled={disabled}
                          onClick={() => void run('primary', name)}
                        >
                          <Star size={15} aria-hidden="true" />
                          <span>{primaryLabel}</span>
                        </Button>
                      )}
                      <Aura variant="dual" tone="error">
                        <Button
                          type="button"
                          className="secondary-button"
                          aria-label={`${removeLabel} ${name}`}
                          title={primary ? t('addons.rust.primaryProtected') : undefined}
                          disabled={disabled || primary}
                          onClick={() => void run('remove', name)}
                        >
                          <Trash2 size={15} aria-hidden="true" />
                          <span>{removeLabel}</span>
                        </Button>
                      </Aura>
                    </Actions>
                  </li>
                );
              })}
            </ul>
            {inventory.installed.length === 0 && (
              <EmptyState className="empty-note">{t('addons.noVersions')}</EmptyState>
            )}
          </>
        ) : (
          <div className="rust-controls">
            <Button
              type="button"
              variant="primary"
              className="primary-button"
              disabled={disabled}
              onClick={() => void run('bootstrap')}
            >
              <Download size={15} aria-hidden="true" />
              {t(inventory.system ? 'addons.rust.installPortable' : 'addons.rust.install')}
            </Button>
          </div>
        )}
      </Panel>
      {inventory.ready && !inventory.systemPrimary && (
        <p className="rust-activation">
          <PathText text={t('addons.rust.activation')} />
        </p>
      )}
      <Actions className="rust-actions">
        {(inventory.ready || inventory.systemPrimary) && (
          <>
            <Button
              type="button"
              className="secondary-button"
              disabled={busy}
              onClick={() => void open(true)}
            >
              <Terminal size={15} aria-hidden="true" />
              {t('addons.rust.terminal')}
            </Button>
            <Button type="button" className="secondary-button" onClick={() => void open(false)}>
              <FolderOpen size={15} aria-hidden="true" />
              {t('common.openFolder')}
            </Button>
          </>
        )}
        <Button type="button" className="secondary-button" onClick={() => void open(RUSTUP_URL)}>
          <BookOpen size={15} aria-hidden="true" />
          {t('addons.rust.documentation')}
        </Button>
      </Actions>
    </>
  );
}
