import { AlertTriangle, Info, OctagonAlert } from 'lucide-react';
import type { ActivityEntry } from '../shared';

const ACTIVITY_ICONS: Record<ActivityEntry['level'], typeof Info> = {
  info: Info,
  warning: AlertTriangle,
  error: OctagonAlert,
};

export function ActivityRow({
  level,
  title,
  meta,
  status,
}: {
  level: ActivityEntry['level'];
  title: string;
  meta: string;
  status: string;
}) {
  const Icon = ACTIVITY_ICONS[level];

  return (
    <div className="activity-row">
      <div
        className={`activity-icon tooltip tooltip-top tooltip-start ${level}`}
        role="img"
        aria-label={status}
        data-tip={status}
      >
        <Icon size={15} aria-hidden="true" />
      </div>
      <div className="activity-copy">
        <b>{title || status}</b>
        <span>{meta}</span>
      </div>
    </div>
  );
}
