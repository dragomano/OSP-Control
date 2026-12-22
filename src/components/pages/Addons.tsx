import { FolderOpen, Package, Puzzle, RefreshCw, Settings2 } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { errorText, horizontalKeyStep, useI18n } from '../../i18n';
import {
  type AddonsState,
  getAddons,
  openAddonFolder,
  openAddonTerminal,
  type SystemRuntimeId,
} from '../../ospanel';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../../projectWorkspace';
import { useWindowIdleBlock } from '../../windowIdle';
import { documentationEntry, type Notify } from '../shared';
import { Actions, Button, EmptyState, Notice, Panel, Tab, Tabs } from '../ui';
import { PageHeader } from '../widgets/PageHeader';
import { ConsoleRuntimeContext, ConsoleRuntimeNotice, useConsoleRuntime } from './ConsoleRuntime';
import { GoVersions, useGoVersions } from './GoVersions';
import { NodePackageManagers, useNodePackageManagerActions } from './NodePackageManagers';
import { NodeVersions, useNodeVersions } from './NodeVersions';
import { PYTHON_DOCS, PythonVersions, usePythonVersions } from './PythonVersions';
import { RUSTUP_URL, RustVersions, useRustAddon } from './RustVersions';
import { SystemRuntime, useSystemRuntime } from './SystemRuntime';
import { VersionLinks } from './VersionTable';
import './addons.css';

