import type { ReactNode } from 'react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Button, OperationProgress } from './components/ui';
import { errorText, useI18n } from './i18n';
import {
  askConfirm,
  checkModuleUpdates,
  installModuleUpdate,
  installPhpModule,
  isDesktopApp,
  type ModuleUpdate,
  type ModuleUpdateProgress,
  recoverModuleUpdate,
} from './ospanel';
import { settingsStorage } from './settingsStorage';

type UpdateContext = {
  updates: ModuleUpdate[];
  checking: boolean;
  busy: boolean;
  active: Record<string, ModuleUpdateProgress>;
  versions: Record<string, string>;
  results: Record<string, string>;
  message: string;
  check: (force?: boolean) => Promise<void>;
  install: (name: string, recover?: boolean) => Promise<void>;
  installMissing: (name: string) => Promise<void>;
  reset: () => void;
  forgetModule: (name: string) => void;
};
const Context = createContext<UpdateContext>({
  updates: [],
  checking: false,
  busy: false,
  active: {},
  versions: {},
  results: {},
  message: '',
  check: async () => {},
  install: async () => {},
  installMissing: async () => {},
  reset: () => {},
  forgetModule: () => {},
});
export const useModuleUpdates = () => useContext(Context);

export function ModuleUpdatesProvider({
  children,
  refresh,
  blocked,
  onBusy,
  startupReady = true,
}: {
  children: ReactNode;
  refresh: () => Promise<boolean>;
  blocked: boolean;
  onBusy: (busy: boolean) => void;
  startupReady?: boolean;
}) {
  const { t } = useI18n();
  const [updates, setUpdates] = useState<ModuleUpdate[]>([]);
  const [checking, setChecking] = useState(false);
  const [active, setActive] = useState<Record<string, ModuleUpdateProgress>>({});
  const [versions, setVersions] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, string>>({});
  const [message, setMessage] = useState('');
  const locks = useRef(new Set<string>());
  const confirming = useRef(new Set<string>());
  const checkLock = useRef(false);
  const startupChecked = useRef(false);
  const generation = useRef(0);
  const forgetModule = useCallback((module: string) => {
    generation.current++;
    const withoutModule = (records: Record<string, string>) =>
      Object.fromEntries(Object.entries(records).filter(([name]) => name !== module));
    setUpdates((previous) => previous.filter(({ name }) => name !== module));
    setVersions(withoutModule);
    setResults(withoutModule);
  }, []);
  const reset = useCallback(() => {
    if (locks.current.size > 0) return;
    generation.current++;
    setUpdates([]);
    setVersions({});
    setResults({});
    setMessage('');
  }, []);
  const check = useCallback(
    async (force = true) => {
      if (checkLock.current || locks.current.size > 0) return;
      checkLock.current = true;
      setChecking(true);
      setMessage('');
      setResults({});
      const request = ++generation.current;
      try {
        const result = await checkModuleUpdates(force);
        if (request === generation.current) {
          setUpdates(result);
          setVersions((current) => ({
            ...current,
            ...Object.fromEntries(
              result.filter(({ installed }) => installed).map(({ name, installed }) => [name, installed]),
            ),
          }));
        }
      } catch (error) {
        if (request === generation.current) setMessage(errorText(t, error, 'updates.failed'));
      } finally {
        checkLock.current = false;
        setChecking(false);
      }
    },
    [t],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: startup check waits for the panel, not language changes
  useEffect(() => {
    if (!startupReady || startupChecked.current) return;
    startupChecked.current = true;
    if (
      settingsStorage.getItem('ospanel.checkServiceUpdates') !== '1' ||
      (!isDesktopApp() && import.meta.env.VITE_UI_WORKSHOP !== '1')
    )
      return;
    void check(false);
  }, [startupReady]);
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const run = async (name: string, action: 'update' | 'recover' | 'install') => {
    if (locks.current.has(name) || confirming.current.has(name) || blockedRef.current || checkLock.current)
      return;
    const fresh = action === 'install';
    const recover = action === 'recover';
    const update = updates.find((item) => item.name === name);
    const web = ['Apache', 'Nginx', 'Caddy'];
    if (web.includes(name) && [...locks.current].some((name) => web.includes(name))) return;
    if (
      !fresh &&
      (!update ||
        (recover
          ? !update.recovery
          : !update.available || !update.expected || update.error || update.recovery))
    )
      return;
    const path = settingsStorage.getItem('ospanel.path');
    const warn = action === 'update' && update?.requiresConfirmation === true;
    if (warn && update) {
      const request = generation.current;
      confirming.current.add(name);
      try {
        const accepted = await askConfirm(
          t('updates.pocketbaseConfirm', { installed: update.installed, available: update.available ?? '' }),
          t('updates.pocketbaseConfirmTitle'),
        );
        if (
          !accepted ||
          blockedRef.current ||
          request !== generation.current ||
          settingsStorage.getItem('ospanel.path') !== path
        )
          return;
      } finally {
        confirming.current.delete(name);
      }
    }
    locks.current.add(name);
    if (locks.current.size === 1) onBusy(true);
    setActive((current) => ({ ...current, [name]: { phase: 'preparing' } }));
    setResults((current) => ({ ...current, [name]: '' }));
    let running = true;
    const onProgress = (progress: ModuleUpdateProgress) => {
      if (!running) return;
      setActive((current) => ({ ...current, [name]: progress }));
      const { actualVersion, declaredVersion, phase } = progress;
      if (actualVersion && declaredVersion) {
        setUpdates((current) =>
          current.map((item) => (item.name === name ? { ...item, available: actualVersion } : item)),
        );
        setResults((current) => ({
          ...current,
          [name]: t('updates.versionAdjusted', { declared: declaredVersion, actual: actualVersion }),
        }));
      }
      if (['backup', 'verify', 'rollback'].includes(phase)) void refresh().catch(() => {});
    };
    try {
      let version: string;
      if (fresh) {
        version = await installPhpModule(name, path, onProgress);
      } else if (recover) {
        version = await recoverModuleUpdate(name, path);
      } else {
        version = await installModuleUpdate(
          name,
          update?.expected ?? '',
          path,
          onProgress,
          warn ? update?.installed : undefined,
        );
      }
      // Keep the verified build version, including revisions that the module metadata may omit.
      setVersions((current) => ({ ...current, [name]: version }));
      setUpdates((current) =>
        current.map((item) =>
          item.name === name
            ? {
                ...item,
                installed: version,
                available: recover && version !== item.available ? item.available : null,
                expected: recover && version !== item.available ? item.expected : null,
                error: null,
                errorParams: undefined,
                recovery: false,
                resume: false,
              }
            : item,
        ),
      );
      setResults((current) => ({
        ...current,
        [name]: t(
          fresh
            ? 'services.phpInstalled'
            : recover
              ? 'updates.recovered'
              : name === 'Caddy'
                ? 'updates.doneVersion'
                : 'updates.done',
          {
            name,
            version,
          },
        ),
      }));
    } catch (error) {
      setResults((current) => ({ ...current, [name]: errorText(t, error, 'updates.failed') }));
      if (
        !fresh &&
        error instanceof Error &&
        ['err.updateRollback', 'err.updateRecovery', 'err.updateDatabaseVerify'].includes(error.message)
      ) {
        setUpdates((current) =>
          current.map((item) =>
            item.name === name
              ? {
                  ...item,
                  recovery: true,
                  resume: item.resume || error.message === 'err.updateDatabaseVerify',
                }
              : item,
          ),
        );
      }
    } finally {
      running = false;
      locks.current.delete(name);
      setActive((current) => {
        const next = { ...current };
        delete next[name];
        return next;
      });
      if (locks.current.size === 0) onBusy(false);
      await refresh().catch(() => false);
    }
  };
  return (
    <Context.Provider
      value={{
        updates,
        checking,
        busy: Object.keys(active).length > 0,
        active,
        versions,
        results,
        message,
        check,
        install: (name, recover) => run(name, recover ? 'recover' : 'update'),
        installMissing: (name) => run(name, 'install'),
        reset,
        forgetModule,
      }}
    >
      {children}
    </Context.Provider>
  );
}

export function ModuleUpdateAction({ name, disabled = false }: { name: string; disabled?: boolean }) {
  const { t } = useI18n();
  const { updates, active, results, checking, install } = useModuleUpdates();
  const update = updates.find((item) => item.name === name);
  const progress = active[name];
  const phaseText = progress ? t(`updates.phase.${progress.phase}`) : '';
  const result = results[name];
  const failure =
    update?.error && update.error !== 'err.phpUnsupported'
      ? errorText(t, Object.assign(new Error(update.error), { params: update.errorParams }), 'updates.failed')
      : '';
  const web = ['Apache', 'Nginx', 'Caddy'];
  const webBusy = web.includes(name) && Object.keys(active).some((name) => web.includes(name));
  if (!progress && !result && !update?.recovery && !failure && !update?.available) return null;
  return (
    <div className="module-update-action">
      {progress ? (
        <OperationProgress label={phaseText} detail={result} {...progress} />
      ) : update?.recovery ? (
        <>
          <span role={result ? 'status' : undefined}>
            {result || t(update.resume ? 'updates.databaseRestartPending' : 'updates.interrupted')}
          </span>
          <Button
            type="button"
            className="secondary-button"
            disabled={disabled || checking || webBusy}
            onClick={() => void install(name, true)}
          >
            {t(update.resume ? 'updates.databaseRestart' : 'updates.recover')}
          </Button>
        </>
      ) : update?.available && !update.error ? (
        <>
          <span role={result ? 'status' : undefined}>
            {result || t('updates.available', { version: update.available })}
          </span>
          <Button
            type="button"
            className="secondary-button"
            disabled={disabled || checking || webBusy || !update.expected}
            onClick={() => void install(name)}
          >
            {t('updates.install')}
          </Button>
        </>
      ) : (
        <span role="status">{result || failure}</span>
      )}
    </div>
  );
}

export function ModuleUpdateToolbar() {
  const { t } = useI18n();
  const { check, checking, busy, message } = useModuleUpdates();
  return (
    <div id="updates.title" className="notice module-update-toolbar" tabIndex={-1}>
      <div>
        <b>{t('updates.title')}</b>
        <span>{t('updates.description')}</span>
        {message && <span role="status">{message}</span>}
      </div>
      <Button
        type="button"
        className="secondary-button"
        disabled={checking || busy}
        onClick={() => void check()}
      >
        {t(checking ? 'updates.checking' : 'updates.check')}
      </Button>
    </div>
  );
}
