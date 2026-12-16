import { ChevronRight } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import { type BackupEntry, type BackupKind, listBackups, type OsPanelProject } from '../../ospanel';
import { displayProjectDomain } from '../../projectDomain';
import { localizedSizeFormatter } from '../shared';
import { Button, SectionPanel } from '../ui';
import { type OverviewBarDetail, OverviewBarList } from './OverviewBars';
import { activityDate, useProjectActivity } from './projectActivity';

const BACKUP_LABELS = {
  config: 'nav.configs',
  db: 'services.group.database',
  project: 'nav.projects',
  menu: 'settings.backupsKindMenu',
  module: 'nav.services',
} satisfies Record<BackupKind, string>;

export function OverviewInventoryCharts({
  projects,
  installation,
  revision,
  onProjectSettings,
  onOpenBackups,
}: {
  projects: OsPanelProject[];
  installation: string | null;
  revision: string | null;
  onProjectSettings: (domain: string) => void;
  onOpenBackups: () => void;
}) {
  const { lang, t } = useI18n();
  const id = useId();
  const [backupState, setBackupState] = useState<{ installation: string; entries: BackupEntry[] | null }>();
  const { activity, loading, error, now } = useProjectActivity(projects, { interval: null, revision });

  // biome-ignore lint/correctness/useExhaustiveDependencies: Synchronization refreshes archives even when the installation stays the same.
  useEffect(() => {
    if (!installation) return;
    let active = true;
    void listBackups(false).then(
      (entries) => {
        if (active) setBackupState({ installation, entries });
      },
      () => {
        if (active) setBackupState({ installation, entries: null });
      },
    );
    return () => {
      active = false;
    };
  }, [installation, revision]);

  const backups = backupState?.installation === installation ? backupState.entries : undefined;
  const totals = new Map<BackupKind, number>();
  for (const { kind, sizeBytes } of backups ?? []) {
    totals.set(kind, (totals.get(kind) ?? 0) + sizeBytes);
  }
  const backupRows = [...totals]
    .sort((left, right) => right[1] - left[1])
    .map(([kind, value]) => ({ label: t(BACKUP_LABELS[kind]), value }));
  const formatBackupSize = localizedSizeFormatter(lang, t);

  const recencyRows = useMemo(() => {
    const date = new Date(now);
    const today = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
    const week = new Date(date.getFullYear(), date.getMonth(), date.getDate() - 7).getTime();
    const groups: { label: string; details: OverviewBarDetail[] }[] = [
      { label: t('projects.activityToday'), details: [] },
      { label: t('overview.chartProjectsWeek'), details: [] },
      { label: t('overview.chartProjectsOlder'), details: [] },
      { label: t('projects.activityUnknown'), details: [] },
    ];
    for (const { domain } of projects) {
      const changed = activityDate(activity[domain])?.getTime();
      const index =
        changed === undefined || changed > now ? 3 : changed >= today ? 0 : changed >= week ? 1 : 2;
      const label = displayProjectDomain(domain);
      groups[index].details.push({
        id: domain,
        label,
        title: t('workspace.settingsFor', { domain: label }),
        onClick: () => onProjectSettings(domain),
      });
    }
    return groups.map((group) => ({ ...group, value: group.details.length }));
  }, [projects, activity, now, onProjectSettings, t]);

  return (
    <div className="overview-inventory-layout">
      <SectionPanel
        className="overview-chart overview-inventory-chart overview-backup-chart"
        aria-labelledby={`${id}-backups`}
      >
        <h3 id={`${id}-backups`}>{t('overview.chartBackups')}</h3>
        <Button
          variant="ghost"
          className="overview-backup-action"
          type="button"
          aria-labelledby={`${id}-backups`}
          title={t('nav.backups')}
          onClick={onOpenBackups}
        >
          <ChevronRight size={15} aria-hidden="true" />
        </Button>
        <p>{t('overview.chartBackupsScope')}</p>
        {backupRows.length ? (
          <OverviewBarList rows={backupRows} format={formatBackupSize} />
        ) : (
          <p className="overview-chart-empty">
            {t(
              !installation || backups === null
                ? 'overview.chartDataUnavailable'
                : backups
                  ? 'overview.chartBackupsEmpty'
                  : 'common.loading',
            )}
          </p>
        )}
      </SectionPanel>
      <SectionPanel className="overview-chart overview-inventory-chart" aria-labelledby={`${id}-projects`}>
        <h3 id={`${id}-projects`}>{t('overview.chartProjects')}</h3>
        <p>{t('overview.chartProjectsScope')}</p>
        {projects.length > 0 && !loading && !error ? (
          <OverviewBarList rows={recencyRows} />
        ) : (
          <p className="overview-chart-empty">
            {t(
              !projects.length
                ? 'overview.chartProjectsEmpty'
                : loading
                  ? 'projects.activityScanning'
                  : 'overview.chartDataUnavailable',
            )}
          </p>
        )}
      </SectionPanel>
    </div>
  );
}