const views = ['addons', 'go', 'node', 'python', 'rust'] as const;
export type AddonsView = (typeof views)[number];
const isNvm = (name: string) => name.toUpperCase() === 'NVM';
const availableRust = { name: 'Rust', version: null, docs: { english: RUSTUP_URL, russian: null } };
const availablePython = { name: 'Python', version: null, docs: PYTHON_DOCS };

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
  const nodeTitle = t('common.node');
  const goTitle = t('addons.go.title');
  const pythonTitle = t('addons.python.title');
  const rustTitle = t('addons.rust.title');
  const titles = {
    addons: t('addons.all'),
    go: goTitle,
    node: nodeTitle,
    python: pythonTitle,
    rust: rustTitle,
  };
  const descriptions = {
    addons: 'addons.description',
    go: 'addons.go.description',
    node: 'addons.nodeDescription',
    python: 'addons.python.description',
    rust: 'addons.rust.description',
  } as const;
  const tabId = 'addons-tab';
  const tabsRef = useRef<HTMLDivElement>(null);
  const [inventory, setInventory] = useState<AddonsState | null>(null);
  const [inventoryError, setInventoryError] = useState<unknown>(null);
  const isNode = view === 'node';
  const isGo = view === 'go';
  const isRust = view === 'rust';
  const isPython = view === 'python';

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
  const system = useSystemRuntime(isGo ? 'go' : isNode ? 'node' : null, notify, async () => {
    if (isGo) await go.loadInventory();
    await loadInventory();
    window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT));
    onPanelChange?.();
  });
  const node = useNodeVersions({
    loadInventory,
    notify,
    panelOnline,
    onPanelChange: () => {
      void system.reload();
      onPanelChange?.();
    },
  });
  const managers = useNodePackageManagerActions(isNode, notify);
  const go = useGoVersions(
    isGo,
    Boolean(blocked || node.working || managers.working || system.working),
    notify,
    async () => {
      await loadInventory();
      await system.reload();
      window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT));
      onPanelChange?.();
    },
  );
  const rust = useRustAddon(
    isRust,
    Boolean(blocked || node.working || managers.working || go.working || system.working),
    notify,
    async () => {
      await loadInventory();
      window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT));
      onPanelChange?.();
    },
  );
  const python = usePythonVersions(isPython, notify, async () => {
    await loadInventory();
    onPanelChange?.();
  });
  const otherPortableWorking = Boolean(node.working || managers.working || go.working || rust.working);
  const portableWorking = otherPortableWorking || !!python.working;
  const consoleRuntime = useConsoleRuntime(
    view === 'addons' ? null : view === 'node' ? 'nvm' : view,
    Boolean(blocked || portableWorking || system.working),
    notify,
  );
  const working = portableWorking || !!system.working || consoleRuntime.working;
  useWindowIdleBlock(working);
  const refreshing =
    system.loading ||
    (isPython
      ? python.loading
      : isRust
        ? rust.loading
        : isGo
          ? go.loading
          : node.loading || (isNode && managers.loading));
  const installedAddons = inventory?.addons ?? [];
  const available = [availablePython, availableRust].filter(
    ({ name }) => !installedAddons.some((item) => item.name.toLowerCase() === name.toLowerCase()),
  );
  const addons = [...installedAddons, ...available];
  const runtimeAddon = installedAddons.find(({ name }) => name.toLowerCase() === (isNode ? 'nvm' : view));
  const openRuntimeFolder = runtimeAddon ? () => void openFolder(runtimeAddon.name) : undefined;
  const terminalRuntime = isGo ? 'go' : isNode ? 'node' : null;
  const runtimeLinks = terminalRuntime && (
    <VersionLinks
      onOpenFolder={openRuntimeFolder}
      terminal={{
        onSelect: () => void openTerminal(terminalRuntime),
        disabled: Boolean(
          blocked || working || (isGo ? go.loading || !go.inventory?.activeVersion : node.loading),
        ),
      }}
      documentation={documentationEntry(runtimeAddon?.docs, i18n, notify, 'addons.documentationOpenFailed')}
    />
  );

  async function openTerminal(runtime: SystemRuntimeId) {
    try {
      await openAddonTerminal(runtime);
    } catch (error) {
      notify(errorText(t, error, runtime === 'go' ? 'err.goOperation' : 'err.nodeOperation'));
    }
  }

  async function openFolder(name: string) {
    if (import.meta.env.VITE_UI_WORKSHOP === '1') {
      notify(t('addons.folderPreview', { path: `addons\\${name}` }));
      return;
    }
    try {
      await openAddonFolder(name);
    } catch (error) {
      notify(errorText(t, error, 'common.openFolderFailed'));
    }
  }

  return (
    <div className="addons-page">
      <PageHeader
        eyebrow={t('nav.workspace')}
        heading={view === 'addons' ? t('nav.addons') : titles[view]}
        description={t(descriptions[view])}
        action={
          <Button
            type="button"
            className="secondary-button"
            onClick={() => {
              void consoleRuntime.reload();
              if (isPython) {
                void python.reload();
                return;
              }
              if (isRust) {
                void rust.reload();
                return;
              }
              if (isGo) {
                void go.reload();
                void system.reload();
                return;
              }
              if (isNode) void system.reload();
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
              const step = horizontalKeyStep(event.key, i18n.dir);
              const target =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? views.length - 1
                    : step
                      ? (index + views.length + step) % views.length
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
            ) : key === 'rust' ? (
              <span className="addon-rust-icon" aria-hidden="true" />
            ) : key === 'python' ? (
              <span className="addon-python-icon" aria-hidden="true" />
            ) : (
              <Puzzle size={15} aria-hidden="true" />
            )}
            {titles[key]}
          </Tab>
        ))}
      </Tabs>
      <ConsoleRuntimeContext.Provider value={consoleRuntime}>
        <div
          className="addon-tab-content"
          role="tabpanel"
          id={`${tabId}-panel`}
          aria-labelledby={`${tabId}-${view}`}
        >
          <ConsoleRuntimeNotice />
          {view === 'addons' && inventoryError != null && (
            <Notice className="notice" role="alert">
              {errorText(t, inventoryError, 'err.nodeOperation')}
            </Notice>
          )}
          {isPython ? (
            <PythonVersions
              state={python}
              blocked={Boolean(blocked || otherPortableWorking || system.working || consoleRuntime.working)}
              onOpenFolder={openRuntimeFolder}
            />
          ) : isRust ? (
            <RustVersions
              state={{ ...rust, blocked: rust.blocked || !!python.working || consoleRuntime.working }}
            />
          ) : isGo ? (
            <GoVersions
              state={{
                ...go,
                blocked:
                  go.blocked ||
                  !!rust.working ||
                  !!python.working ||
                  !!system.working ||
                  consoleRuntime.working,
              }}
              footer={runtimeLinks}
            />
          ) : isNode ? (
            <NodeVersions
              inventory={inventory}
              inventoryError={inventoryError}
              state={node}
              systemPrimary={system.installations.some(
                (installed) => installed.primary || installed.herdPrimaryVersion,
              )}
              blocked={Boolean(
                blocked ||
                  managers.working ||
                  go.working ||
                  rust.working ||
                  python.working ||
                  system.working ||
                  consoleRuntime.working,
              )}
              footer={runtimeLinks}
            />
          ) : (
            <Panel className="service-list addons-panel">
              <h2>{t('addons.all')}</h2>
              {addons.map((addon) => {
                const { name, version, docs } = addon;
                const isNodeAddon = isNvm(name);
                const kind = name.toLowerCase();
                const isGoAddon = kind === 'go';
                const isRustAddon = kind === 'rust';
                const isPythonAddon = kind === 'python';
                const target =
                  isRustAddon || isGoAddon || isPythonAddon
                    ? kind
                    : isNodeAddon && inventory?.nvmAvailable && 'node';
                const installed = installedAddons.includes(addon);
                const documentation = documentationEntry(
                  isPythonAddon
                    ? {
                        english: docs.english ?? PYTHON_DOCS.english,
                        russian: docs.russian ?? PYTHON_DOCS.russian,
                      }
                    : docs,
                  i18n,
                  notify,
                  'addons.documentationOpenFailed',
                );
                const docLabel =
                  addon === availableRust ? t('addons.rust.documentation') : documentation?.label;
                const manageLabel =
                  target === 'rust'
                    ? t('addons.rust.manage')
                    : target === 'go' || target === 'python'
                      ? t('addons.manageVersions', { runtime: titles[target] })
                      : undefined;
                return (
                  <div className="addon-row" key={name}>
                    <div className="service-row-icon" aria-hidden="true">
                      {isNodeAddon ? (
                        <span className="addon-node-icon" />
                      ) : isGoAddon ? (
                        <span className="addon-go-icon" />
                      ) : isRustAddon ? (
                        <span className="addon-rust-icon" />
                      ) : isPythonAddon ? (
                        <span className="addon-python-icon" />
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
                      {(isRustAddon || isPythonAddon) && <small>{t('addons.rust.source')}</small>}
                    </div>
                    <Actions className="row-actions addon-row-actions">
                      {target && (
                        <Button
                          type="button"
                          variant="primary"
                          className="primary-button"
                          aria-label={manageLabel}
                          onClick={() => onViewChange(target)}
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
                          aria-label={docLabel}
                          title={docLabel}
                          onClick={documentation.onSelect}
                        >
                          <documentation.icon size={16} aria-hidden="true" />
                        </Button>
                      )}
                      {installed && (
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
                      )}
                    </Actions>
                  </div>
                );
              })}
              {!inventory && node.loading && (
                <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
              )}
            </Panel>
          )}
          {system.installations.map((installed) => (
            <SystemRuntime
              key={installed.herd ? 'herd' : 'system'}
              installed={installed}
              state={system}
              blocked={Boolean(blocked || portableWorking || consoleRuntime.working)}
            />
          ))}
          {isNode && (
            <NodePackageManagers
              state={managers}
              blocked={Boolean(
                blocked ||
                  node.working ||
                  go.working ||
                  rust.working ||
                  python.working ||
                  system.working ||
                  consoleRuntime.working,
              )}
            />
          )}
        </div>
      </ConsoleRuntimeContext.Provider>
    </div>
  );
}
