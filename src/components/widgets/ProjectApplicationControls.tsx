import { Play, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import {
  getProjectApplicationStatus,
  type ProjectApplicationStatus,
  type ProjectApplicationTarget,
  setProjectApplicationRunning,
} from '../../ospanel';
import { Button, NoticeText } from '../ui';

type Snapshot = { status?: ProjectApplicationStatus; error?: unknown };

export function useProjectApplication(project: ProjectApplicationTarget | null) {
  const domain = project?.domain;
  const path = project?.path;
  const key = `${domain ?? ''}\0${path ?? ''}`;
  const [stored, setStored] = useState<Snapshot & { key: string }>({ key: '' });
  const snapshot: Snapshot = stored.key === key ? stored : {};
  const [pending, setPending] = useState(false);
  const generation = useRef(0);
  const changing = useRef(false);
  const running = snapshot.status?.running ?? false;
  const activeProcess = useRef(running);
  activeProcess.current = running;

  useEffect(() => {
    if (!domain || !path) return;
    let active = true;
    let querying = false;
    const refresh = async () => {
      if (querying || changing.current) return;
      querying = true;
      const current = generation.current;
      try {
        const status = await getProjectApplicationStatus({ domain, path });
        if (active && current === generation.current) setStored({ key, status });
      } catch (error) {
        if (active && current === generation.current)
          setStored((previous) => ({
            key,
            status: previous.key === key ? previous.status : undefined,
            error,
          }));
      } finally {
        querying = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => {
      if (activeProcess.current) void refresh();
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [domain, path, key]);

  const toggle = async () => {
    if (!project || changing.current) return;
    changing.current = true;
    generation.current += 1;
    setPending(true);
    setStored({ key, status: snapshot.status });
    try {
      const status = await setProjectApplicationRunning(project, !running);
      setStored({ key, status });
    } catch (error) {
      setStored({ key, status: snapshot.status, error });
    } finally {
      changing.current = false;
      setPending(false);
    }
  };
  return { ...snapshot, running, pending, toggle };
}

type ApplicationControl = ReturnType<typeof useProjectApplication>;

export function ProjectApplicationButton({
  application,
  disabled,
}: {
  application: ApplicationControl;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Button
      variant="primary"
      type="button"
      className="primary-button"
      disabled={disabled || application.pending || (!application.status && !application.error)}
      onClick={() => void application.toggle()}
    >
      {application.running ? <Square size={15} /> : <Play size={15} />}
      {t(application.running ? 'projectApplication.stop' : 'projectApplication.start')}
    </Button>
  );
}

export function ProjectApplicationNotice({ application }: { application: ApplicationControl }) {
  const { t } = useI18n();
  if (application.error) {
    return (
      <NoticeText role="alert">{errorText(t, application.error, 'err.projectApplicationStart')}</NoticeText>
    );
  }
  if (!application.status?.failed) return null;
  return (
    <>
      <NoticeText role="alert">{t('err.projectApplicationExited')}</NoticeText>
      {application.status.output && (
        <details open>
          <summary>{t('projectApplication.output')}</summary>
          <pre className="project-app-output">{application.status.output}</pre>
        </details>
      )}
    </>
  );
}
