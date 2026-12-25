import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppView } from '../src/App';
import { APP_VERSION } from '../src/brand';
import { ConfirmDialog } from '../src/components/dialogs/ConfirmDialog';
import { Addons, type AddonsView } from '../src/components/pages/Addons';
import {
  checkAppUpdate,
  checkModuleUpdates,
  createProject,
  deleteBackup,
  deleteProject,
  discoverOsPanel,
  fetchOverviewMetrics,
  getGlobalProjectEngines,
  getNodePackageManagers,
  getProjectActivity,
  getProjectModuleOptions,
  importDockerProject,
  installModuleUpdate,
  listMail,
  listModuleProfiles,
  pickDockerComposeFile,
  previewDockerImport,
  previewProjectDocker,
  refreshService,
  removeModule,
  restoreModule,
} from '../src/demo/adapter';
import DemoApp from '../src/demo/DemoApp';
import en from '../src/demo/locales/en.json';
import ru from '../src/demo/locales/ru.json';
import { demoDicts, demoLanguages, demoTitle } from '../src/demo/localization';
import { getDemoNodeVersions, updateDemoNodeVersions } from '../src/demo/nodeVersions';
import { DemoViewSync, demoStorage } from '../src/demo/runtime';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import {
  getSystemRuntime,
  openAddonFolder,
  openAddonTerminal,
  openInBrowser,
  openPythonTerminal,
  openRustAddon,
  readProjectFile,
  readProjectWorkspace,
  saveProjectFile,
} from '../src/ospanel';
import {
  colorForTag,
  knownProjectTags,
  PROJECT_TAGS_KEY,
  readProjectTagColors,
  readProjectTags,
} from '../src/projectTags';
import { PROJECT_TEMPLATES } from '../src/projectTemplates';
import { setBrowserStorage, settingsStorage } from '../src/settingsStorage';

const initialNodeVersions = getDemoNodeVersions();

vi.mock('../src/ospanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ospanel')>();
  return {
    ...actual,
    askConfirm: actual.requestAppConfirm,
    getAddons: async () => (await import('../src/demo/adapter')).getAddons(),
    getConsoleRuntime: async (...args: Parameters<typeof actual.getConsoleRuntime>) =>
      (await import('../src/demo/adapter')).getConsoleRuntime(...args),
    setConsoleRuntime: async (...args: Parameters<typeof actual.setConsoleRuntime>) =>
      (await import('../src/demo/adapter')).setConsoleRuntime(...args),
    openAddonFolder: vi.fn(),
    openAddonTerminal: vi.fn().mockResolvedValue(undefined),
    openInBrowser: vi.fn().mockResolvedValue(undefined),
    getNodeReleases: async () => (await import('../src/demo/adapter')).getNodeReleases(),
    getNodePackageManagerDetails: async () =>
      (await import('../src/demo/adapter')).getNodePackageManagerDetails(),
    getNodePackageManagerReleases: async () =>
      (await import('../src/demo/adapter')).getNodePackageManagerReleases(),
    changeNodePackageManager: async (...args: Parameters<typeof actual.changeNodePackageManager>) =>
      (await import('../src/demo/adapter')).changeNodePackageManager(...args),
    getGoVersions: async () => (await import('../src/demo/adapter')).getGoVersions(),
    getGoReleases: async () => (await import('../src/demo/adapter')).getGoReleases(),
    getPythonVersions: async () => (await import('../src/demo/adapter')).getPythonVersions(),
    getPythonReleases: async () => (await import('../src/demo/adapter')).getPythonReleases(),
    openPythonTerminal: vi.fn().mockResolvedValue(undefined),
    changePythonVersion: async (...args: Parameters<typeof actual.changePythonVersion>) =>
      (await import('../src/demo/adapter')).changePythonVersion(...args),
    getRustAddon: async () => (await import('../src/demo/adapter')).getRustAddon(),
    getRustReleases: async () => (await import('../src/demo/adapter')).getRustReleases(),
    openRustAddon: vi.fn().mockResolvedValue(undefined),
    getSystemRuntime: vi.fn(async (...args: Parameters<typeof actual.getSystemRuntime>) =>
      (await import('../src/demo/adapter')).getSystemRuntime(...args),
    ),
    updateSystemRuntime: async (...args: Parameters<typeof actual.updateSystemRuntime>) =>
      (await import('../src/demo/adapter')).updateSystemRuntime(...args),
    setSystemNodePrimary: async (...args: Parameters<typeof actual.setSystemNodePrimary>) =>
      (await import('../src/demo/adapter')).setSystemNodePrimary(...args),
    setSystemGoPrimary: async (...args: Parameters<typeof actual.setSystemGoPrimary>) =>
      (await import('../src/demo/adapter')).setSystemGoPrimary(...args),
    changeRustAddon: async (...args: Parameters<typeof actual.changeRustAddon>) =>
      (await import('../src/demo/adapter')).changeRustAddon(...args),
    changeGoVersion: async (...args: Parameters<typeof actual.changeGoVersion>) =>
      (await import('../src/demo/adapter')).changeGoVersion(...args),
    changeNodeVersion: async (...args: Parameters<typeof actual.changeNodeVersion>) =>
      (await import('../src/demo/adapter')).changeNodeVersion(...args),
  };
});

afterEach(() => {
  cleanup();
  updateDemoNodeVersions(() => initialNodeVersions);
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-ui-palette');
  document.documentElement.style.cssText = '';
  document.title = '';
  setBrowserStorage();
  localStorage.removeItem('workshop-test');
  demoStorage.removeItem('workshop-test');
});

function DemoAddons() {
  const [view, setView] = useState<AddonsView>('addons');
  return <Addons notify={vi.fn()} view={view} onViewChange={setView} />;
}

