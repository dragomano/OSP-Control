import { LoaderCircle, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  checkPhpComponentUpdate,
  listPhpComponents,
  type PhpComponent,
  type PhpComponents,
  type PhpComponentUpdateProgress,
  updatePhpComponent,
} from '../../ospanel';
import { Button, ErrorNotice, Notice, OperationProgress } from '../ui';
import './phpComponents.css';

const names: Record<PhpComponent, string> = {
  composer: 'Composer',
  xdebug: 'Xdebug',
  imagick: 'Imagick',
  apcu: 'APCu',
  pcov: 'PCOV',
};
type UpdateCheck = { status: 'done'; available: string | null } | { status: 'failed'; error: unknown };

export function PhpComponentsDialog({
  name,
  onClose,
  onUpdateFinished,
}: {
  name: string;
  onClose: () => void;
  onUpdateFinished?: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<PhpComponents | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [checks, setChecks] = useState<Partial<Record<PhpComponent, UpdateCheck>>>({});
  const [updating, setUpdating] = useState<PhpComponent | null>(null);
  const [progress, setProgress] = useState<PhpComponentUpdateProgress>({ phase: 'preparing' });
  const [result, setResult] = useState<{ id: PhpComponent; version: string | null; install: boolean } | null>(
    null,
  );
  const [updateError, setUpdateError] = useState<unknown>(null);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  const check = useCallback(
    async (id: PhpComponent, profile: string) => {
      setChecks((previous) => ({ ...previous, [id]: undefined }));
      try {
        const available = await checkPhpComponentUpdate(name, id, profile);
        setChecks((previous) => ({ ...previous, [id]: { status: 'done', available } }));
      } catch (error) {
        setChecks((previous) => ({ ...previous, [id]: { status: 'failed', error } }));
      }
    },
    [name],
  );

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const components = await listPhpComponents(name);
      setData(components);
      for (const { id, version, present } of components.items) {
        if (version || !present) void check(id, components.profile);
      }
    } catch (error) {
      setLoadError(error);
    }
  }, [check, name]);

  useEffect(() => {
    void load();
  }, [load]);

  const update = async (id: PhpComponent, install: boolean) => {
    const checked = checks[id];
    if (updating || !data || checked?.status !== 'done' || !checked.available) return;
    setUpdating(id);
    setProgress({ phase: 'preparing' });
    setResult(null);
    setUpdateError(null);
    try {
      const version = await updatePhpComponent(name, id, data.profile, setProgress, install);
      setResult({ id, version, install });
      setChecks((previous) => ({ ...previous, [id]: { status: 'done', available: null } }));
      if (version) {
        setData({
          ...data,
          items: data.items.map((item) => (item.id === id ? { ...item, version, present: true } : item)),
        });
      } else {
        await load();
      }
    } catch (error) {
      setUpdateError(error);
    } finally {
      setUpdating(null);
      onUpdateFinished?.();
    }
  };

  return (
    <dialog
      ref={dialog}
      className="modal-window php-components-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        if (updating) event.preventDefault();
      }}
    >
      <header className="modal-head">
        <h2 className="modal-title" id={titleId}>
          {t('phpComponents.title', { name })}
        </h2>
        <Button
          type="button"
          variant="ghost"
          square
          className="icon-button small"
          aria-label={t('common.close')}
          disabled={Boolean(updating)}
          onClick={() => dialog.current?.close()}
        >
          <X size={16} aria-hidden="true" />
        </Button>
      </header>
      <div className="modal-body" aria-busy={!data && !loadError}>
        {Boolean(loadError) && (
          <div className="php-components-feedback">
            <ErrorNotice>{errorText(t, loadError, 'err.phpComponentLayout')}</ErrorNotice>
            <Button type="button" className="secondary-button" onClick={() => void load()}>
              {t('settings.storageRetry')}
            </Button>
          </div>
        )}
        {!data && !loadError && <p role="status">{t('common.loading')}</p>}
        {data && (
          <ul className="php-components-list">
            {data.items.map(({ id, version, present }) => {
              const checked = checks[id];
              const available = checked?.status === 'done' ? checked.available : null;
              const failed = checked?.status === 'failed';
              let status = t('updates.checking');
              if (failed) status = t('phpComponents.checkFailed');
              else if (available)
                status = t(present ? 'updates.available' : 'phpComponents.available', { version: available });
              else if (checked) status = t(present ? 'updates.current' : 'phpComponents.noBuild');
              return (
                <li key={id} className="php-components-row">
                  <div>
                    <strong>{names[id]}</strong>
                    <span className="php-components-detail">
                      {id === 'composer'
                        ? t('phpComponents.profile', { profile: data.profile })
                        : t('phpComponents.moduleWide')}
                    </span>
                  </div>
                  <div className="php-components-version">
                    <span>{version ?? t(present ? 'common.unknown' : 'phpComponents.missing')}</span>
                    {(version || !present) && (
                      <span
                        className="php-components-detail"
                        title={failed ? errorText(t, checked.error, 'phpComponents.checkFailed') : undefined}
                      >
                        {status}
                      </span>
                    )}
                  </div>
                  {failed ? (
                    <Button
                      type="button"
                      className="secondary-button"
                      disabled={Boolean(updating)}
                      onClick={() => void check(id, data.profile)}
                    >
                      {t('settings.storageRetry')}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      className="primary-button"
                      variant="primary"
                      aria-label={t(present ? 'phpComponents.updateAria' : 'phpComponents.installAria', {
                        name: names[id],
                      })}
                      disabled={Boolean(updating) || !available}
                      onClick={() => void update(id, !present)}
                    >
                      {updating === id && <LoaderCircle size={14} className="spin" aria-hidden="true" />}
                      {t(
                        present
                          ? updating === id
                            ? 'phpComponents.updating'
                            : 'updates.install'
                          : 'services.phpInstall',
                      )}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {!updating && data?.running && <p className="modal-hint">{t('phpComponents.restartHint')}</p>}
        {updating && (
          <OperationProgress
            label={t(
              progress.phase === 'starting'
                ? 'phpComponents.starting'
                : progress.phase === 'install' && !data?.items.find(({ id }) => id === updating)?.present
                  ? 'phpComponents.installing'
                  : `updates.phase.${progress.phase}`,
            )}
            received={progress.received}
            total={progress.total}
          />
        )}
        {Boolean(updateError) && (
          <ErrorNotice>{errorText(t, updateError, 'err.phpComponentProbe')}</ErrorNotice>
        )}
        {result && (
          <div className="php-components-feedback">
            <Notice role="status" className={result.version ? 'php-components-updated' : undefined}>
              {t(
                result.version
                  ? result.install
                    ? 'phpComponents.installed'
                    : 'phpComponents.updated'
                  : result.install
                    ? 'phpComponents.noBuild'
                    : 'phpComponents.noUpdate',
                {
                  name: names[result.id],
                  version: result.version ?? '',
                },
              )}
            </Notice>
            {result.install && result.version && result.id !== 'composer' && (
              <p className="modal-hint">{t('phpComponents.enableHint')}</p>
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
