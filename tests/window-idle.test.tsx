import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import App, { type SavedMainView } from '../src/App';
import { ApplicationSetup } from '../src/components/pages/ApplicationSetup';
import * as panel from '../src/ospanel';
import { DEFAULT_STARTERS } from '../src/projectTemplates';
import { WINDOW_BACKDROP_KEY } from '../src/settingsStorage';
import { trackWindowOperation, useWindowIdle, useWindowIdleBlock } from '../src/windowIdle';

const desktop = vi.hoisted(() => ({
  invoke: vi.fn(async (command: string, _args?: unknown): Promise<unknown> => {
    if (command === 'list_locales') return [{ code: 'en', name: 'English' }];
    return command === 'list_project_starters' ? [] : null;
  }),
  listen: vi.fn(async (_event: string, _callback: (event: { payload: number }) => void) => () => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: desktop.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {}, emitTo: async () => {} }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: desktop.listen }),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('keeps a hidden view alive until its draft and in-flight operation have cleared', async () => {
  const savedView = { page: 'projects' };
  const { rerender } = renderHook(
    ({ dirty }) => {
      useWindowIdleBlock(dirty);
      useWindowIdle(true, () => savedView);
    },
    { initialProps: { dirty: true } },
  );
  await waitFor(() =>
    expect(desktop.listen).toHaveBeenCalledWith('osp-check-window-idle', expect.any(Function)),
  );
  const check = desktop.listen.mock.calls[0][1];
  check({ payload: 1 });
  expect(desktop.invoke).not.toHaveBeenCalled();

  let finish = () => {};
  const operation = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const pending = trackWindowOperation(() => operation);
  rerender({ dirty: false });
  check({ payload: 2 });
  expect(desktop.invoke).not.toHaveBeenCalled();

  finish();
  await pending;
  check({ payload: 3 });
  expect(desktop.invoke).toHaveBeenCalledOnce();
  expect(desktop.invoke).toHaveBeenCalledWith('unload_idle_window', { ticket: 3, view: savedView });
});

it('allows a hidden view to unload while the native backdrop is still being applied', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  let finish = () => {};
  desktop.invoke.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const operation = panel.setWindowBackdrop('mica', true);
  const savedView = { page: 'settings' };
  renderHook(() => useWindowIdle(true, () => savedView));
  await waitFor(() => {
    expect(desktop.invoke).toHaveBeenCalledWith('set_window_backdrop', { backdrop: 'mica', dark: true });
    expect(desktop.listen).toHaveBeenCalled();
  });

  desktop.listen.mock.calls[0][1]({ payload: 1 });
  expect(desktop.invoke).toHaveBeenCalledWith('unload_idle_window', { ticket: 1, view: savedView });
  finish();
  await expect(operation).resolves.toBe(true);
});

const modulesView: SavedMainView = {
  page: 'services',
  settingsTab: 'general',
  projectEdits: { added: [], deleted: [], ssl: [] },
};

it.each(['solid', 'acrylic', 'mica'] as const)(
  'uses the restored %s background from the first render without resetting it',
  async (mode) => {
    const preparedBackdrop = mode === 'solid' ? undefined : mode;
    if (preparedBackdrop) localStorage.setItem(WINDOW_BACKDROP_KEY, mode);
    localStorage.setItem('ospanel.theme', 'dark');
    localStorage.setItem('ospanel.lang', 'en');
    const apply = vi.spyOn(panel, 'setWindowBackdrop');
    const { container } = render(
      <App restoredView={{ ...modulesView, preparedBackdrop, darkMica: mode === 'mica' }} />,
    );
    expect(container.querySelector('.app-shell')?.getAttribute('data-window-backdrop')).toBe(
      preparedBackdrop ?? null,
    );
    await screen.findByRole('heading', { name: 'Modules' });
    expect(apply).not.toHaveBeenCalled();
  },
);

it('updates restored Mica if the theme changed while the window was unloaded', async () => {
  localStorage.setItem(WINDOW_BACKDROP_KEY, 'mica');
  localStorage.setItem('ospanel.theme', 'light');
  localStorage.setItem('ospanel.lang', 'en');
  const apply = vi.spyOn(panel, 'setWindowBackdrop').mockResolvedValue(true);
  render(<App restoredView={{ ...modulesView, preparedBackdrop: 'mica', darkMica: true }} />);
  await screen.findByRole('heading', { name: 'Modules' });
  expect(apply).toHaveBeenCalledExactlyOnceWith('mica', false);
});

