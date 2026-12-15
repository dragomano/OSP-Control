import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setWindowBackdrop } from '../src/ospanel';
import { trackWindowOperation, useWindowIdle, useWindowIdleBlock } from '../src/windowIdle';

const desktop = vi.hoisted(() => ({
  invoke: vi.fn(async () => {}),
  listen: vi.fn(async (_event: string, _callback: (event: { payload: number }) => void) => () => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: desktop.invoke }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: desktop.listen }),
}));

afterEach(() => {
  cleanup();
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
  const operation = setWindowBackdrop('mica', true);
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
