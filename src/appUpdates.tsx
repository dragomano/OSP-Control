import {
  Button,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPanel,
  FormRow,
  NoticeText,
  OperationProgress,
  PathText,
  Toggle,
} from './components/ui';
import { settingsStorage } from './settingsStorage';
import './appUpdates.css';
import { Download, RefreshCw, X } from 'lucide-react';
import {
  createContext,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { APP_VERSION } from './brand';
import { formatSize, useDismiss } from './components/shared';
import { CornerNotice } from './components/widgets/CornerNotice';
import { errorText, useI18n } from './i18n';
import {
  type AppUpdate,
  type AppUpdateProgress,
  appUpdateStartup,
  checkAppUpdate,
  installAppUpdate,
  isDesktopApp,
} from './ospanel';

// Load the Markdown and GFM parsers only when a release description is displayed.
const ReleaseNotes = lazy(() =>
  import('./components/widgets/ReleaseNotes').then((module) => ({ default: module.ReleaseNotes })),
);

const Context = createContext<{ open: () => void; onAutomaticCheckEnabled?: () => void }>({ open: () => {} });
export const useAppUpdates = () => useContext(Context);

export function AppUpdatesProvider({
  children,
  cornerNotices,
  blocked,
  onBusy,
  onAutomaticCheckEnabled,
}: {
  children: ReactNode;
  cornerNotices?: ReactNode;
  blocked: boolean;
  onBusy: (busy: boolean) => void;
  onAutomaticCheckEnabled?: () => void;
}) {
  const { t } = useI18n();
  const [update, setUpdate] = useState<AppUpdate | null>(null);
  const [visible, setVisible] = useState(false);
  const [notice, setNotice] = useState(false);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState(false);
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<AppUpdateProgress | null>(null);
  const lock = useRef(false);
  const blockedRef = useRef(blocked);
  blockedRef.current = blocked;
  const check = useCallback(
    async (manual = true) => {
      if (lock.current) return;
      lock.current = true;
      setChecking(true);
      setMessage('');
      try {
        const next = await checkAppUpdate();
        setUpdate(next);
        setChecked(true);
        setNotice(Boolean(next));
      } catch (error) {
        if (manual) setMessage(errorText(t, error, 'appUpdates.failed'));
      } finally {
        lock.current = false;
        setChecking(false);
      }
    },
    [t],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: startup work runs once, not on language changes
  useEffect(() => {
    if (!isDesktopApp()) return;
    let mounted = true;
    void appUpdateStartup()
      .then(async (result) => {
        if (!result && settingsStorage.getItem('ospanel.checkAppUpdates') === '1') void check(false);
        if (mounted && result) {
          setMessage(t(`appUpdates.${result}`));
          setVisible(true);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);
  const install = async () => {
    if (!update || lock.current || blockedRef.current) return;
    lock.current = true;
    setBusy(true);
    onBusy(true);
    setMessage('');
    setProgress({ phase: 'prepare', received: 0, total: update.size });
    try {
      await installAppUpdate(update.version, setProgress);
      // The native command exits the application after a confirmed handoff, never a simulated success.
    } catch (error) {
      if (error instanceof Error && error.message === 'err.appUpdateChanged') {
        setUpdate(null);
        setChecked(false);
        setNotice(false);
      }
      setMessage(errorText(t, error, 'appUpdates.failed'));
    } finally {
      lock.current = false;
      setBusy(false);
      onBusy(false);
      setProgress(null);
    }
  };
  const open = () => {
    setVisible(true);
    setNotice(false);
    if (!checked && !message) void check();
  };
  return (
    <Context.Provider value={{ open, onAutomaticCheckEnabled }}>
      {children}
      <div className="corner-notices">
        {notice && update && !visible && (
          <CornerNotice
            icon={<Download size={20} />}
            title={t('appUpdates.available', { version: update.version })}
            description={t('appUpdates.notice')}
            action={
              <Button type="button" className="secondary-button" onClick={open}>
                {t('appUpdates.details')}
              </Button>
            }
            onClose={() => setNotice(false)}
          />
        )}
        {cornerNotices}
      </div>
      {visible && (
        <UpdateDialog
          update={update}
          busy={busy}
          checking={checking}
          checked={checked}
          blocked={blocked}
          message={message}
          progress={progress}
          onClose={() => setVisible(false)}
          onCheck={() => void check()}
          onInstall={() => void install()}
          onLinkError={(error) => setMessage(errorText(t, error, 'projects.toastOpenFailed'))}
        />
      )}
    </Context.Provider>
  );
}

function UpdateDialog({
  update,
  busy,
  checking,
  checked,
  blocked,
  message,
  progress,
  onClose,
  onCheck,
  onInstall,
  onLinkError,
}: {
  update: AppUpdate | null;
  busy: boolean;
  checking: boolean;
  checked: boolean;
  blocked: boolean;
  message: string;
  progress: AppUpdateProgress | null;
  onClose: () => void;
  onCheck: () => void;
  onInstall: () => void;
  onLinkError: (error: unknown) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, onClose, !busy);
  useEffect(() => {
    const previous = document.activeElement;
    ref.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  const download = progress?.phase === 'download' ? progress : null;
  return (
    <DialogOverlay className="modal-overlay">
      <DialogPanel
        className="modal-window app-update-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t('appUpdates.title')}
        ref={ref}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key !== 'Tab') return;
          const nodes = ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]');
          if (!nodes?.length) {
            event.preventDefault();
            return;
          }
          const first = nodes[0];
          const last = nodes[nodes.length - 1];
          if (
            event.shiftKey &&
            (document.activeElement === first || document.activeElement === ref.current)
          ) {
            event.preventDefault();
            last.focus();
          } else if (
            !event.shiftKey &&
            (document.activeElement === last || document.activeElement === ref.current)
          ) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <DialogHeader className="modal-head">
          <div>
            <span className="eyebrow">OSP Control</span>
            <h3 className="modal-title">{t('appUpdates.title')}</h3>
          </div>
          <Button
            type="button"
            variant="ghost"
            square
            className="icon-button"
            disabled={busy}
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={18} />
          </Button>
        </DialogHeader>
        <div className="app-update-versions">
          <span>
            {t('appUpdates.installed')}
            <b>v{APP_VERSION}</b>
          </span>
          <span>
            {t('appUpdates.newVersion')}
            <b>{update ? `v${update.version}` : '—'}</b>
          </span>
        </div>
        {update ? (
          <>
            <p className="modal-hint">{t('appUpdates.archive', { size: formatSize(update.size) })}</p>
            <h4>{t('appUpdates.notes')}</h4>
            <div className="app-update-notes">
              {update.notes.trim() ? (
                <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
                  <ReleaseNotes notes={update.notes} onLinkError={onLinkError} />
                </Suspense>
              ) : (
                t('appUpdates.noNotes')
              )}
            </div>
            <p className="modal-hint">
              <PathText text={t('appUpdates.preserve')} />
            </p>
          </>
        ) : (
          <p className="modal-hint">{t(checked ? 'appUpdates.current' : 'appUpdates.checkHint')}</p>
        )}
        {busy && (
          <OperationProgress
            label={t(
              !progress || progress.phase === 'prepare'
                ? 'updates.phase.preparing'
                : `appUpdates.phase.${progress.phase}`,
            )}
            ariaLabel={download ? t('appUpdates.progress') : undefined}
            detail={
              download?.total ? `${formatSize(download.received)} / ${formatSize(download.total)}` : undefined
            }
            {...download}
          />
        )}
        {message && (
          <NoticeText className="notice" role="alert">
            {message}
          </NoticeText>
        )}
        {blocked && !busy && (
          <p className="modal-hint" role="status">
            {t('appUpdates.blocked')}
          </p>
        )}
        <DialogFooter className="modal-foot">
          {update ? (
            <Button
              type="button"
              variant="primary"
              className="primary-button"
              disabled={busy || checking || blocked}
              onClick={onInstall}
            >
              <Download size={14} />
              {t('appUpdates.install')}
            </Button>
          ) : (
            <Button type="button" className="secondary-button" disabled={checking || busy} onClick={onCheck}>
              <RefreshCw size={14} />
              {t(checking ? 'common.checking' : 'appUpdates.check')}
            </Button>
          )}
        </DialogFooter>
      </DialogPanel>
    </DialogOverlay>
  );
}

export function AppUpdateButton() {
  const { t } = useI18n();
  const { open } = useAppUpdates();
  return (
    <Button
      variant="ghost"
      square
      type="button"
      className="icon-button brand-update"
      aria-label={t('appUpdates.check')}
      title={t('appUpdates.check')}
      onClick={open}
    >
      <RefreshCw size={16} />
    </Button>
  );
}

export function AppUpdateSettings() {
  const { t } = useI18n();
  const { onAutomaticCheckEnabled } = useAppUpdates();
  const [automatic, setAutomatic] = useState(
    () => settingsStorage.getItem('ospanel.checkAppUpdates') === '1',
  );
  return (
    <FormRow className="setting-block">
      <div>
        <h3>{t('appUpdates.startup')}</h3>
        <p>{t('appUpdates.startupHint')}</p>
      </div>
      <Toggle
        checked={automatic}
        type="button"
        className={`large-toggle ${automatic ? 'on' : ''}`}
        aria-label={t('appUpdates.startup')}
        aria-pressed={automatic}
        onClick={() => {
          const next = !automatic;
          setAutomatic(next);
          settingsStorage.setItem('ospanel.checkAppUpdates', next ? '1' : '0');
          if (next) onAutomaticCheckEnabled?.();
        }}
      >
        <span />
      </Toggle>
    </FormRow>
  );
}
