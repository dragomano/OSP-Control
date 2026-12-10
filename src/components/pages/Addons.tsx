import { FolderOpen, Package, Puzzle, RefreshCw, Settings2 } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import { type AddonsState, getAddons, openAddonFolder } from '../../ospanel';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../../projectWorkspace';
import { useWindowIdleBlock } from '../../windowIdle';
import { documentationEntry, type Notify } from '../shared';
import { Actions, Button, EmptyState, Notice, Panel, Tab, Tabs } from '../ui';
import { PageHeader } from '../widgets/PageHeader';
import { GoVersions, useGoVersions } from './GoVersions';
import { NodeVersions, useNodeVersions } from './NodeVersions';
import './addons.css';

const views = ['addons', 'go', 'node'] as const;
export type AddonsView = (typeof views)[number];
const isNvm = (name: string) => name.toUpperCase() === 'NVM';

export function Addons({
  notify,
  view,
  onViewChange,
  blocked,
  panelOnline,
  onPanelChange,
}: {
  notify: Notify;
  view: AddonsView;
  onViewChange: (view: AddonsView) => void;
  blocked?: boolean;
  panelOnline?: boolean;
  onPanelChange?: () => void;
}) {
  const i18n = useI18n();
  const { t } = i18n;
  const openFolderLabel = t('common.openFolder');
  const nodeTitle = t('addons.nodeTitle');
  const goTitle = t('addons.go.title');
  const tabId = 'addons-tab';
  const tabsRef = useRef<HTMLDivElement>(null);
  const [inventory, setInventory] = useState<AddonsState | null>(null);
  const [inventoryError, setInventoryError] = useState<unknown>(null);
  const isNode = view === 'node';
  const isGo = view === 'go';

  const loadInventory = useCallback(async () => {
    try {
      const next = await getAddons();
      setInventory(next);
      setInventoryError(null);
      return next;
    } catch (error) {
      setInventoryError(error);
      return null;
    }
  }, []);
  const node = useNodeVersions({ loadInventory, notify, panelOnline, onPanelChange });
  const go = useGoVersions(isGo, Boolean(blocked || node.working), notify, loadInventory);
  const working = Boolean(node.working || go.working);
  useWindowIdleBlock(working);
  const refreshing = isGo ? go.loading : node.loading;

  async function openFolder(name: string) {
    if (import.meta.env.VITE_UI_WORKSHOP === '1') {
      notify(t('addons.folderPreview', { path: `addons\\${name}` }));
      return;
    }
    try {
      await openAddonFolder(name);
    } catch (error) {
      notify(errorText(t, error, 'projects.toastFolderFailed'));
    }
  }

  return (
    <div className="addons-page">
      <PageHeader
        eyebrow={t('nav.workspace')}
        heading={isGo ? goTitle : isNode ? nodeTitle : t('nav.addons')}
        description={t(
          isGo ? 'addons.go.description' : isNode ? 'addons.nodeDescription' : 'addons.description',
        )}
        action={
          <Button
            type="button"
            className="secondary-button"
            onClick={() => {
              if (isGo) {
                void go.reload();
                return;
              }
              window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT));
              void node.reload();
            }}
            disabled={refreshing || working}
          >
            <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />
            {t('addons.refresh')}
          </Button>
        }
      />
      <Tabs className="workspace-tabs" role="tablist" aria-label={t('nav.addons')} ref={tabsRef}>
        {views.map((key, index) => (
          <Tab
            key={key}
            type="button"
            role="tab"
            id={`${tabId}-${key}`}
            aria-controls={`${tabId}-panel`}
            aria-selected={view === key}
            tabIndex={view === key ? 0 : -1}
            className={view === key ? 'selected' : undefined}
            onClick={() => onViewChange(key)}
            onKeyDown={(event) => {
              const target =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? views.length - 1
                    : event.key === 'ArrowLeft'
                      ? (index + views.length - 1) % views.length
                      : event.key === 'ArrowRight'
                        ? (index + 1) % views.length
                        : -1;
              if (target < 0) return;
              event.preventDefault();
              onViewChange(views[target]);
              tabsRef.current?.querySelectorAll('button')[target]?.focus();
            }}
          >
            {key === 'node' ? (
              <span className="addon-node-icon" aria-hidden="true" />
            ) : key === 'go' ? (
              <span className="addon-go-icon" aria-hidden="true" />
            ) : (
              <Puzzle size={15} aria-hidden="true" />
            )}
            {key === 'go' ? goTitle : key === 'node' ? nodeTitle : t('addons.all')}
          </Tab>
        ))}
      </Tabs>
      <div role="tabpanel" id={`${tabId}-panel`} aria-labelledby={`${tabId}-${view}`}>
        {view === 'addons' && inventoryError != null && (
          <Notice className="notice" role="alert">
            {errorText(t, inventoryError, 'err.nodeOperation')}
          </Notice>
        )}
        {isGo ? (
          <GoVersions state={go} />
        ) : isNode ? (
          <NodeVersions
            inventory={inventory}
            inventoryError={inventoryError}
            state={node}
            blocked={Boolean(blocked || go.working)}
          />
        ) : !inventory ? (
          node.loading && <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
        ) : (
          <Panel className="service-list addons-panel">
            <h2>{t('addons.installedAddons')}</h2>
            {inventory.addons.map(({ name, version, docs }) => {
              const isNodeAddon = isNvm(name);
              const isGoAddon = name.toLowerCase() === 'go';
              const documentation = documentationEntry(docs, i18n, notify, 'addons.documentationOpenFailed');
              return (
                <div className="addon-row" key={name}>
                  <div className="service-row-icon" aria-hidden="true">
                    {isNodeAddon ? (
                      <span className="addon-node-icon" />
                    ) : isGoAddon ? (
                      <span className="addon-go-icon" />
                    ) : (
                      <Package size={19} />
                    )}
                  </div>
                  <div>
                    <strong>{isNodeAddon ? `${nodeTitle} (NVM)` : name}</strong>
                    {version && (
                      <small>
                        <code>{version}</code>
                      </small>
                    )}
                  </div>
                  <Actions className="row-actions addon-row-actions">
                    {(isGoAddon || (isNodeAddon && inventory.nvmAvailable)) && (
                      <Button
                        type="button"
                        variant="primary"
                        className="primary-button"
                        aria-label={isGoAddon ? t('addons.go.manage') : undefined}
                        onClick={() => onViewChange(isGoAddon ? 'go' : 'node')}
                      >
                        <Settings2 size={15} aria-hidden="true" />
                        {t('addons.manage')}
                      </Button>
                    )}
                    {documentation && (
                      <Button
                        type="button"
                        variant="ghost"
                        square
                        className="icon-button"
                        aria-label={documentation.label}
                        title={documentation.label}
                        onClick={documentation.onSelect}
                      >
                        <documentation.icon size={16} aria-hidden="true" />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      square
                      className="icon-button"
                      aria-label={openFolderLabel}
                      title={openFolderLabel}
                      onClick={() => void openFolder(name)}
                    >
                      <FolderOpen size={16} aria-hidden="true" />
                    </Button>
                  </Actions>
                </div>
              );
            })}
            {inventory.addons.length === 0 && (
              <EmptyState className="empty-note">{t('addons.noAddons')}</EmptyState>
            )}
          </Panel>
        )}
      </div>
    </div>
  );
}
