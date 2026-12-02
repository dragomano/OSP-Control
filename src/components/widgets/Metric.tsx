import { type Activity, ChevronDown, ChevronRight, ChevronUp } from 'lucide-react';
import { useId } from 'react';
import { Button } from '../ui';

export function Metric({
  icon: Icon,
  label,
  value,
  trend,
  tone,
  onClick,
  indicator,
  controls,
  expanded,
}: {
  icon: typeof Activity;
  label: string;
  value: string;
  trend: string;
  tone: 'green' | 'blue' | 'purple' | 'orange';
  onClick: () => void;
  indicator?: typeof Activity;
  controls?: string;
  expanded?: boolean;
}) {
  const id = useId();
  const Indicator = indicator ?? (expanded === undefined ? ChevronRight : expanded ? ChevronUp : ChevronDown);
  return (
    <Button
      variant="ghost"
      type="button"
      className="metric-card"
      onClick={onClick}
      aria-labelledby={`${id}-label`}
      aria-describedby={`${id}-value ${id}-trend`}
      aria-controls={controls}
      aria-expanded={expanded}
    >
      <span className={`metric-icon ${tone}`} aria-hidden="true">
        <Icon size={18} />
      </span>
      <Indicator className="metric-indicator" size={15} aria-hidden="true" />
      <span className="metric-label" id={`${id}-label`}>
        {label}
      </span>
      <span className="metric-value" id={`${id}-value`}>
        {value}
      </span>
      <span className={`metric-trend ${tone}`} id={`${id}-trend`}>
        {trend}
      </span>
    </Button>
  );
}
