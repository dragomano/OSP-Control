import { useEffect, useLayoutEffect, useRef } from 'react';

const blockers = new Set<object>();
let activeOperations = 0;

export function useWindowIdleBlock(blocked: boolean) {
  const owner = useRef({});
  useLayoutEffect(() => {
    if (!blocked) return;
    const key = owner.current;
    blockers.add(key);
    return () => {
      blockers.delete(key);
    };
  }, [blocked]);
}

export async function trackWindowOperation<T>(operation: () => Promise<T>): Promise<T> {
  activeOperations++;
  try {
    return await operation();
  } finally {
    activeOperations--;
  }
}

export function useWindowIdle(enabled: boolean, prepare: () => unknown) {
  const latest = useRef(prepare);
  useLayoutEffect(() => {
    latest.current = prepare;
  }, [prepare]);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let off: (() => void) | undefined;
    const subscribe = async () => {
      const [{ getCurrentWebviewWindow }, { invoke }] = await Promise.all([
        import('@tauri-apps/api/webviewWindow'),
        import('@tauri-apps/api/core'),
      ]);
      if (disposed) return;
      const unlisten = await getCurrentWebviewWindow().listen<number>(
        'osp-check-window-idle',
        ({ payload }) => {
          if (
            disposed ||
            blockers.size ||
            activeOperations ||
            document.querySelector('[aria-modal="true"], dialog[open]')
          )
            return;
          const view = latest.current();
          if (view !== undefined)
            void invoke('unload_idle_window', { ticket: payload, view }).catch(() => {});
        },
      );
      if (disposed) unlisten();
      else off = unlisten;
    };
    void subscribe().catch(() => {});
    return () => {
      disposed = true;
      off?.();
    };
  }, [enabled]);
}
