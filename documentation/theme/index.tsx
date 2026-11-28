import { useLang } from '@rspress/core/runtime';
import { Callout as BasicCallout, type CalloutProps } from '@rspress/core/theme-original';
import './index.css';

/**
 * RU-localized callout titles, rendered in the same ALL-CAPS style the default
 * theme uses for native alert types (WARNING, TIP…). EN pages pass through.
 */
const CALLOUT_TITLES_RU: Record<string, string> = {
  note: 'ПРИМЕЧАНИЕ',
  tip: 'СОВЕТ',
  important: 'ВАЖНО',
  warning: 'ПРЕДУПРЕЖДЕНИЕ',
  caution: 'ПРЕДУПРЕЖДЕНИЕ',
  danger: 'ОПАСНО',
  info: 'ИНФОРМАЦИЯ',
  details: 'ПОДРОБНОСТИ',
};

const Callout = ({ type, title, children }: CalloutProps) => {
  const lang = useLang();
  let resolvedTitle = title;
  if (lang === 'ru') {
    const key = title ? title.toLowerCase() : type;
    resolvedTitle = CALLOUT_TITLES_RU[key] ?? title;
  }
  return (
    <BasicCallout type={type} title={resolvedTitle}>
      {children}
    </BasicCallout>
  );
};

export * from '@rspress/core/theme-original';
export { Callout };
