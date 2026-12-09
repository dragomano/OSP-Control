import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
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

function openColdTray() {
  native.invoke.mockImplementation(async (command: string) => {
    if (command === 'tray_context') return { mainAvailable: false, savedView: null };
    if (command === 'list_tray_programs') return { items: [], revision: '1' };
    if (command === 'begin_standalone_tray_action') return true;
  });
  native.discover.mockResolvedValue(snapshot);
  render(<DesktopTray />);
}

afterEach(cleanup);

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
