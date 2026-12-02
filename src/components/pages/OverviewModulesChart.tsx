import { useId } from 'react';
import { localeTag, useI18n } from '../../i18n';
import { SERVICE_GROUPS, type Service, statusLabel } from '../shared';
import { SectionPanel } from '../ui';

const MODULE_STATUSES = ['running', 'warning', 'stopped', 'unknown'] as const;

export function OverviewModulesChart({ services }: { services: Service[] }) {
  const { lang, t } = useI18n();
  const id = useId();
  const number = new Intl.NumberFormat(localeTag(lang));
  const groups = new Map(
    [...SERVICE_GROUPS.map(({ id }) => id), 'other' as const].map((id) => [
      id,
      { total: 0, running: 0, warning: 0, stopped: 0, unknown: 0 },
    ]),
  );
  for (const service of services) {
    const group = SERVICE_GROUPS.find(({ kinds }) => kinds.includes(service.kind))?.id ?? 'other';
    const counts = groups.get(group);
    if (counts) {
      counts[service.status] += 1;
      counts.total += 1;
    }
  }
  const moduleRows = [...groups].filter(([, counts]) => counts.total > 0);
  const moduleMax = Math.max(1, ...moduleRows.map(([, counts]) => counts.total));
  const moduleLegend = MODULE_STATUSES.filter((status) => moduleRows.some(([, counts]) => counts[status]));

  return (
    <SectionPanel className="overview-chart overview-chart-modules" aria-labelledby={id}>
      <h3 id={id}>{t('overview.chartModules')}</h3>
      {moduleRows.length > 0 ? (
        <>
          <ul className="overview-chart-module-list">
            {moduleRows.map(([group, counts]) => {
              const breakdown = moduleLegend
                .filter((status) => counts[status] > 0)
                .map((status) => `${statusLabel(status, t)}: ${number.format(counts[status])}`)
                .join(', ');
              return (
                <li key={group}>
                  <span>{t(`services.group.${group}`)}</span>
                  <span className="overview-chart-track" role="img" aria-label={breakdown} title={breakdown}>
                    {moduleLegend.map((status) =>
                      counts[status] > 0 ? (
                        <span
                          className="overview-chart-fill"
                          data-tone={status}
                          key={status}
                          style={{ width: `${(counts[status] / moduleMax) * 100}%` }}
                        />
                      ) : null,
                    )}
                  </span>
                  <strong>{number.format(counts.total)}</strong>
                </li>
              );
            })}
          </ul>
          <ul className="overview-chart-module-legend">
            {moduleLegend.map((status) => (
              <li key={status}>
                <span className="overview-chart-dot" data-tone={status} aria-hidden="true" />
                {statusLabel(status, t)}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="overview-chart-empty">{t('overview.chartModulesEmpty')}</p>
      )}
    </SectionPanel>
  );
}
