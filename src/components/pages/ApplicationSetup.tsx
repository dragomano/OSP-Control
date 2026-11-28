import { Download } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  getProjectStarterModuleStatuses,
  installProjectStarter,
  type LaravelInstalled,
  type LaravelInstallProgress,
  type OsPanelProject,
  type ProjectModuleStatuses,
} from '../../ospanel';
import { modulesNeedingStart } from '../../projectModuleStatus';
import type { StarterInstall } from '../../projectTemplates';
import { starterText } from '../../projectTemplates';
import { stripTerminalColors } from '../shared';
import { Button, NoticeText, SectionPanel } from '../ui';
import { PathText } from '../widgets/PathText';
import './applicationSetup.css';

export function ApplicationSetup({
  project,
  starterId,
  status,
  install,
  disabled,
  dirty,
  onBusyChange,
  onInstalled,
}: {
  project: OsPanelProject;
  starterId: string;
  status: 'pending' | 'installed' | null | undefined;
  install?: StarterInstall;
  disabled: boolean;
  dirty: boolean;
  onBusyChange: (busy: boolean) => void;
  onInstalled: (result: LaravelInstalled) => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const [running, setRunning] = useState(false);
  const [phase, setPhase] = useState<LaravelInstallProgress['phase']>('preparing');
  const [output, setOutput] = useState('');
  const [download, setDownload] = useState<{ received: number; total: number } | null>(null);
  const [error, setError] = useState('');
  const [result, setResult] = useState<LaravelInstalled | null>(null);
  const [moduleStatuses, setModuleStatuses] = useState<ProjectModuleStatuses | null>(null);
  const pending = useRef(false);
  const { domain, path } = project;
  useEffect(() => {
    if (status !== 'pending' || dirty || running || result) return;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void getProjectStarterModuleStatuses({ domain, path }, starterId)
        .then((statuses) => {
          if (current === revision) setModuleStatuses(statuses);
        })
        .catch(() => {
          if (current === revision) setModuleStatuses({});
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      revision++;
      window.removeEventListener('focus', refresh);
    };
  }, [dirty, domain, path, result, running, starterId, status]);
  const modulesToStart = modulesNeedingStart(moduleStatuses ?? undefined, Object.keys(moduleStatuses ?? {}));
  type InstallTextKey = 'title' | 'pending' | 'button' | 'hint' | 'unsaved' | 'done' | 'log' | 'backup';
  const text = (key: InstallTextKey) => starterText(install?.[key], lang);
  const phaseLabel = (key: LaravelInstallProgress['phase']) =>
    key === 'startingModules' ? t('projectModules.starting') : starterText(install?.phases[key] ?? '', lang);
  if (status !== 'pending' && !running && !result) return null;
  const start = async () => {
    if (disabled || pending.current || !moduleStatuses) return;
    pending.current = true;
    setRunning(true);
    onBusyChange(true);
    setError('');
    setOutput('');
    setDownload(null);
    setPhase(modulesToStart.length ? 'startingModules' : 'preparing');
    try {
      const installed = await installProjectStarter(
        project,
        starterId,
        (progress) => {
          if (progress.downloaded != null && progress.total)
            setDownload({ received: progress.downloaded, total: progress.total });
          setPhase(progress.phase);
          if (progress.output) setOutput((current) => (current + progress.output).slice(-20000));
        },
        modulesToStart,
      );
      setResult(installed);
      await onInstalled(installed);
    } catch (error) {
      setError(errorText(t, error, 'err.installFailed'));
    } finally {
      pending.current = false;
      setRunning(false);
      onBusyChange(false);
    }
  };
  return (
    <SectionPanel className="workspace-card application-setup" aria-label={text('title')}>
      <div className="application-setup-head">
        <div>
          <h3>{text('title')}</h3>
          <p>{result ? text('done') : text('pending')}</p>
        </div>
        {!result && (
          <Button
            variant="primary"
            type="button"
            className="primary-button"
            disabled={disabled || running || !moduleStatuses}
            onClick={() => void start()}
          >
            <Download size={15} />
            {modulesToStart.length ? t('projectModules.startAndInstall') : text('button')}
          </Button>
        )}
      </div>
      {!result && (
        <p className="application-setup-hint">
          <PathText text={text('hint')} />
        </p>
      )}
      {!running && dirty && <p className="application-setup-hint">{text('unsaved')}</p>}
      {!running && !result && !dirty && modulesToStart.length > 0 && (
        <p className="application-setup-hint">
          {t('projectModules.toStart', { modules: modulesToStart.join(', ') })}
        </p>
      )}
      {running && <p role="status">{phaseLabel(phase)}</p>}
      {running && download && (
        <progress
          className="application-download"
          value={download.received}
          max={download.total}
          aria-label={phaseLabel('downloading')}
        />
      )}
      {error && (
        <NoticeText className="workspace-error" role="alert">
          {error}
        </NoticeText>
      )}
      {result && (
        <p className="application-setup-hint">
          <PathText text={text('backup').replace('{path}', result.backupPath)} />
        </p>
      )}
      {output && (
        <details open={running || !!error}>
          <summary>{text('log')}</summary>
          <pre>{stripTerminalColors(output)}</pre>
        </details>
      )}
    </SectionPanel>
  );
}
