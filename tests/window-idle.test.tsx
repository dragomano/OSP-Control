import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { trackWindowOperation, useWindowIdle, useWindowIdleBlock } from '../src/windowIdle';

const desktop = vi.hoisted(() => ({
  invoke: vi.fn(async () => {}),
  listen: vi.fn(async (_event: string, _callback: (event: { payload: number }) => void) => () => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: desktop.invoke }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: desktop.listen }),
}));

afterEach(cleanup);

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