it('keeps setup inputs in the live form until cleared', async () => {
  vi.spyOn(panel, 'getProjectStarterModuleStatuses').mockResolvedValue({});
  const install = DEFAULT_STARTERS.find((doc) => doc.manifest.id === 'flarum')?.manifest.install;
  renderHook(() => useWindowIdle(true, () => modulesView));
  const { container } = render(
    <ApplicationSetup
      project={{ domain: 'site.test', path: 'C:/Example/site.test', php: '8.3', type: 'Nginx', ssl: false }}
      starterId="flarum"
      database={{ engine: 'sqlite', name: 'forum' }}
      install={install ?? undefined}
      status="pending"
      dirty={false}
      disabled={false}
      onBusyChange={vi.fn()}
      onInstalled={vi.fn()}
    />,
  );
  await waitFor(() => expect(desktop.listen).toHaveBeenCalled());
  const check = desktop.listen.mock.calls[0][1];
  const field = container.querySelector('input[type="password"]');
  if (!field) throw new Error('Missing setup field');
  fireEvent.input(field, { target: { value: 'example' } });
  check({ payload: 1 });
  expect(desktop.invoke).not.toHaveBeenCalled();
  fireEvent.input(field, { target: { value: '' } });
  check({ payload: 2 });
  expect(desktop.invoke).toHaveBeenCalledWith('unload_idle_window', { ticket: 2, view: modulesView });
});

async function openProject() {
  vi.spyOn(panel, 'isDesktopApp').mockReturnValue(true);
  localStorage.setItem('ospanel.lang', 'en');
  localStorage.setItem('ospanel.path', 'C:/Example/OSPanel');
  const app = render(<App initialPage="projects" />);
  fireEvent.click(await screen.findByRole('button', { name: 'landing.test' }));
  await screen.findByText('No changes');
  fireEvent.click(screen.getByRole('tab', { name: 'Domains' }));
  const check = desktop.listen.mock.calls.find(([name]) => name === 'osp-check-window-idle')?.[1];
  if (!check) throw new Error('Missing idle subscription');
  return {
    unmount: app.unmount,
    check: (ticket: number) => {
      check({ payload: ticket });
      const call = desktop.invoke.mock.calls.find(
        ([name, args]) => name === 'unload_idle_window' && (args as { ticket: number }).ticket === ticket,
      );
      return call?.[1] as { ticket: number; view: SavedMainView } | undefined;
    },
  };
}

it.each(['projects', 'services'])(
  'unloads a clean workspace on %s and restores it from the current project list',
  async (page) => {
    const { check, unmount } = await openProject();
    if (page === 'services') fireEvent.click(screen.getByRole('button', { name: 'Modules' }));
    // Opening Modules starts a native read. Wait for that operation to release its lock.
    const saved = await waitFor(() => {
      const result = check(10);
      expect(result).toMatchObject({
        ticket: 10,
        view: { page, projectWorkspace: { project: 'landing.test', tab: 'domains' } },
      });
      return result;
    });
    unmount();
    render(<App restoredView={saved?.view} />);
    if (page === 'services') {
      expect(await screen.findByRole('heading', { name: 'Modules' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Projects' }));
    }
    expect(await screen.findByRole('heading', { name: 'landing.test' })).toBeVisible();
    expect(await screen.findByRole('textbox', { name: 'New domain' })).toBeVisible();
  },
);

it('keeps project drafts alive across page changes until they are cleared', async () => {
  const { check } = await openProject();
  const domain = screen.getByRole('textbox', { name: 'New domain' });
  fireEvent.change(domain, { target: { value: 'extra.test' } });
  expect(check(1)).toBeUndefined();
  fireEvent.change(domain, { target: { value: '' } });
  const aliases = screen.getByRole('textbox', { name: 'Domain aliases' });
  fireEvent.change(aliases, { target: { value: 'alias.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
  expect(check(2)).toBeUndefined();
  fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Projects' }));
  expect(aliases).toHaveValue('alias.test');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(check(3)?.view.projectWorkspace?.restartNeeded).toBe(true));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
  });
  await screen.findByRole('button', { name: 'landing.test' });
  expect(check(4)).toMatchObject({ ticket: 4, view: { projectWorkspace: undefined } });
});
