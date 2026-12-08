import {
  AppWindow,
  ArrowLeft,
  ArrowUpRight,
  Boxes,
  ChevronRight,
  FolderOpen,
  FolderPlus,
  Globe,
  Play,
  Power,
  RotateCw,
  Settings2,
  Square,
  Terminal,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { APP_NAME } from '../brand';
import { statusLabel } from '../components/shared';
import { Button } from '../components/ui';
import { errorText, type Translator } from '../i18n';
import { menuCaption, type OsPanelMenuItem } from '../menu';
import { MenuIcon } from '../menuIcons';
import { displayProjectDomain } from '../projectDomain';
import type { TrayAppAction, TrayAppState } from './bridge';
import './tray.css';

export type TrayWindowAction = 'hide' | 'show' | 'create_project' | 'quit';
export type TrayAction =
  | TrayAppAction
  | { type: 'window'; action: TrayWindowAction }
  | { type: 'program'; id: string };

type Props = {
  state: TrayAppState;
  programs: OsPanelMenuItem[];
  programsError?: string;
  run: (action: TrayAction) => Promise<string | undefined>;
  t: Translator;
};

const MODULE_ACTIONS = [
  { action: 'start', Icon: Play },
  { action: 'stop', Icon: Square },
  { action: 'restart', Icon: RotateCw },
] as const;
const PROJECT_ACTIONS = [
  { action: 'browser', key: 'services.open.browser', Icon: Globe },
  { action: 'folder', key: 'common.openFolder', Icon: FolderOpen },
  { action: 'console', key: 'services.open.console', Icon: Terminal },
  { action: 'settings', key: 'nav.settings', Icon: Settings2 },
] as const;

export function TrayPanel({ state, programs, programsError, run, t }: Props) {
  const [page, setPage] = useState<'root' | 'services' | 'projects'>('root');
  const [confirmRestart, setConfirmRestart] = useState(false);
  const busyRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState('');
  const root = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const servicesButton = useRef<HTMLButtonElement>(null);
  const projectsButton = useRef<HTMLButtonElement>(null);
  const lastPage = useRef<'services' | 'projects' | null>(null);
  const content = useRef<HTMLDivElement>(null);

  const perform = async (action: TrayAction) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setPending(true);
    setFailure('');
    try {
      const error = await run(action);
      if (error) setFailure(error);
    } catch (error) {
      setFailure(errorText(t, error, 'tray.actionFailed'));
    } finally {
      busyRef.current = false;
      setPending(false);
    }
  };
  const openPage = (next: 'services' | 'projects') => {
    lastPage.current = next;
    setConfirmRestart(false);
    setFailure('');
    setPage(next);
  };
  useEffect(() => {
    if (content.current) content.current.scrollTop = 0;
    if (page !== 'root') back.current?.focus();
    else if (lastPage.current === 'services') servicesButton.current?.focus();
    else if (lastPage.current === 'projects') projectsButton.current?.focus();
    else root.current?.focus();
  }, [page]);
  const loading = state.panel === 'loading';
  const online = state.panel === 'online';
  const running = state.services.filter((service) => service.status === 'running').length;
  const blocked = pending || state.busy;

  return (
    <main
      className={`app-shell tray-panel${state.appearance.light ? ' light' : ''}`}
      aria-label={APP_NAME}
      ref={root}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        if (confirmRestart) setConfirmRestart(false);
        else if (page !== 'root') setPage('root');
        else void run({ type: 'window', action: 'hide' }).catch(() => {});
      }}
    >
      <header className="tray-header">
        {page !== 'root' && (
          <Button
            variant="ghost"
            className="tray-button tray-icon-button"
            type="button"
            aria-label={t('tray.back')}
            title={t('tray.back')}
            ref={back}
            onClick={() => setPage('root')}
          >
            <ArrowLeft size={17} aria-hidden="true" />
          </Button>
        )}
        <h1>{page === 'root' ? APP_NAME : t(`nav.${page}`)}</h1>
        <span className="tray-status">
          <span className={`status-dot ${online ? 'running' : 'stopped'}`} aria-hidden="true" />
          {loading ? t('common.loading') : t(`tray.${state.panel}`)}
        </span>
      </header>

      <div className="tray-content" ref={content}>
        {failure && (
          <p className="tray-alert" role="alert">
            {failure}
          </p>
        )}
        {page === 'root' && (
          <>
            <div className="tray-list">
              <Button
                variant="ghost"
                className="tray-button tray-row"
                type="button"
                ref={servicesButton}
                onClick={() => openPage('services')}
              >
                <Boxes size={17} aria-hidden="true" />
                <span>{t('nav.services')}</span>
                {!loading && (
                  <small>
                    {running} / {state.services.length}
                  </small>
                )}
                <ChevronRight size={15} aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                className="tray-button tray-row"
                type="button"
                ref={projectsButton}
                onClick={() => openPage('projects')}
              >
                <FolderOpen size={17} aria-hidden="true" />
                <span>{t('nav.projects')}</span>
                {!loading && <small>{state.projects.length}</small>}
                <ChevronRight size={15} aria-hidden="true" />
              </Button>
            </div>
            <div className="tray-quick">
              <Button
                variant="ghost"
                className="tray-button tray-primary"
                type="button"
                disabled={blocked || !state.installation || state.pendingServices.length > 0}
                onClick={() =>
                  online ? setConfirmRestart(true) : void perform({ type: 'panel', action: 'start' })
                }
              >
                {online ? <RotateCw size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
                {t(online ? 'projects.restartPanel' : 'tray.startPanel')}
              </Button>
              <Button
                variant="ghost"
                className="tray-button"
                type="button"
                disabled={pending}
                onClick={() => void perform({ type: 'window', action: 'create_project' })}
              >
                <FolderPlus size={16} aria-hidden="true" />
                {t('tray.createProject')}
              </Button>
            </div>
            {confirmRestart && (
              <section className="tray-confirm" aria-label={t('projects.restartPanel')}>
                <p>{t('projects.restartPanelConfirm')}</p>
                <div>
                  <Button
                    variant="ghost"
                    className="tray-button"
                    type="button"
                    onClick={() => setConfirmRestart(false)}
                  >
                    {t('common.cancel')}
                  </Button>
                  <Button
                    variant="ghost"
                    className="tray-button tray-primary"
                    type="button"
                    disabled={blocked}
                    onClick={() => {
                      setConfirmRestart(false);
                      void perform({ type: 'panel', action: 'restart' });
                    }}
                  >
                    <RotateCw size={15} aria-hidden="true" />
                    {t('common.restart')}
                  </Button>
                </div>
              </section>
            )}
            {(programs.length > 0 || programsError) && (
              <section className="tray-programs" aria-labelledby="tray-programs">
                <h2 id="tray-programs">{t('tray.programs')}</h2>
                {programsError && (
                  <p className="tray-alert" role="alert">
                    {programsError}
                  </p>
                )}
                <ul className="tray-list">
                  {programs.map((program) => (
                    <li key={program.id}>
                      <Button
                        variant="ghost"
                        className="tray-button tray-row"
                        type="button"
                        disabled={pending}
                        onClick={() => void perform({ type: 'program', id: program.id })}
                      >
                        <span className="tray-program-icon">
                          {program.fields.icon ? (
                            <MenuIcon name={program.fields.icon} />
                          ) : (
                            <AppWindow size={16} aria-hidden="true" />
                          )}
                        </span>
                        <span>{menuCaption(program, t)}</span>
                        <ArrowUpRight size={15} aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
        {page === 'services' && (
          <ul className="tray-list tray-details">
            {state.services.map((service) => {
              const working = state.pendingServices.includes(service.name);
              return (
                <li key={service.name}>
                  <div className="tray-item-label">
                    <strong>{service.name}</strong>
                    <small>
                      <span className={`status-dot ${service.status}`} aria-hidden="true" />
                      {working ? t('services.pendingAction') : statusLabel(service.status, t)}
                    </small>
                  </div>
                  <div className="tray-item-actions">
                    {MODULE_ACTIONS.filter(({ action }) =>
                      service.status === 'running'
                        ? action !== 'start'
                        : service.status === 'stopped'
                          ? action === 'start'
                          : true,
                    ).map(({ action, Icon }) => (
                      <Button
                        variant="ghost"
                        key={action}
                        className="tray-button tray-icon-button"
                        type="button"
                        disabled={blocked || working || !online || service.status === 'unknown'}
                        aria-label={`${t(`common.${action}`)} · ${service.name}`}
                        title={t(`common.${action}`)}
                        onClick={() => void perform({ type: 'module', name: service.name, action })}
                      >
                        <Icon size={16} aria-hidden="true" />
                      </Button>
                    ))}
                  </div>
                </li>
              );
            })}
            {state.services.length === 0 && (
              <li className="tray-empty">{t(loading ? 'common.loading' : 'common.empty')}</li>
            )}
          </ul>
        )}
        {page === 'projects' && (
          <ul className="tray-list tray-details">
            {state.projects.map((project) => {
              const domain = displayProjectDomain(project.domain);
              return (
                <li key={project.domain}>
                  <strong className="tray-item-label">{domain}</strong>
                  <div className="tray-item-actions">
                    {PROJECT_ACTIONS.map(({ action, key, Icon }) => (
                      <Button
                        variant="ghost"
                        key={action}
                        className="tray-button tray-icon-button"
                        type="button"
                        disabled={pending || (action === 'console' && !online)}
                        aria-label={`${t(key)} · ${domain}`}
                        title={t(key)}
                        onClick={() => void perform({ type: 'project', domain: project.domain, action })}
                      >
                        <Icon size={16} aria-hidden="true" />
                      </Button>
                    ))}
                  </div>
                </li>
              );
            })}
            {state.projects.length === 0 && (
              <li className="tray-empty">{t(loading ? 'common.loading' : 'projects.empty')}</li>
            )}
          </ul>
        )}
      </div>

      <footer className="tray-footer">
        <Button
          variant="ghost"
          className="tray-button"
          type="button"
          onClick={() => void run({ type: 'window', action: 'show' }).catch(() => {})}
        >
          <AppWindow size={17} aria-hidden="true" />
          {t('tray.show')}
        </Button>
        <Button
          variant="ghost"
          className="tray-button"
          type="button"
          onClick={() => void run({ type: 'window', action: 'quit' }).catch(() => {})}
        >
          <Power size={17} aria-hidden="true" />
          {t('tray.quit')}
        </Button>
      </footer>
    </main>
  );
}
