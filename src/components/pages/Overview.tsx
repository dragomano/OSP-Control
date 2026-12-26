import {
  Activity,
  ArrowDown,
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Copy,
  Gauge,
  Globe2,
  Leaf,
  MoreHorizontal,
  Power,
  RefreshCw,
  Sparkles,
  Unplug,
  Wifi,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { horizontalKeyStep, localeTag, useI18n } from '../../i18n';
import type { RamHistory } from '../../moduleRam';
import type { DocumentationTopic, OsPanelProject, OverviewMetrics } from '../../ospanel';
import { copyText, formatRam, type Notify, type Page, type Service, type SettingsTab } from '../shared';
import { buildActivityRows, logAliasesFromTranslator, stripLogLevelTag } from '../tables/Logs';
import { Aura, Button, Panel, PathText, SectionPanel } from '../ui';
import { ActivityRow } from '../widgets/ActivityRow';
import { Metric } from '../widgets/Metric';
import { PageHeader } from '../widgets/PageHeader';
import { OverviewInventoryCharts } from './OverviewInventoryCharts';
import { OverviewModulesChart } from './OverviewModulesChart';
import { OverviewResourceCharts } from './OverviewResourceCharts';
import './overviewCharts.css';

type OverviewTip = {
  titleKey: string;
  textKey: string;
  action: 'settings' | 'services' | 'projects' | 'logs' | 'documentation';
  actionKey: string;
  documentationTopic?: DocumentationTopic;
};

const OVERVIEW_TIPS: OverviewTip[] = [
  {
    titleKey: 'overview.tipTitle',
    textKey: 'overview.tipText',
    action: 'settings',
    actionKey: 'overview.tipSettings',
  },
  {
    titleKey: 'overview.tipSsdTitle',
    textKey: 'overview.tipSsdText',
    action: 'documentation',
    actionKey: 'overview.tipDocumentation',
    documentationTopic: 'installation',
  },
  {
    titleKey: 'overview.tipSysprepTitle',
    textKey: 'overview.tipSysprepText',
    action: 'documentation',
    actionKey: 'overview.tipDocumentation',
    documentationTopic: 'sysprep',
  },
  {
    titleKey: 'overview.tipVpnTitle',
    textKey: 'overview.tipVpnText',
    action: 'documentation',
    actionKey: 'overview.tipDocumentation',
    documentationTopic: 'vpn',
  },
  {
    titleKey: 'overview.tipProjectTitle',
    textKey: 'overview.tipProjectText',
    action: 'projects',
    actionKey: 'overview.heroProjects',
  },
  {
    titleKey: 'overview.tipModulesTitle',
    textKey: 'overview.tipModulesText',
    action: 'services',
    actionKey: 'overview.tipServices',
  },
  {
    titleKey: 'overview.tipSslTitle',
    textKey: 'overview.tipSslText',
    action: 'documentation',
    actionKey: 'overview.tipDocumentation',
    documentationTopic: 'ssl',
  },
  {
    titleKey: 'overview.tipCliTitle',
    textKey: 'overview.tipCliText',
    action: 'documentation',
    actionKey: 'overview.tipDocumentation',
    documentationTopic: 'projectsCli',
  },
  {
    titleKey: 'overview.tipTasksTitle',
    textKey: 'overview.tipTasksText',
    action: 'projects',
    actionKey: 'overview.heroProjects',
  },
  {
    titleKey: 'overview.tipDatabaseTitle',
    textKey: 'overview.tipDatabaseText',
    action: 'documentation',
    actionKey: 'overview.tipDocumentation',
    documentationTopic: 'modules',
  },
  {
    titleKey: 'overview.tipXdebugTitle',
    textKey: 'overview.tipXdebugText',
    action: 'documentation',
    actionKey: 'overview.tipDocumentation',
    documentationTopic: 'xdebug',
  },
  {
    titleKey: 'overview.tipLogsTitle',
    textKey: 'overview.tipLogsText',
    action: 'logs',
    actionKey: 'overview.activityOpenLogs',
  },
];

export function Overview({
  runningCount,
  services,
  projects,
  installation,
  revision,
  userName,
  metrics,
  portsChecking = false,
  ramHistory,
  activityLines,
  onNavigate,
  onProjectSettings,
  notify,
  onSync,
  onOpenDocumentation,
  panelOnline = true,
}: {
  runningCount: number;
  services: Service[];
  projects: OsPanelProject[];
  installation: string | null;
  revision: string | null;
  userName: string;
  metrics: OverviewMetrics | null;
  portsChecking?: boolean;
  ramHistory: RamHistory | null;
  activityLines: string[] | null;
  onNavigate: (page: Page, tab?: SettingsTab) => void;
  onProjectSettings: (domain: string) => void;
  notify: Notify;
  onSync: () => Promise<boolean>;
  onOpenDocumentation: (topic?: DocumentationTopic) => void;
  panelOnline?: boolean;
}) {
  const { lang, dir, t } = useI18n();
  const activityRows = useMemo(() => {
    const aliases = logAliasesFromTranslator(t);
    return buildActivityRows(activityLines ?? [], aliases)
      .slice(-3)
      .reverse()
      .map((row) => ({ ...row, title: stripLogLevelTag(row.text, aliases) }));
  }, [activityLines, t]);
  const [syncing, setSyncing] = useState(false);
  const [portsExpanded, setPortsExpanded] = useState(false);
  const portDetailsId = useId();
  const ramChartRef = useRef<HTMLElement>(null);
  const [now, setNow] = useState(() => new Date());
  const [tipIndex, setTipIndex] = useState(() => Math.floor(Math.random() * OVERVIEW_TIPS.length));
  const [tipKeyboard, setTipKeyboard] = useState(false);
  const prevTipRef = useRef<HTMLButtonElement>(null);
  const nextTipRef = useRef<HTMLButtonElement>(null);
  const tip = OVERVIEW_TIPS[tipIndex];
  const stepTip = (step: number) =>
    setTipIndex((index) => (index + step + OVERVIEW_TIPS.length) % OVERVIEW_TIPS.length);

  useEffect(() => {
    const updateTime = () => setNow(new Date());
    const timer = window.setInterval(updateTime, 60_000);
    window.addEventListener('focus', updateTime);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', updateTime);
    };
  }, []);

  const hour = now.getHours();
  const greetingKey =
    hour >= 5 && hour < 12
      ? 'overview.greetingMorning'
      : hour >= 12 && hour < 18
        ? 'overview.greeting'
        : 'overview.greetingEvening';
  const rawDate = now.toLocaleDateString(localeTag(lang), {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const eyebrow = rawDate.charAt(0).toUpperCase() + rawDate.slice(1);
  const ramSamples = ramHistory?.samples;
  const ramSample = ramSamples?.[ramSamples.length - 1];
  const ramBytes = ramSample ? ramSample.modules.bytes : metrics?.ramBytes || null;
  const ports =
    panelOnline &&
    !portsChecking &&
    metrics &&
    metrics.portsOpen + metrics.portProblems === metrics.portsTotal
      ? metrics
      : null;
  const portsUnavailable = !panelOnline
    ? t('overview.chartPortsOffline')
    : portsChecking
      ? t('common.checking')
      : t('overview.chartDataUnavailable');
  const unavailablePorts = ports?.unavailablePorts ?? [];
  const portGroups = [
    ...(unavailablePorts.length
      ? [{ label: 'overview.metricsUnavailablePortsTitle', entries: unavailablePorts, unavailable: true }]
      : []),
    { label: 'overview.metricsOpenPortsTitle', entries: ports?.openPorts ?? [], unavailable: false },
  ];

  return (
    <>
      <PageHeader
        eyebrow={eyebrow}
        heading={t(greetingKey, { name: userName })}
        description={t('overview.subtitle')}
        action={
          <Button
            variant="primary"
            type="button"
            className="primary-button"
            disabled={syncing}
            onClick={() => {
              setSyncing(true);
              void onSync()
                .then((success) => {
                  if (success) notify(t('overview.toastSynced'));
                })
                .finally(() => setSyncing(false));
            }}
          >
            <RefreshCw size={16} />
            {t('overview.sync')}
          </Button>
        }
      />
      <section className="hero-panel">
        <div className="hero-copy">
          <div className="hero-kicker">
            <Sparkles size={14} />
            {t('overview.heroKicker')}
          </div>
          <h2>
            {t('overview.heroTitle')}
            <br />
            <span>{t(panelOnline ? 'overview.heroTitleAccent' : 'overview.heroTitleAccentOffline')}</span>
          </h2>
          <p>{t(panelOnline ? 'overview.heroText' : 'overview.heroTextOffline')}</p>
          <div className="hero-actions">
            <Button
              variant="primary"
              type="button"
              className="hero-button"
              onClick={() => onNavigate('services')}
            >
              <Power size={16} />
              {t('overview.heroServices')}
            </Button>
            <Aura className="hero-projects-aura">
              <Button
                variant="ghost"
                type="button"
                className="ghost-button"
                onClick={() => onNavigate('projects')}
              >
                {t('overview.heroProjects')} <ArrowUpRight size={15} />
              </Button>
            </Aura>
          </div>
        </div>
        <div className={`hero-orb${panelOnline ? '' : ' offline'}`}>
          <div className="orb-ring ring-one" />
          <div className="orb-ring ring-two" />
          <div className="orb-center">{panelOnline ? <Leaf size={30} /> : <Unplug size={30} />}</div>
        </div>
      </section>
      <div className="metrics-grid">
        <Metric
          icon={Activity}
          label={t('overview.metricsServices')}
          value={`${runningCount}/${services.length}`}
          trend={
            services.length > 0 && runningCount === services.length
              ? t('overview.metricsServicesTrend')
              : t('overview.metricsServicesPartial')
          }
          tone="green"
          onClick={() => onNavigate('services')}
        />
        <Metric
          icon={Globe2}
          label={t('nav.projects')}
          value={String(projects.length)}
          trend={t('overview.metricsProjectsTrend')}
          tone="blue"
          onClick={() => onNavigate('projects')}
        />
        <Metric
          icon={Gauge}
          label={t('overview.metricsRam')}
          value={formatRam(
            ramBytes,
            new Intl.NumberFormat(localeTag(lang), { maximumFractionDigits: 1 }),
            t('units.megabyte'),
          )}
          trend={ramBytes !== null ? t('overview.metricsRamTrend') : t('overview.metricsRamUnavailable')}
          tone="purple"
          indicator={ArrowDown}
          onClick={() => {
            ramChartRef.current?.focus({ preventScroll: true });
            ramChartRef.current?.scrollIntoView?.({ block: 'start' });
          }}
        />
        <Metric
          icon={Wifi}
          label={t('overview.metricsPorts')}
          value={ports && ports.portsTotal > 0 ? `${ports.portsOpen}/${ports.portsTotal}` : '—'}
          trend={
            !ports
              ? portsUnavailable
              : ports.portProblems > 0
                ? t('overview.metricsPortsProblems', { n: ports.portProblems })
                : t('overview.metricsPortsTrend')
          }
          tone={ports && ports.portProblems > 0 ? 'orange' : 'green'}
          controls={portDetailsId}
          expanded={portsExpanded}
          onClick={() => setPortsExpanded((expanded) => !expanded)}
        />
      </div>
      <SectionPanel
        className="overview-port-details"
        id={portDetailsId}
        aria-label={t('overview.metricsPortDetailsTitle')}
        hidden={!portsExpanded}
      >
        {ports ? (
          portGroups.map(({ label, entries, unavailable }) => (
            <section
              key={label}
              className="overview-port-group"
              data-unavailable={unavailable || undefined}
              aria-label={t(label)}
            >
              <h3>{t(label)}</h3>
              {entries.length ? (
                <ul>
                  {entries.map(({ module, address }) => (
                    <li key={module}>
                      <span>{module}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        className="overview-port-copy"
                        aria-label={t('overview.copyPortAddress', { address })}
                        title={t('overview.copyPortAddress', { address })}
                        onClick={() => void copyText(t, address, 'label.address', notify)}
                      >
                        <code>{address}</code>
                        <Copy size={12} aria-hidden="true" />
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{t('overview.metricsOpenPortsEmpty')}</p>
              )}
            </section>
          ))
        ) : (
          <p>{portsUnavailable}</p>
        )}
      </SectionPanel>
      <OverviewModulesChart services={services} />
      <div className="overview-statistics">
        <OverviewResourceCharts history={ramHistory} chartRef={ramChartRef} />
        <OverviewInventoryCharts
          projects={projects}
          installation={installation}
          revision={revision}
          onProjectSettings={onProjectSettings}
          onOpenBackups={() => onNavigate('backups')}
        />
      </div>
      <div className="lower-grid">
        <Panel className="activity-panel">
          <div className="panel-heading">
            <div>
              <h3>{t('overview.activity')}</h3>
              <span>{t('overview.activitySubtitle')}</span>
            </div>
            <Button
              variant="ghost"
              square
              type="button"
              className="icon-button"
              onClick={() => onNavigate('logs')}
              aria-label={t('overview.activityOpenLogs')}
              title={t('overview.activityOpenLogs')}
            >
              <MoreHorizontal size={17} />
            </Button>
          </div>
          {activityLines === null ? null : activityRows.length === 0 ? (
            <p className="empty-note">{t('overview.activityEmpty')}</p>
          ) : (
            activityRows.map((row) => (
              <ActivityRow
                key={`${row.time}-${row.text}`}
                level={row.level}
                title={row.title}
                meta={row.time}
                status={
                  row.level === 'error'
                    ? t('overview.activityFailed')
                    : row.level === 'warning'
                      ? t('overview.activityAttention')
                      : t('overview.activityInfo')
                }
              />
            ))
          )}
        </Panel>
        <Panel
          className="tip-panel"
          // Keyboard switching stays off until an arrow button is used, so arrow
          // keys keep their usual meaning (e.g. scrolling) for users who never
          // interact with the tip navigation.
          onKeyDown={(event) => {
            if (!tipKeyboard) return;
            const step = horizontalKeyStep(event.key, dir);
            if (!step) return;
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            const arrow = step < 0 ? prevTipRef.current : nextTipRef.current;
            // The outline follows the direction so keyboard switching shows its effect
            // on the arrow the user would have clicked.
            arrow?.focus({ preventScroll: true });
            stepTip(step);
          }}
        >
          <div className="tip-glow" />
          <Sparkles size={20} className="tip-icon" />
          <div>
            <span className="eyebrow">{t('overview.tipKicker')}</span>
            <h3>{t(tip.titleKey)}</h3>
            <p>
              <PathText text={t(tip.textKey)} />
            </p>
            <div className="tip-actions">
              <Button
                variant="ghost"
                type="button"
                className="text-button"
                onClick={() => {
                  if (tip.action === 'settings') onNavigate('settings', 'general');
                  else if (tip.action === 'services') onNavigate('services');
                  else if (tip.action === 'projects') onNavigate('projects');
                  else if (tip.action === 'logs') onNavigate('logs');
                  else onOpenDocumentation(tip.documentationTopic);
                }}
              >
                {t(tip.actionKey)} <ArrowUpRight size={15} />
              </Button>
              <div className="join">
                <Button
                  ref={prevTipRef}
                  variant="ghost"
                  square
                  type="button"
                  className="join-item"
                  aria-label={t('overview.tipPrev')}
                  title={t('overview.tipPrev')}
                  onClick={() => {
                    setTipKeyboard(true);
                    stepTip(-1);
                  }}
                >
                  <ChevronLeft size={15} />
                </Button>
                <Button
                  ref={nextTipRef}
                  variant="ghost"
                  square
                  type="button"
                  className="join-item"
                  aria-label={t('overview.tipNext')}
                  title={t('overview.tipNext')}
                  onClick={() => {
                    setTipKeyboard(true);
                    stepTip(1);
                  }}
                >
                  <ChevronRight size={15} />
                </Button>
              </div>
            </div>
          </div>
        </Panel>
      </div>
    </>
  );
}
