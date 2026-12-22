import { Monitor, RotateCcw } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  type ConsoleRuntime,
  type ConsoleRuntimeId,
  getConsoleRuntime,
  setConsoleRuntime,
} from '../../ospanel';
import type { Notify } from '../shared';
import { Button, Notice } from '../ui';

export function useConsoleRuntime(runtime: ConsoleRuntimeId | null, blocked: boolean, notify: Notify) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<{
    runtime: ConsoleRuntimeId;
    state: ConsoleRuntime | null;
    error?: unknown;
  } | null>(null);
  const [working, setWorking] = useState(false);
  const pending = useRef(false);
  const revision = useRef(0);
  const state = snapshot?.runtime === runtime ? snapshot.state : null;
  const error = snapshot?.runtime === runtime ? snapshot.error : null;

  const reload = useCallback(async () => {
    if (!runtime || pending.current) return;
    const current = ++revision.current;
    try {
      const state = await getConsoleRuntime(runtime);
      if (current === revision.current) setSnapshot({ runtime, state });
    } catch (error) {
      if (current === revision.current) setSnapshot({ runtime, state: null, error });
    }
  }, [runtime]);

  useEffect(() => {
    if (!blocked && !working) void reload();
    return () => {
      revision.current++;
    };
  }, [blocked, reload, working]);

  async function change(version: string | null) {
    if (!runtime || !state || blocked || pending.current) return;
    pending.current = true;
    revision.current++;
    setWorking(true);
    try {
      const state = await setConsoleRuntime(runtime, version);
      setSnapshot({ runtime, state });
      notify(t(state.conflict ? 'consolePhp.conflictTitle' : 'addons.console.changed'));
    } catch (error) {
      notify(errorText(t, error, 'err.windowsPath'));
    } finally {
      pending.current = false;
      setWorking(false);
    }
  }

  return { state, error, working, disabled: blocked || working, reload, change };
}

export const ConsoleRuntimeContext = createContext<ReturnType<typeof useConsoleRuntime> | null>(null);

export function ConsoleRuntimeAction({ version }: { version: string }) {
  const { t } = useI18n();
  const consoleRuntime = useContext(ConsoleRuntimeContext);
  if (!consoleRuntime?.state) return null;
  const selected = consoleRuntime.state.selected === version;
  const Icon = selected ? RotateCcw : Monitor;
  const label = t(selected ? 'addons.console.clear' : 'addons.console.select');
  return (
    <Button
      type="button"
      className="secondary-button"
      aria-label={`${label} ${version}`}
      disabled={consoleRuntime.disabled}
      onClick={() => void consoleRuntime.change(selected ? null : version)}
    >
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
    </Button>
  );
}

export function ConsoleRuntimeNotice() {
  const { t } = useI18n();
  const consoleRuntime = useContext(ConsoleRuntimeContext);
  if (!consoleRuntime) return null;
  const { state, error, disabled, change } = consoleRuntime;
  if (error != null) {
    return (
      <Notice className="notice" role="alert">
        {errorText(t, error, 'err.windowsPath')}
      </Notice>
    );
  }
  if (!state?.configured || (state.selected && !state.conflict)) return null;
  return (
    <Notice className="notice rust-tools-notice">
      <div>
        <b>{t(state.conflict ? 'consolePhp.conflictTitle' : 'addons.console.unavailable')}</b>
        {state.conflict && <span>{t('consolePhp.externalConflict', { path: state.conflict })}</span>}
      </div>
      {!state.selected && (
        <Button
          type="button"
          className="secondary-button"
          disabled={disabled}
          onClick={() => void change(null)}
        >
          <RotateCcw size={15} aria-hidden="true" />
          {t('addons.console.clear')}
        </Button>
      )}
    </Notice>
  );
}