function renderAddons(lang: keyof typeof demoDicts = 'en') {
  const dict = { ...embeddedDict(lang), ...demoDicts[lang] };
  const t = makeTranslator(dict, dict);
  return render(
    <I18nContext.Provider value={{ lang, t, plural: makePlural(t, lang, dict) }}>
      <DemoAddons />
      <ConfirmDialog />
    </I18nContext.Provider>,
  );
}

describe('demo isolation and navigation', () => {
  it('adds and removes a package manager from project choices and protects the bundled npm', async () => {
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: 'Node.js' }));
    const install = await screen.findByRole('button', { name: 'Install Yarn' });
    const versions = await screen.findByRole('heading', { name: 'Node.js versions' });
    const managers = screen.getByRole('heading', { name: 'Package managers' });
    expect(versions.compareDocumentPosition(managers)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await waitFor(() => expect(install).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Update pnpm' })).toBeEnabled();
    expect(screen.queryByText('Installed outside OSP Control')).not.toBeInTheDocument();
    expect(screen.getByText('10.18.3')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove pnpm' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove npm' })).toBeDisabled();
    expect(await getNodePackageManagers()).not.toContain('yarn');

    fireEvent.click(install);
    const remove = await screen.findByRole('button', { name: 'Remove Yarn' });
    expect(screen.getByRole('checkbox', { name: 'Yarn' })).toBeChecked();
    expect(await getNodePackageManagers()).toContain('yarn');

    fireEvent.click(remove);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
    expect(await screen.findByRole('button', { name: 'Install Yarn' })).toBeEnabled();
    expect(await getNodePackageManagers()).not.toContain('yarn');

    fireEvent.click(screen.getByRole('button', { name: 'Update pnpm' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Update pnpm' })).not.toBeInTheDocument(),
    );
    expect(screen.getByText('10.19.0', { exact: true })).toBeInTheDocument();
  });

  it('offers a newer patch release than the installed application version', async () => {
    const [major, minor, patch] = APP_VERSION.split(/[.+-]/);
    const { version } = await checkAppUpdate();
    const [offeredMajor, offeredMinor, offeredPatch] = version.split('.');
    expect([offeredMajor, offeredMinor]).toEqual([major, minor]);
    expect(BigInt(offeredPatch)).toBeGreaterThan(BigInt(patch));
  });

  it('shows the add-on version and opens the documentation for that add-on', async () => {
    renderAddons();
    const nvm = (await screen.findByText('Node.js (NVM)')).closest<HTMLElement>('.addon-row');
    const libwebp = screen.getByText('Libwebp').closest<HTMLElement>('.addon-row');
    if (!nvm || !libwebp) throw new Error('Expected add-on rows');
    expect(within(nvm).getByText('1.1.12')).toBeInTheDocument();
    expect(within(libwebp).getByText('1.6.0')).toBeInTheDocument();
    expect(within(libwebp).queryByRole('button', { name: 'Documentation' })).not.toBeInTheDocument();
    fireEvent.click(within(nvm).getByRole('button', { name: 'Documentation' }));
    expect(openInBrowser).toHaveBeenCalledExactlyOnceWith('https://addon.example/nvm/');
  });

  it('opens the folder of the selected add-on through the desktop adapter', async () => {
    renderAddons();
    const addon = (await screen.findByText('MongoShell')).closest<HTMLElement>('.addon-row');
    if (!addon) throw new Error('Expected an add-on row');
    const button = within(addon).getByRole('button', { name: 'Open folder' });
    expect(button).toHaveAttribute('title', 'Open folder');
    fireEvent.click(button);
    expect(openAddonFolder).toHaveBeenCalledExactlyOnceWith('MongoShell');
  });

  it('installs portable Rust and changes the default toolchain through its add-on page', async () => {
    renderAddons();
    fireEvent.click(screen.getByRole('button', { name: 'Manage Rust versions' }));
    expect(await screen.findByText('1.94.0')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update system Rust' }));
    expect(await screen.findByText('1.95.0')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Install portable Rust' }));
    const stable = 'stable-x86_64-pc-windows-msvc';
    const pinned = '1.75.0-x86_64-pc-windows-msvc';
    expect(await screen.findByRole('button', { name: `Remove ${stable}` })).toBeDisabled();
    expect(await screen.findByText('1.96.0')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('textbox', { name: /^Channel or version/ }), {
      target: { value: '1.75.0' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    fireEvent.click(await screen.findByRole('button', { name: `Set as default ${pinned}` }));
    expect(await screen.findByRole('button', { name: `Set as default ${stable}` })).toBeEnabled();
    expect(screen.getByRole('button', { name: `Remove ${pinned}` })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Update Rust' })).toBeEnabled();
    const terminal = screen.getByRole('button', { name: 'Open terminal' });
    expect(terminal).toBeEnabled();
    fireEvent.click(terminal);
    expect(openRustAddon).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('tab', { name: 'All add-ons' }));
    const row = (await screen.findByText('1.75.0')).closest<HTMLElement>('.addon-row');
    if (!row) throw new Error('Expected the installed Rust add-on row');
    expect(within(row).getByRole('button', { name: 'Manage Rust versions' })).toBeEnabled();
    expect(within(row).getByRole('button', { name: 'Open folder' })).toBeEnabled();
    fireEvent.click(within(row).getByRole('button', { name: 'Documentation' }));
    expect(openInBrowser).toHaveBeenLastCalledWith('https://doc.rust-lang.org/book/');
  });

  it('selects and clears a Windows Python version independently of the OSPanel default', async () => {
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    const select = await screen.findByRole('button', { name: 'Set as Windows default 3.13.17' });
    fireEvent.click(select);
    const clear = await screen.findByRole('button', { name: 'Clear Windows default 3.13.17' });
    expect(screen.getByText(/^Default version ·/)).toHaveTextContent('3.14.9');
    expect(screen.getByRole('button', { name: 'Remove 3.13.17' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Set as Windows default 3.15.3' })).not.toBeInTheDocument();
    fireEvent.click(clear);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove 3.13.17' })).toBeEnabled());
  });

  it('keeps older portable Python versions when updating or switching the default', async () => {
    renderAddons();
    fireEvent.click(screen.getByRole('button', { name: 'Manage Python versions' }));
    const update = await screen.findByRole('button', { name: 'Update 3.14.11' });
    expect(screen.getByRole('button', { name: 'Remove 3.14.9' })).toBeDisabled();
    fireEvent.click(update);
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.getByText(/^Default version ·/)).toHaveTextContent('3.14.11'));
    expect(screen.getByRole('button', { name: 'Remove 3.14.9' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Set as default 3.13.17' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.getByText(/^Default version ·/)).toHaveTextContent('3.13.17'));
    expect(screen.queryByRole('combobox', { name: 'Other releases' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Install 3.15.3' }));
    expect(await screen.findByRole('button', { name: 'Set as default 3.15.3' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove 3.14.11' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Remove 3.14.11' })).not.toBeInTheDocument(),
    );
    const rollback = screen.getByRole('button', { name: 'Set as default 3.14.9' });
    fireEvent.click(rollback);
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove 3.14.9' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'Remove 3.15.3' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Remove 3.15.3' })).not.toBeInTheDocument(),
    );
  });

  it.each([
    ['ru', 'https://docs.python.org/ru/3/'],
    ['uk', 'https://docs.python.org/ru/3/'],
    ['be', 'https://docs.python.org/ru/3/'],
    ['en', 'https://docs.python.org/3/'],
  ] as const)('opens the appropriate Python documentation for %s', async (lang, url) => {
    renderAddons(lang);
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    fireEvent.click(
      await screen.findByRole('button', { name: embeddedDict(lang)['services.documentation'] }),
    );
    expect(openInBrowser).toHaveBeenLastCalledWith(url);
  });

  it.each([
    ['Go', 'go'],
    ['Node.js', 'node'],
  ] as const)('opens the %s console from the version table footer', async (tab, runtime) => {
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: tab }));
    const terminal = await screen.findByRole('button', { name: 'Open terminal' });
    await waitFor(() => expect(terminal).toBeEnabled());
    expect(terminal.nextElementSibling).toBe(screen.getByRole('button', { name: 'Documentation' }));
    fireEvent.click(terminal);
    expect(openAddonTerminal).toHaveBeenCalledWith(runtime);
  });

  it('opens the Python console from the footer before the documentation button', async () => {
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    const terminal = await screen.findByRole('button', { name: 'Open terminal' });
    const documentation = screen.getByRole('button', { name: 'Documentation' });
    expect(terminal.parentElement).toBe(documentation.parentElement);
    expect(terminal.nextElementSibling).toBe(documentation);
    const versions = screen.getByRole('list', { name: 'Python versions' });
    expect(versions.compareDocumentPosition(terminal)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(terminal);
    expect(openPythonTerminal).toHaveBeenCalledOnce();
  });

  it('updates a detected system runtime from its tab alongside portable versions', async () => {
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: 'Node.js' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Update system Node.js' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(() => expect(screen.getByText(/^System Node\.js ·/)).toHaveTextContent('24.4.0'));
    expect(await screen.findByRole('heading', { name: 'Node.js versions' })).toBeInTheDocument();
  });

  it.each([
    ['Go', 'System Go'],
    ['Rust', 'System Rust'],
  ])('selects and clears the system %s installation as the add-on default', async (tab, label) => {
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: tab }));
    const row = within(await screen.findByRole('group', { name: label }));
    fireEvent.click(row.getByRole('button', { name: 'Set as default' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await row.findByRole('button', { name: 'Clear default version' })).toBeEnabled();
    fireEvent.click(row.getByRole('button', { name: 'Clear default version' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await row.findByRole('button', { name: 'Set as default' })).toBeEnabled();
  });

  it('switches the default OSPanel project runtime between system Node.js and Herd at the same version', async () => {
    const {
      getGlobalProjectEngines,
      getSystemRuntime: demoRuntimes,
      updateSystemRuntime,
    } = await import('../src/demo/adapter');
    const [system] = await demoRuntimes('node');
    await updateSystemRuntime('node', system.version);
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: 'Node.js' }));
    const systemRow = within(await screen.findByRole('group', { name: /^System Node\.js$/ }));
    const herdRow = within(await screen.findByRole('group', { name: 'Node.js from Laravel Herd' }));
    expect(systemRow.getByText('24.4.0')).toBeInTheDocument();
    expect(herdRow.getByText('24.4.0')).toBeInTheDocument();
    expect(herdRow.queryByRole('button', { name: 'Update system Node.js' })).toBeNull();
    fireEvent.click(systemRow.getByRole('button', { name: 'Set as default' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await systemRow.findByRole('button', { name: 'Clear default version' })).toBeEnabled();
    expect((await getGlobalProjectEngines()).nodeEngine).toBe('Node-system');
    fireEvent.click(herdRow.getByRole('button', { name: 'Set as default' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await herdRow.findByRole('button', { name: 'Clear default version' })).toBeEnabled();
    expect(systemRow.getByRole('button', { name: 'Set as default' })).toBeEnabled();
    expect((await getGlobalProjectEngines()).nodeEngine).toBe('Node-system');
    fireEvent.click(herdRow.getByRole('button', { name: 'Clear default version' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    await waitFor(async () => expect((await getGlobalProjectEngines()).nodeEngine).toBe(''));
  });

  it('shows the latest installed Herd release alongside the active and default releases', async () => {
    vi.mocked(getSystemRuntime).mockResolvedValueOnce([
      {
        version: '24.24.0',
        updater: null,
        herd: true,
        canMakePrimary: true,
        primary: false,
        herdActiveVersion: '24.22.3',
        herdPrimaryVersion: '24.22.1',
      },
    ]);
    renderAddons();
    fireEvent.click(screen.getByRole('tab', { name: 'Node.js' }));
    const herd = within(await screen.findByRole('group', { name: 'Node.js from Laravel Herd' }));
    expect(herd.getByText('24.24.0')).toBeInTheDocument();
    expect(herd.getByText('Active in NVM · 24.22.3')).toBeInTheDocument();
    expect(herd.getByText('OSPanel default · 24.22.1')).toBeInTheDocument();
    expect(herd.getByRole('button', { name: 'Set as default' })).toBeEnabled();
    expect(herd.getByRole('button', { name: 'Clear default version' })).toBeEnabled();
    expect(herd.queryByRole('button', { name: 'Update system Node.js' })).toBeNull();
  });

  it('installs an additional Go version, switches the default and removes the inactive version', async () => {
    renderAddons();
    fireEvent.click(await screen.findByRole('button', { name: 'Manage Go versions' }));
    await screen.findByRole('heading', { name: 'Go' });
    expect(screen.getByRole('button', { name: 'Remove 1.25.5' })).toBeDisabled();

    fireEvent.click(await screen.findByRole('button', { name: 'Install 1.26.2' }));
    expect(await screen.findByRole('button', { name: 'Set as default 1.26.2' })).toBeEnabled();
    expect(screen.getByText(/^Default version/)).toHaveTextContent('1.25.5');

    fireEvent.click(screen.getByRole('button', { name: 'Set as default 1.26.2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await screen.findByRole('button', { name: 'Set as default 1.25.5' })).toBeEnabled();
    expect(screen.getByText(/^Default version/)).toHaveTextContent('1.26.2');

    fireEvent.click(screen.getByRole('button', { name: 'Set as default 1.25.5' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await screen.findByRole('button', { name: 'Set as default 1.26.2' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove 1.26.2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await screen.findByRole('button', { name: 'Install 1.26.2' })).toBeEnabled();
  });

  it.each(['24.x', '22.x'])(
    'replaces the installed Node.js release with %s as the default branch',
    async (primary) => {
      vi.useFakeTimers();
      await act(async () => {
        renderAddons();
      });

      expect(screen.getByRole('heading', { name: 'Add-ons' })).toBeInTheDocument();
      expect(screen.queryByRole('list', { name: 'Node.js versions' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Manage versions' }));

      if (primary === '22.x') {
        fireEvent.click(screen.getByRole('button', { name: 'Set as default 22.23.5' }));
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: 'OK' }));
        });
      }
      fireEvent.click(screen.getByRole('button', { name: 'Update 24.22.3' }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'OK' }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('tab', { name: 'Go' }));
      });
      expect(screen.getByRole('button', { name: 'Install 1.26.2' })).toBeDisabled();
      fireEvent.click(screen.getByRole('tab', { name: 'Node.js' }));
      expect(within(screen.getByRole('tabpanel')).getByRole('status')).toHaveTextContent(
        'Updating Node.js to 24.22.3…',
      );
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      const versions = within(screen.getByRole('list', { name: 'Node.js versions' }));
      expect(versions.getAllByRole('listitem')).toHaveLength(3);
      expect(versions.queryByText('24.22.2')).toBeNull();
      expect(versions.queryByRole('button', { name: 'Update 24.22.3' })).toBeNull();
      expect(versions.getByRole('button', { name: 'Install 26.13.1' })).toBeEnabled();
      expect(versions.getByRole('button', { name: 'Remove 22.23.5' })).toBeInTheDocument();
      expect(screen.getByText(/^Default version/)).toHaveTextContent(
        primary === '24.x' ? '24.22.3' : '22.23.5',
      );
      await expect(getGlobalProjectEngines()).resolves.toMatchObject({
        nodeEngine: primary === '24.x' ? 'Node-24.22.3' : 'Node-22.23.5',
      });
      await expect(getProjectModuleOptions()).resolves.toMatchObject({
        nodeEngines: ['Node-22.23.5', 'Node-24.22.3'],
      });
      if (primary === '24.x') {
        expect(versions.getByRole('button', { name: 'Remove 24.22.3' })).toBeDisabled();
      } else {
        expect(versions.getByRole('button', { name: 'Set as default 24.22.3' })).toBeEnabled();
      }
    },
  );

  it('clears the Node.js default while keeping both installed versions available', async () => {
    renderAddons();
    fireEvent.click(await screen.findByRole('button', { name: 'Manage versions' }));
    expect(await screen.findByRole('button', { name: 'Update 24.22.3' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Remove 24.22.2' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Clear default version' }));
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));

    expect(await screen.findByText('not set')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear default version' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove 24.22.2' })).toBeEnabled();
    await expect(getGlobalProjectEngines()).resolves.toMatchObject({ nodeEngine: '' });
    await expect(getProjectModuleOptions()).resolves.toMatchObject({
      nodeEngines: ['Node-22.23.5', 'Node-24.22.2'],
    });
  });

  it('shows a gradual download and an installation phase before publishing the updated module', async () => {
    vi.useFakeTimers();
    let downloadStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      downloadStarted = resolve;
    });
    const progress = vi.fn().mockImplementationOnce(downloadStarted);
    const updating = installModuleUpdate('Apache', '2.4.63', null, progress);
    await Promise.race([started, updating]);
    expect(progress).toHaveBeenLastCalledWith({ phase: 'download', received: 0, total: 24_000_000 });
    await vi.advanceTimersByTimeAsync(700);
    expect(progress).toHaveBeenLastCalledWith({ phase: 'download', received: 8_000_000, total: 24_000_000 });
    await vi.advanceTimersByTimeAsync(2200);
    expect(progress).toHaveBeenLastCalledWith({ phase: 'install' });
    const beforeInstall = await checkModuleUpdates();
    expect(beforeInstall.find(({ name }) => name === 'Apache')?.available).toBe('2.4.63');
    await vi.runAllTimersAsync();
    await expect(updating).resolves.toBe('2.4.63');
    const updated = await checkModuleUpdates();
    expect(updated.find(({ name }) => name === 'Apache')).toMatchObject({
      installed: '2.4.63',
      available: null,
    });
  });

  it('previews connections and independent updates for the installed PHP branches', async () => {
    vi.useFakeTimers();
    const snapshot = await discoverOsPanel();
    const runtimes = snapshot.services.filter(({ kind }) => kind === 'runtime');
    const options = await getProjectModuleOptions();
    expect(runtimes.map(({ name }) => name)).toEqual(options.phpEngines);
    expect(runtimes.map(({ name }) => name)).toContain('PHP-8.0');
    expect(runtimes.map(({ name }) => name)).not.toContain('PHP');
    for (const { name, port, connection } of runtimes) {
      expect(port).toBe(':9000');
      expect(connection).toEqual({ host: name, port: 9000 });
    }
    const { openPorts } = await fetchOverviewMetrics();
    expect(openPorts).toEqual(
      expect.arrayContaining([
        { module: 'PHP-8.3', address: 'PHP-8.3:9000' },
        { module: 'PHP-8.4', address: 'PHP-8.4:9000' },
      ]),
    );

    const updates = await checkModuleUpdates();
    const php80 = updates.find(({ name }) => name === 'PHP-8.0');
    const php83 = updates.find(({ name }) => name === 'PHP-8.3');
    expect(php80).toMatchObject({ installed: '8.0.29', available: '8.0.30' });
    expect(php83).toMatchObject({ installed: '8.3.14', available: '8.3.15' });

    await expect(refreshService('PHP-8.0', 'start')).resolves.toMatchObject({ status: 'running' });
    expect((await getProjectModuleOptions()).moduleStatuses['PHP-8.0']).toBe('running');
    const updating = installModuleUpdate('PHP-8.0', '8.0.30', null, vi.fn());
    await vi.runAllTimersAsync();
    await expect(updating).resolves.toBe('8.0.30');
    expect((await checkModuleUpdates()).find(({ name }) => name === 'PHP-8.0')).toMatchObject({
      installed: '8.0.30',
      available: null,
    });
    expect((await checkModuleUpdates()).find(({ name }) => name === 'PHP-8.3')).toEqual(php83);
    await expect(refreshService('PHP-8.0', 'stop')).resolves.toMatchObject({ status: 'stopped' });
  });

  it('provides both factory and source profile data in the workshop', async () => {
    const { active, factoryData, profiles } = await listModuleProfiles('PHP-8.3');
    expect(factoryData).toBe(true);
    expect(profiles.find(({ name }) => name === active)?.hasData).toBe(true);
  });

  it('offers restoration only while the removed module has an archive', async () => {
    await removeModule('Bind');
    const removed = await discoverOsPanel();
    expect(removed.services.some(({ name }) => name === 'Bind')).toBe(false);
    const archive = removed.removedModules.find(({ name }) => name === 'Bind');
    if (!archive) throw new Error('Expected a module backup');
    await restoreModule(archive.backupId);
    const restored = await discoverOsPanel();
    expect(restored.services.find(({ name }) => name === 'Bind')?.status).toBe('stopped');
    expect(restored.removedModules).not.toContainEqual(archive);
    await deleteBackup(archive.backupId);
    await expect(restoreModule(archive.backupId)).rejects.toThrow('err.invalidBackupId');
  });

  it('keeps preview preferences separate from persistent browser settings', () => {
    localStorage.setItem('workshop-test', 'persistent');
    setBrowserStorage(demoStorage);
    settingsStorage.setItem('workshop-test', 'preview');
    expect(settingsStorage.getItem('workshop-test')).toBe('preview');
    expect(localStorage.getItem('workshop-test')).toBe('persistent');
    demoStorage.removeItem('workshop-test');
    expect(demoStorage.getItem('workshop-test')).toBeNull();
    expect(localStorage.getItem('workshop-test')).toBe('persistent');
  });

  it('creates exactly one project from every bundled starter', async () => {
    const { projects } = await discoverOsPanel();
    expect(projects.map(({ domain }) => domain)).toEqual(PROJECT_TEMPLATES.map(({ id }) => `${id}.test`));
    await expect(fetchOverviewMetrics()).resolves.toMatchObject({ projectsTotal: projects.length });
    await expect(getProjectActivity(['empty.test', 'static.test'])).resolves.toEqual([
      { domain: 'empty.test', status: 'empty', modifiedAt: null, lastFile: null },
      {
        domain: 'static.test',
        status: 'ready',
        modifiedAt: expect.any(Number),
        lastFile: expect.any(String),
      },
    ]);
    for (const [index, template] of PROJECT_TEMPLATES.entries()) {
      const { content, installers, nodeStarterId } = await readProjectWorkspace(projects[index]);
      expect(content).toContain(`project_root = ${template.projectRoot}\n`);
      if (template.starter?.manifest.install) expect(installers?.[template.id]).toBe('pending');
      if (template.starter?.manifest.nodeTools)
        expect(nodeStarterId).toBe(template.starter.manifest.install?.nodeScaffold ? undefined : template.id);
    }
  });

  it('rejects occupied demo domains and aliases before creating or importing files', async () => {
    const { projects } = await discoverOsPanel();
    const existing = projects.find(({ domain }) => domain === 'static.test');
    if (!existing) throw new Error('Missing demo static project');
    const original = await readProjectFile(existing, 'project.ini');
    const occupied = (domain: string) => ({ message: 'err.projectExists', params: { domain } });
    await expect(createProject({ domain: ' STATIC.test ' })).rejects.toMatchObject(occupied('static.test'));
    await expect(createProject({ domain: 'www.static.test' })).rejects.toMatchObject(
      occupied('www.static.test'),
    );
    expect(await readProjectFile(existing, 'project.ini')).toBe(original);
    const compose = await pickDockerComposeFile();
    const { revision } = await previewDockerImport(compose);
    const onProgress = vi.fn();
    await expect(importDockerProject(compose, 'static.test', revision, onProgress)).rejects.toMatchObject(
      occupied('static.test'),
    );
    expect(onProgress).not.toHaveBeenCalled();

    const domain = 'test-project.test';
    const ini = '[test-project.test]\n[shared.test]\nserver_aliases = shop.{host} *.preview.test\n';
    try {
      const created = await createProject({ domain });
      await saveProjectFile({ ...created, type: created.http }, 'project.ini', null, ini);
      for (const name of [domain, 'shared.test', 'shop.shared.test', 'api.preview.test']) {
        await expect(createProject({ domain: name })).rejects.toMatchObject(occupied(name));
      }
    } finally {
      await deleteProject(domain);
    }
    await expect(createProject({ domain })).resolves.toMatchObject({ domain });
    await deleteProject(domain);
  });

  it('uses existing demo projects for mail labels and filters them before pagination', async () => {
    const { projects } = await discoverOsPanel();
    const inbox = await listMail(0, '');
    if (inbox.status !== 'ready') throw new Error('Expected demo mail');
    const labelled = inbox.messages.filter(({ projectDomain }) => !!projectDomain);
    expect(labelled.length).toBeGreaterThan(1);
    for (const { projectDomain } of labelled) {
      expect(projects.some(({ domain }) => domain === projectDomain)).toBe(true);
    }

    const filtered = await listMail(0, 'welcome', 'wordpress.test');
    expect(filtered).toMatchObject({
      status: 'ready',
      total: 1,
      messages: [{ projectDomain: 'wordpress.test' }],
    });
    await expect(listMail(1, 'welcome', 'wordpress.test')).resolves.toMatchObject({ total: 1, messages: [] });
  });

  it('previews Docker export for every demo project with its own services and files', async () => {
    const { projects } = await discoverOsPanel();
    for (const project of projects) {
      const template = PROJECT_TEMPLATES.find(({ id }) => `${id}.test` === project.domain);
      expect(template).toBeDefined();
      const preview = await previewProjectDocker(project, { source: 'applied' });
      expect(preview.webServer.name, project.domain).toBe(project.type);
      const webConfig = project.type === 'Nginx' ? 'nginx.conf' : 'apache.conf';
      expect(preview.files[webConfig]).toContain(project.domain);
      expect(preview.files['compose.yaml']).toContain(preview.webServer.image);
      expect(preview.files['compose.yaml']).toContain(`./${webConfig}:`);
      expect(preview.files['compose.yaml']).toContain(`127.0.0.1:\${OSP_HTTP_PORT:-0}:80`);
      expect(preview.files['.env.example']).toContain('OSP_HTTP_PORT=0\n');
      expect(preview.warnings.map(({ code }) => code)).toContain('dockerExport.demoPreview');
      expect(Boolean(preview.php)).toBe(template?.php);
      if (preview.php) {
        expect(preview.files['compose.yaml']).toContain(`image: ${preview.php.image}`);
        const [comment, ...extensions] = preview.files['php-extensions.txt'].trimEnd().split('\n');
        expect(comment).toMatch(/^# .*docker compose run --rm --no-deps php php -m$/);
        expect(extensions).toEqual(preview.phpExtensions);
        expect(preview.phpExtensions).toEqual(expect.arrayContaining(['pdo_pgsql', 'pgsql']));
        expect(preview.files['php.Dockerfile']).toBeUndefined();
      }
      if (template?.settings.backend_enabled === 'on') {
        expect(preview.node?.command).toEqual(['node', './server.mjs']);
        expect(preview.files[webConfig]).toContain(`http://app:${preview.node?.backendPort}`);
      } else {
        const root = template?.webRoot?.replace('{base_dir}\\', '').replace(/\\/g, '/') || '.';
        expect(preview.node).toBeNull();
        expect(preview.webRoot).toBe(root);
        if (template?.node) {
          expect(preview.warnings).toContainEqual({
            code: 'dockerExport.demoBuild',
            params: { root, runtime: expect.stringMatching(/^Node\.js /) },
          });
        }
      }
      const defaultDatabase = template?.starter?.manifest.database.defaultEngine;
      if (defaultDatabase === 'mysql') {
        expect(preview.database?.module.image).toBe('mysql:8.4');
        expect(preview.files['.env.example']).toContain(`OSP_DB_NAME=${template?.id}_demo`);
      } else {
        expect(preview.database).toBeNull();
        expect(preview.files['compose.yaml']).not.toContain('  db:');
        if (defaultDatabase === 'sqlite') {
          expect(preview.warnings).toContainEqual({ code: 'dockerExport.sqlite' });
        }
      }
    }
    const wordpress = projects.find(({ domain }) => domain === 'wordpress.test');
    if (!wordpress) throw new Error('Missing WordPress demo project');
    const mariadb = await previewProjectDocker(wordpress, { source: 'saved', database: 'MariaDB-11.8' });
    expect(mariadb.database?.module.image).toBe('mariadb:11.8');
    expect(mariadb.files['compose.yaml']).toContain('MARIADB_ROOT_PASSWORD');
  });

  it('gives every demo project English tags with distinct colors in the Russian interface', async () => {
    setBrowserStorage(demoStorage);
    const { projects } = await discoverOsPanel();
    const tags = readProjectTags(PROJECT_TAGS_KEY);
    const colors = readProjectTagColors(PROJECT_TAGS_KEY);
    expect(Object.keys(tags).sort()).toEqual(projects.map(({ domain }) => domain).sort());
    expect(demoStorage.getItem('ospanel.lang')).toBe('ru');
    const names = knownProjectTags(tags);
    expect(names).toEqual([
      'API',
      'Backend',
      'Blog',
      'Client',
      'Development',
      'Docs',
      'Forum',
      'Landing page',
      'Maintenance',
      'Prototype',
      'Sandbox',
      'Store',
    ]);
    const assignedColors = names.map((tag) => colorForTag(colors, tag));
    expect(assignedColors).not.toContain(undefined);
    expect(new Set(assignedColors).size).toBe(assignedColors.length);
    expect(tags['flarum.test']).toContain('Forum');
    expect(tags['smf.test']).toContain('Forum');
  });

  it.each([
    ['flarum.test', 'config.php', 'flarum_demo.sqlite'],
    ['laravel.test', '.env.example', 'APP_ENV=local'],
    ['smf.test', 'public/Settings.php', "$boardurl = 'http://smf.test';"],
    ['symfony.test', '.env', 'APP_ENV=dev'],
    ['vitepress.test', '.vitepress/config.ts', 'defineConfig'],
    ['wordpress.test', 'public/wp-config.php', "define('DB_NAME', 'wordpress_demo');"],
  ])('exposes the populated application file for %s', async (domain, file, expectedContent) => {
    const { projects } = await discoverOsPanel();
    const project = projects.find((item) => item.domain === domain);
    if (!project) throw new Error(`Missing demo project ${domain}`);
    await expect(readProjectWorkspace(project)).resolves.toMatchObject({
      applicationFiles: expect.arrayContaining([file]),
    });
    await expect(readProjectFile(project, file)).resolves.toContain(expectedContent);
  });

  it.each([
    ['wordpress.test', 'public/uploads/.user.ini', 'memory_limit = 128M'],
    ['wordpress.test', 'public/.user.ini', 'upload_max_filesize = 32M'],
    ['wordpress.test', 'nginx/wordpress.test.conf', 'env/wordpress.test.conf'],
    ['wordpress.test', 'apache/wordpress.test.conf', 'Header set X-Demo-Project "wordpress.test"'],
    ['wordpress.test', 'caddy/wordpress.test.conf', 'php_fastcgi {php_engine}:9000'],
    ['wordpress.test', 'public/.htaccess', 'RewriteRule . /index.php'],
    ['symfony.test', 'public/.user.ini', 'log_errors = On'],
    ['php.test', 'public/.user.ini', 'post_max_size = 40M'],
  ])('exposes %s configuration %s with sample content', async (domain, file, expectedContent) => {
    const { projects } = await discoverOsPanel();
    const project = projects.find((item) => item.domain === domain);
    if (!project) throw new Error(`Missing demo project ${domain}`);
    const workspace = await readProjectWorkspace(project);
    expect(workspace.files).toContain(file);
    expect(workspace.files).not.toContain('.user.ini');
    expect(workspace.applicationFiles).not.toContain(file);
    await expect(readProjectFile(project, file)).resolves.toContain(expectedContent);
  });

  it('uses stable activity timestamps across several dates and times of day', async () => {
    const { projects } = await discoverOsPanel();
    const domains = projects.map(({ domain }) => domain);
    const activity = await getProjectActivity(domains);
    const dates = activity.flatMap(({ modifiedAt }) =>
      modifiedAt === null ? [] : [new Date(modifiedAt * 1000)],
    );
    expect(dates.every((date) => date.getTime() <= Date.now())).toBe(true);
    expect(new Set(dates.map((date) => date.toDateString())).size).toBeGreaterThanOrEqual(3);
    expect(new Set(dates.map((date) => date.getHours() * 60 + date.getMinutes())).size).toBeGreaterThan(3);
    await expect(getProjectActivity(domains)).resolves.toEqual(activity);
  });

  it('accepts only known pages and themes from the same-origin parent', () => {
    const state: AppView = {
      page: 'overview',
      addonsView: 'addons',
      theme: 'light',
      palette: 'custom',
      changePalette: vi.fn(),
      lang: 'ru',
      navigate: vi.fn(),
      changeTheme: vi.fn(),
      changeLang: vi.fn(),
    };
    render(<DemoViewSync state={state} />);
    expect(document.title).toBe(demoTitle('ru'));
    const send = (origin: string, data: Record<string, string>) =>
      fireEvent(
        window,
        new MessageEvent('message', {
          origin,
          source: window.parent,
          data: { type: 'osp-demo-control', ...data },
        }),
      );
    send('https://untrusted.example', { page: 'projects', theme: 'dark' });
    send(window.location.origin, { page: 'unknown', theme: 'unknown', lang: 'unknown' });
    expect(state.navigate).not.toHaveBeenCalled();
    expect(state.changeTheme).not.toHaveBeenCalled();
    expect(state.changeLang).not.toHaveBeenCalled();
    send(window.location.origin, { page: 'projects', theme: 'dark', lang: 'en' });
    expect(state.navigate).toHaveBeenCalledWith('projects');
    expect(state.changeTheme).toHaveBeenCalledWith('dark');
    expect(state.changeLang).toHaveBeenCalledWith('en');
    for (const lang of demoLanguages) {
      send(window.location.origin, { lang, palette: 'night' });
      expect(state.changeLang).toHaveBeenCalledWith(lang);
      expect(state.changePalette).toHaveBeenCalledWith('night');
    }
  });

  it('loads the actual application entry for each comparison theme', () => {
    window.history.replaceState(null, '', '/#page=projects&lang=en&mode=compare');
    const { container } = render(<DemoApp />);
    expect(screen.getByRole('heading', { name: demoTitle('en') })).toBeInTheDocument();
    expect(document.title).toBe(demoTitle('en'));
    const frames = Array.from(container.querySelectorAll('iframe'));
    expect(frames).toHaveLength(2);
    expect(frames.map((frame) => frame.getAttribute('src'))).toEqual([
      './demo-app.html?theme=light&page=projects&lang=en&palette=default',
      './demo-app.html?theme=dark&page=projects&lang=en&palette=default',
    ]);
    fireEvent(
      window,
      new MessageEvent('message', {
        origin: window.location.origin,
        source: frames[0].contentWindow,
        data: { type: 'osp-demo-state', page: 'configs' },
      }),
    );
    expect(screen.getByRole('combobox', { name: 'Page' })).toHaveValue('configs');
    expect(window.location.hash).toContain('page=configs');
  });

  it('compares both modes of a formerly dark-only preset and keeps mode controls enabled', () => {
    window.history.replaceState(null, '', '/#page=settings&lang=en&mode=compare&palette=night');
    const { container } = render(<DemoApp />);
    const frames = Array.from(container.querySelectorAll('iframe'));
    expect(frames.map((frame) => frame.getAttribute('src'))).toEqual([
      './demo-app.html?theme=light&page=settings&lang=en&palette=night',
      './demo-app.html?theme=dark&page=settings&lang=en&palette=night',
    ]);
    for (const name of ['Light', 'Dark', 'Compare themes'])
      expect(screen.getByRole('button', { name })).toBeEnabled();
    const palettes = screen.getByRole('combobox', { name: 'Color theme' });
    expect(palettes.querySelector('option[value="snowflakes"]')).toHaveTextContent('Snowflakes');
    expect(palettes.querySelector('option[value="light"]')).toBeNull();
    expect(palettes.querySelector('option[value="dark"]')).toBeNull();
  });

  it('synchronizes a preview language change with the toolbar and both comparison frames', () => {
    window.history.replaceState(null, '', '/#page=projects&lang=en&mode=compare');
    const { container } = render(<DemoApp />);
    const frames = Array.from(container.querySelectorAll('iframe'));
    const posts = frames.map((frame) => {
      if (!frame.contentWindow) throw new Error('Preview window is missing');
      return vi.spyOn(frame.contentWindow, 'postMessage');
    });
    const send = (origin: string, source: MessageEventSource | null, lang: string) =>
      fireEvent(
        window,
        new MessageEvent('message', {
          origin,
          source,
          data: { type: 'osp-demo-state', lang },
        }),
      );

    send('https://untrusted.example', frames[0].contentWindow, 'ru');
    send(window.location.origin, window, 'ru');
    send(window.location.origin, frames[0].contentWindow, 'unknown');
    const englishLanguageLabel = embeddedDict('en')['settings.languageTitle'];
    const russianLanguageLabel = embeddedDict('ru')['settings.languageTitle'];
    expect(screen.getByRole('combobox', { name: englishLanguageLabel })).toHaveValue('en');

    send(window.location.origin, frames[0].contentWindow, 'ru');
    expect(screen.getByRole('combobox', { name: russianLanguageLabel })).toHaveValue('ru');
    expect(screen.getByRole('heading', { name: demoTitle('ru') })).toBeInTheDocument();
    expect(document.title).toBe(demoTitle('ru'));
    expect(window.location.hash).toContain('lang=ru');
    expect(window.location.hash).toContain('page=projects');
    expect(document.documentElement.lang).toBe('ru');
    for (const post of posts)
      expect(post).toHaveBeenLastCalledWith(
        {
          type: 'osp-demo-control',
          page: 'projects',
          lang: 'ru',
          palette: 'default',
          theme: expect.any(String),
        },
        window.location.origin,
      );
    expect(Array.from(container.querySelectorAll('iframe'))).toEqual(frames);
    expect(screen.getByRole('link', { name: ru['demo.fullscreen'] })).toHaveAttribute(
      'href',
      './demo-app.html?page=projects&theme=light&lang=ru&palette=default',
    );

    fireEvent.change(screen.getByRole('combobox', { name: russianLanguageLabel }), {
      target: { value: 'en' },
    });
    expect(screen.getByRole('combobox', { name: englishLanguageLabel })).toHaveValue('en');
    for (const post of posts)
      expect(post).toHaveBeenLastCalledWith(
        expect.objectContaining({ type: 'osp-demo-control', lang: 'en' }),
        window.location.origin,
      );
  });

  it('keeps toolbar translations in parity', () => {
    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort());
    for (const dict of Object.values(demoDicts))
      expect(Object.keys(dict).sort()).toEqual(Object.keys(en).sort());
  });
});
