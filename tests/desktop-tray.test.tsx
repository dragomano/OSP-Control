import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OsPanelMenuDocument } from '../src/menu';
import type { OsPanelSnapshot } from '../src/ospanel';
import { DesktopTray } from '../src/tray/DesktopTray';

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  emitTo: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {}),
  discover: vi.fn(),
  refreshService: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ emitTo: native.emitTo }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: native.listen }),
}));
vi.mock('../src/ospanel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ospanel')>()),
  discoverOsPanel: native.discover,
  refreshService: native.refreshService,
}));

const snapshot: OsPanelSnapshot = {
  detected: true,
  panelRunning: true,
  version: '6.0.0',
  path: 'C:\\ExamplePanel',
  checkedAt: '',
  services: [{ name: 'PHP-8.4', version: '8.4', kind: 'runtime', status: 'running', port: '', detail: '' }],
  projects: [
    {
      domain: 'sample.test',
      path: 'C:\\ExamplePanel\\home\\sample.test',
      php: '8.4',
      type: 'PHP',
      ssl: false,
    },
  ],
  source: 'tauri',
};

const programs = { items: [{ id: 'editor', fields: { caption: 'Example Editor' } }], revision: '1' };

function openColdTray(
  readPrograms = async (): Promise<OsPanelMenuDocument> => ({ items: [], revision: '1' }),
) {
  native.invoke.mockImplementation(async (command: string) => {
    if (command === 'tray_context') return { mainAvailable: false, savedView: null };
    if (command === 'list_tray_programs') return readPrograms();
    if (command === 'begin_standalone_tray_action') return true;
  });
  native.discover.mockResolvedValue(snapshot);
  render(<DesktopTray />);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('runs module actions from a cold tray and refreshes the list without the main window', async () => {
  openColdTray();
  await screen.findByText('OSPanel is running');
  fireEvent.click(screen.getByRole('button', { name: /Modules/ }));
  native.discover.mockResolvedValue({
    ...snapshot,
    services: snapshot.services.map((service) => ({ ...service, status: 'stopped' })),
  });
  fireEvent.click(screen.getByRole('button', { name: 'Stop · PHP-8.4' }));
  await screen.findByRole('button', { name: 'Start · PHP-8.4' });
  expect(native.refreshService).toHaveBeenCalledWith('PHP-8.4', 'stop');
  expect(native.invoke).toHaveBeenCalledWith('end_standalone_tray_action', undefined);
  expect(native.emitTo).not.toHaveBeenCalled();
});

it('passes the chosen project to the native window opener from a cold tray', async () => {
  openColdTray();
  await screen.findByText('OSPanel is running');
  fireEvent.click(screen.getByRole('button', { name: /Projects/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Settings · sample.test' }));
  await waitFor(() => {
    expect(native.invoke).toHaveBeenCalledWith('tray_window_action', {
      action: 'project_settings',
      domain: 'sample.test',
    });
    expect(native.invoke).toHaveBeenCalledWith('end_standalone_tray_action', undefined);
  });
});

it('opens the configured project URL from a cold tray', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  native.invoke.mockImplementation(async (command: string) => {
    if (command === 'tray_context') return { mainAvailable: false, savedView: null };
    if (command === 'load_settings')
      return { values: { 'ospanel.path': snapshot.path }, migrationNeeded: false };
    if (command === 'list_tray_programs') return { items: [], revision: '1' };
    if (command === 'begin_standalone_tray_action') return true;
    if (command === 'read_project_file')
      return '[other.test]\nhttps_port = 9443\n[sample.test]\nbase_url = {host_scheme}://{host}{scheme_port}/admin';
    if (command === 'global_project_engines')
      return { webDefaults: { tls_enabled: 'on', https_port: '8443' } };
  });
  native.discover.mockResolvedValue(snapshot);
  render(<DesktopTray />);
  await screen.findByText('OSPanel is running');
  fireEvent.click(screen.getByRole('button', { name: /Projects/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Open in browser · sample.test' }));

  await waitFor(() => {
    expect(native.invoke).toHaveBeenCalledWith('read_project_file', {
      domain: 'sample.test',
      baseDir: snapshot.projects?.[0].path,
      customPath: snapshot.path,
      file: 'project.ini',
    });
    expect(native.invoke).toHaveBeenCalledWith('open_in_browser', { url: 'https://sample.test:8443/admin' });
    expect(native.invoke).toHaveBeenCalledWith('tray_window_action', { action: 'hide' });
  });
});

it('keeps the current programs visible while refreshing them on reopen', async () => {
  let resolvePrograms!: (value: OsPanelMenuDocument) => void;
  const refreshedMenu = new Promise<OsPanelMenuDocument>((resolve) => {
    resolvePrograms = resolve;
  });
  const readPrograms = vi.fn().mockResolvedValueOnce(programs).mockReturnValueOnce(refreshedMenu);
  openColdTray(readPrograms);
  await screen.findByRole('button', { name: 'Example Editor' });

  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(readPrograms).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'Example Editor' })).toBeVisible();
  await act(async () =>
    resolvePrograms({ items: [{ id: 'browser', fields: { caption: 'Example Browser' } }], revision: '2' }),
  );
  expect(screen.getByRole('button', { name: 'Example Browser' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Example Editor' })).not.toBeInTheDocument();
});

it('opens with both the translated entries and programs before the OSPanel snapshot is ready', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  let resolveLocale!: (value: string) => void;
  const dictionary = new Promise<string>((resolve) => {
    resolveLocale = resolve;
  });
  let resolvePrograms!: (value: OsPanelMenuDocument) => void;
  const programMenu = new Promise<OsPanelMenuDocument>((resolve) => {
    resolvePrograms = resolve;
  });
  native.invoke.mockImplementation(async (command: string) => {
    if (command === 'tray_context') return { mainAvailable: false, savedView: null };
    if (command === 'load_settings')
      return { values: { 'ospanel.lang': 'ru', 'ospanel.path': snapshot.path }, migrationNeeded: false };
    if (command === 'list_locales') return [{ code: 'ru', name: 'Русский' }];
    if (command === 'read_locale') return dictionary;
    if (command === 'list_tray_programs') return programMenu;
  });
  let resolveDiscovery!: (value: OsPanelSnapshot) => void;
  native.discover.mockReturnValue(
    new Promise<OsPanelSnapshot>((resolve) => {
      resolveDiscovery = resolve;
    }),
  );

  render(<DesktopTray />);
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith('read_locale', { lang: 'ru' }));
  expect(native.invoke).toHaveBeenCalledWith('list_tray_programs', { customPath: snapshot.path });
  expect(screen.queryByRole('button', { name: 'Show window' })).not.toBeInTheDocument();
  expect(native.discover).not.toHaveBeenCalled();
  await act(async () =>
    resolveLocale(
      JSON.stringify({
        'tray.show': 'Открыть окно',
        'common.loading': 'Загрузка...',
        'tray.online': 'OSPanel работает',
      }),
    ),
  );
  expect(screen.queryByRole('button', { name: 'Открыть окно' })).not.toBeInTheDocument();
  await act(async () => resolvePrograms(programs));
  expect(screen.getByRole('button', { name: 'Открыть окно' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Example Editor' })).toBeVisible();
  expect(screen.getByText('Загрузка...')).toBeVisible();
  expect(native.discover).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Example Editor' }));
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('open_tray_program', {
      id: 'editor',
      revision: '1',
      customPath: snapshot.path,
    }),
  );
  await act(async () => resolveDiscovery(snapshot));
  expect(screen.getByText('OSPanel работает')).toBeVisible();
});
