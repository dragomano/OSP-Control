import { ChevronDown } from 'lucide-react';
import { localeTag, useI18n } from '../../i18n';
import { Button } from '../ui';

export type OverviewBarDetail = { id: string; label: string; title: string; onClick: () => void };

export function OverviewBarList({
  rows,
  format,
}: {
  rows: { label: string; value: number; details?: OverviewBarDetail[] }[];
  format?: (value: number) => string;
}) {
  const { lang } = useI18n();
  const number = new Intl.NumberFormat(localeTag(lang));
  const max = Math.max(1, ...rows.map(({ value }) => value));

  return (
    <ul className="overview-bar-list">
      {rows.map(({ label, value, details }) => {
        const bar = (
          <>
            <span className="overview-bar-label">
              <span>{label}</span>
              <strong>{format ? format(value) : number.format(value)}</strong>
              {details?.length ? (
                <ChevronDown className="overview-bar-chevron" size={13} aria-hidden="true" />
              ) : null}
            </span>
            <span className="overview-chart-track" aria-hidden="true">
              <span style={{ width: `${(value / max) * 100}%` }} />
            </span>
          </>
        );
        return (
          <li key={label}>
            {details?.length ? (
              <details className="overview-bar-disclosure">
                <summary>{bar}</summary>
                <ul className="overview-bar-details">
                  {details.map((detail) => (
                    <li key={detail.id}>
                      <Button
                        type="button"
                        variant="link"
                        className="overview-bar-detail-action"
                        title={detail.title}
                        onClick={detail.onClick}
                      >
                        {detail.label}
                      </Button>
                    </li>
                  ))}
                </ul>
              </details>
            ) : (
              bar
            )}
          </li>
        );
      })}
    </ul>
  );
}
