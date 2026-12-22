import { BookOpen, Download, FolderOpen, RefreshCw, Star, Terminal, Trash2 } from 'lucide-react';
import { type ReactNode, useContext } from 'react';
import { useI18n } from '../../i18n';
import { Actions, Aura, Badge, Button, cx, EmptyState, Panel } from '../ui';
import { ConsoleRuntimeAction, ConsoleRuntimeContext } from './ConsoleRuntime';

const icons = { install: Download, update: RefreshCw, primary: Star, remove: Trash2 };

export function VersionAction({
  action,
  version,
  disabled,
  reason,
  onClick,
}: {
  action: keyof typeof icons;
  version: string;
  disabled: boolean;
  reason?: string;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const consoleRuntime = useContext(ConsoleRuntimeContext);
  const protectedVersion =
    reason ??
    (action === 'remove' && consoleRuntime?.state?.selected === version
      ? t('err.consoleRuntimeInUse')
      : undefined);
  const Icon = icons[action];
  const label = t(`addons.action.${action}`);
  const download = action === 'install' || action === 'update';
  const control = (
    <Button
      type="button"
      variant={download ? 'primary' : 'secondary'}
      className={cx(
        download ? 'primary-button' : 'secondary-button',
        action === 'primary' && 'accent-border-button',
      )}
      aria-label={`${label} ${version}`}
      title={protectedVersion}
      disabled={disabled || Boolean(protectedVersion)}
      onClick={onClick}
    >
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
    </Button>
  );
  return action === 'remove' ? (
    <Aura variant="dual" tone="error">
      {control}
    </Aura>
  ) : (
    control
  );
}

export function VersionRow({
  branch,
  detail,
  badge,
  installed,
  available,
  primary,
  update,
  consoleVersion,
  children,
}: {
  branch: string;
  detail?: string;
  badge?: ReactNode;
  installed?: string;
  available?: string;
  primary?: boolean;
  update?: boolean;
  consoleVersion?: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const consoleRuntime = useContext(ConsoleRuntimeContext);
  const version = consoleVersion ?? installed;
  const windowsSelected = version && consoleRuntime?.state?.selected === version;
  return (
    <li className="node-version-grid">
      <div>
        <small className="node-mobile-label">{t('addons.branch')}</small>
        <div className="node-version-tags">
          <code>{branch}</code>
          {badge}
        </div>
        {detail && <small>{detail}</small>}
      </div>
      <div>
        <small className="node-mobile-label">{t('addons.installed')}</small>
        <div className="node-version-tags">
          <code>{installed ?? '—'}</code>
          {primary && <Badge tone="primary">{t('addons.primaryBadge')}</Badge>}
          {windowsSelected && (
            <Badge tone={consoleRuntime?.state?.conflict ? 'default' : 'primary'}>
              {t('addons.console.selected')}
            </Badge>
          )}
        </div>
      </div>
      <div>
        <small className="node-mobile-label">{t('addons.available')}</small>
        <code>{available ?? '—'}</code>
        {update && <small>{t('addons.updateAvailable')}</small>}
      </div>
      <Actions className="row-actions node-version-actions">
        {children}
        {version && <ConsoleRuntimeAction version={version} />}
      </Actions>
    </li>
  );
}

export function VersionLinks({
  onOpenFolder,
  terminal,
  documentation,
  hint,
}: {
  onOpenFolder?: () => void;
  terminal?: { onSelect: () => void; disabled: boolean };
  documentation?: { label: string; onSelect: () => void } | null;
  hint?: ReactNode;
}) {
  const { t } = useI18n();
  if (!onOpenFolder && !terminal && !documentation) return null;
  return (
    <div className="addon-version-footer">
      <Actions className="addon-footer-actions">
        {onOpenFolder && (
          <Button type="button" className="secondary-button" onClick={onOpenFolder}>
            <FolderOpen size={15} aria-hidden="true" />
            {t('common.openFolder')}
          </Button>
        )}
        {terminal && (
          <Button
            type="button"
            className="secondary-button"
            disabled={terminal.disabled}
            onClick={terminal.onSelect}
          >
            <Terminal size={15} aria-hidden="true" />
            {t('common.openTerminal')}
          </Button>
        )}
        {documentation && (
          <Button type="button" className="secondary-button" onClick={documentation.onSelect}>
            <BookOpen size={15} aria-hidden="true" />
            {documentation.label}
          </Button>
        )}
      </Actions>
      {hint && <small className="addon-footer-hint">{hint}</small>}
    </div>
  );
}

export function VersionTable({
  title,
  loading,
  primary,
  progress,
  controls,
  rows,
  footer,
}: {
  title: string;
  loading: boolean;
  primary?: { version?: string | null; description?: string; action?: ReactNode };
  progress?: ReactNode;
  controls?: ReactNode;
  rows?: ReactNode[];
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <>
      {primary && (
        <Panel className="addon-primary">
          <div className="addon-primary-status">
            <Star size={17} aria-hidden="true" />
            <div>
              <strong>
                {t('addons.primary')} · <code>{primary.version ?? t('projects.defaultNotSet')}</code>
              </strong>
              {primary.description && <small>{primary.description}</small>}
            </div>
          </div>
          {primary.action}
        </Panel>
      )}
      <Panel className="service-list addons-panel" aria-busy={loading}>
        <h2>{title}</h2>
        {progress}
        {controls}
        {rows &&
          (rows.length ? (
            <>
              <div className="node-version-grid node-version-head" aria-hidden="true">
                <span>{t('addons.branch')}</span>
                <span>{t('addons.installed')}</span>
                <span>{t('addons.available')}</span>
                <span>{t('common.actions')}</span>
              </div>
              <ul className="node-versions" aria-label={title}>
                {rows}
              </ul>
            </>
          ) : (
            <EmptyState className="empty-note">
              {t(loading ? 'common.loading' : 'addons.noVersions')}
            </EmptyState>
          ))}
        {footer}
      </Panel>
    </>
  );
}
