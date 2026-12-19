import {
  CheckCircle2,
  ChevronRight,
  FileText,
  Play,
  RefreshCw,
  ShieldAlert,
  TriangleAlert,
  XCircle,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import { diagnoseProject, isDesktopApp, type OsPanelProject, openFileExternally } from '../../ospanel';
import type { DiagnosticStatus, DiagnosticTab, ProjectDiagnosticReport } from '../../projectDiagnostics';
import type { Notify } from '../shared';
import { Badge, Button, InfoNotice, Notice, Panel, PathText, Toolbar } from '../ui';
import './projectDiagnostics.css';

const ICONS = { ok: CheckCircle2, warning: TriangleAlert, error: XCircle };
const TONES = { ok: 'success', warning: 'warning', error: 'error', skipped: 'neutral' } as const;
const GROUPS = ['configuration', 'runtime', 'network', 'files'] as const;

function DiagnosticStatusBadge({ status }: { status: DiagnosticStatus }) {
  const { t } = useI18n();
  return (
    <Badge tone={TONES[status]} solid className="diagnostic-status-badge">
      {t(`diag.status.${status}`)}
    </Badge>
  );
}

export function ProjectDiagnostics({
  project,
  domain,
  revision,
  dirty,
  blocked,
  savedDomain,
  notify,
  onNavigate,
  onRestart,
}: {
  project: OsPanelProject;
  domain: string;
  revision: string;
  dirty: boolean;
  blocked: boolean;
  savedDomain: boolean;
  notify: Notify;
  onNavigate: (tab: DiagnosticTab) => void;
  onRestart: () => void;
}) {
  const { t, lang } = useI18n();
  const [report, setReport] = useState<ProjectDiagnosticReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [checkedRevision, setCheckedRevision] = useState('');
  const request = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a domain or folder change invalidates pending requests and displayed results
  useEffect(() => {
    request.current++;
    setReport(null);
    setBusy(false);
    setError('');
    return () => {
      request.current++;
    };
  }, [project.path, domain]);
  const run = async () => {
    if (busy || blocked || !savedDomain) return;
    const current = ++request.current;
    setBusy(true);
    setError('');
    try {
      const result = await diagnoseProject(project, domain);
      if (current !== request.current) return;
      setReport(result);
      setCheckedRevision(revision);
    } catch (error) {
      if (current === request.current) {
        setReport(null);
        setError(errorText(t, error, 'workspace.failed'));
      }
    } finally {
      if (current === request.current) setBusy(false);
    }
  };
  const issues = (report?.checks ?? []).filter(
    (check) => check.status === 'error' || check.status === 'warning',
  );
  const status = issues.some((check) => check.status === 'error')
    ? 'error'
    : issues.length
      ? 'warning'
      : 'ok';
  const StatusIcon = ICONS[status];
  return (
    <div className="project-diagnostics">
      <Toolbar className="diagnostic-toolbar">
        <InfoNotice className="diagnostic-scope" icon={ShieldAlert}>
          {t('diag.scope')}
        </InfoNotice>
        <Button
          variant="primary"
          type="button"
          className="primary-button"
          disabled={busy || blocked || !savedDomain}
          onClick={() => void run()}
        >
          {report ? <RefreshCw size={15} /> : <Play size={15} />}
          {t(busy ? 'common.checking' : report ? 'common.checkAgain' : 'diag.run')}
        </Button>
      </Toolbar>
      {!isDesktopApp() && <InfoNotice>{t('diag.demo')}</InfoNotice>}
      {(!savedDomain || dirty || (report && checkedRevision !== revision)) && (
        <InfoNotice className="diagnostic-notice" role="status">
          {t(!savedDomain ? 'diag.saveDomain' : dirty ? 'diag.draft' : 'diag.stale')}
        </InfoNotice>
      )}
      {error && (
        <Notice className="workspace-error" role="alert">
          {error}
        </Notice>
      )}
      {busy && (
        <div className="diagnostic-progress" role="status" aria-live="polite">
          {t('diag.progress')}
        </div>
      )}
      {report ? (
        <>
          <Panel className="workspace-card diagnostic-summary" data-status={status} role="status">
            <StatusIcon className="diagnostic-status-icon" size={25} aria-hidden="true" />
            <div>
              <strong>{t(`diag.summary.${status}`)}</strong>
              <span className="diagnostic-time">
                {t('diag.checkedAt', {
                  time: new Intl.DateTimeFormat(lang, {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  }).format(new Date(report.checkedAt)),
                })}
              </span>
            </div>
            {status === 'ok' && <DiagnosticStatusBadge status="ok" />}
          </Panel>
          {GROUPS.map((group) => {
            const checks = issues.filter((check) => check.group === group);
            return (
              checks.length > 0 && (
                <section key={group} className="diagnostic-group">
                  <h3>{t(`diag.group.${group}`)}</h3>
                  <Panel className="workspace-card">
                    {checks.map((check) => {
                      const Icon = check.status === 'error' ? XCircle : TriangleAlert;
                      return (
                        <article className="diagnostic-check" data-status={check.status} key={check.id}>
                          <Icon className="diagnostic-status-icon" size={19} aria-hidden="true" />
                          <div className="diagnostic-check-content">
                            <div className="diagnostic-check-title">
                              <h4>{t(check.title, check.params)}</h4>
                              <DiagnosticStatusBadge status={check.status} />
                            </div>
                            <p>
                              <PathText text={t(check.message, check.params)} />
                            </p>
                            {check.hint && (
                              <p className="diagnostic-hint">
                                <PathText text={t(check.hint, check.params)} />
                              </p>
                            )}
                            {check.evidence && (
                              <details>
                                <summary>{t('diag.details')}</summary>
                                <pre>{check.evidence}</pre>
                              </details>
                            )}
                            <div className="diagnostic-actions">
                              {check.tab && (
                                <Button
                                  variant="ghost"
                                  type="button"
                                  className="text-button"
                                  disabled={blocked}
                                  onClick={() => onNavigate(check.tab as DiagnosticTab)}
                                >
                                  {t('diag.configure', {
                                    section: t(
                                      check.tab === 'configs'
                                        ? 'nav.configs'
                                        : check.tab === 'overview'
                                          ? 'nav.overview'
                                          : `workspace.tab.${check.tab}`,
                                    ),
                                  })}
                                  <ChevronRight size={13} />
                                </Button>
                              )}
                              {check.filePath && (
                                <Button
                                  variant="ghost"
                                  type="button"
                                  className="text-button"
                                  disabled={blocked}
                                  onClick={() =>
                                    void openFileExternally(check.filePath as string).catch((error) =>
                                      notify(errorText(t, error, 'workspace.failed')),
                                    )
                                  }
                                >
                                  <FileText size={13} />
                                  {t('common.open')}
                                </Button>
                              )}
                              {check.id === 'applied' && check.status === 'warning' && (
                                <Button
                                  variant="ghost"
                                  type="button"
                                  className="text-button"
                                  disabled={blocked || dirty}
                                  onClick={onRestart}
                                >
                                  {t('projects.restartPanel')}
                                </Button>
                              )}
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </Panel>
                </section>
              )
            );
          })}
        </>
      ) : (
        !busy && (
          <Panel className="workspace-card diagnostic-empty">
            <DiagnosticStatusBadge status="skipped" />
            <p>
              <PathText text={t('diag.empty')} />
            </p>
          </Panel>
        )
      )}
    </div>
  );
}
