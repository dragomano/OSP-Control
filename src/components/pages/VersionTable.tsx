import { useI18n } from '../../i18n';
import { Badge } from '../ui';

export function VersionTableHeader() {
  const { t } = useI18n();
  return (
    <div className="node-version-grid node-version-head" aria-hidden="true">
      <span>{t('addons.branch')}</span>
      <span>{t('addons.installed')}</span>
      <span>{t('addons.available')}</span>
      <span>{t('common.actions')}</span>
    </div>
  );
}

export function InstalledVersion({ version, primary }: { version?: string; primary?: boolean }) {
  const { t } = useI18n();
  return (
    <div>
      <small className="node-mobile-label">{t('addons.installed')}</small>
      <div className="node-version-tags">
        <code>{version ?? '—'}</code>
        {primary && <Badge tone="primary">{t('addons.primaryBadge')}</Badge>}
      </div>
    </div>
  );
}

export function AvailableVersion({ version, update }: { version?: string; update?: boolean }) {
  const { t } = useI18n();
  return (
    <div>
      <small className="node-mobile-label">{t('addons.available')}</small>
      <code>{version ?? '—'}</code>
      {update && <small>{t('addons.updateAvailable')}</small>}
    </div>
  );
}
