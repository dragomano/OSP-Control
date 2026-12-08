import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { isDesktopApp, type OsPanelProject, type OsPanelService } from '../ospanel';

export const TRAY_LABEL = 'tray-panel';
export const TRAY_REQUEST = 'osp-tray-request';
export const TRAY_STATE = 'osp-tray-state';
export const TRAY_RESULT = 'osp-tray-result';

export type ModuleAction = 'start' | 'stop' | 'restart';
export type TrayAppAction =
  | { type: 'panel'; action: 'start' | 'restart' }
  | { type: 'module'; name: string; action: ModuleAction }
  | { type: 'project'; domain: string; action: 'browser' | 'folder' | 'console' | 'settings' };

export type TrayRequest = { type: 'refresh' } | { type: 'action'; id: string; action: TrayAppAction };
export type TrayResult = { id: string; error?: string };

export type TrayAppState = {
  panel: 'loading' | 'notFound' | 'offline' | 'online';
  busy: boolean;
  pendingServices: string[];
  services: OsPanelService[];
  projects: OsPanelProject[];
  installation: string | null;
  appearance: { lang: string; colorTheme: string; light: boolean; accent: string; font: string };
};

export function useTrayBridge(
  state: TrayAppState,
  refresh: () => Promise<boolean>,
  run: (action: TrayAppAction) => Promise<string | undefined>,
) {
  const latest = useRef({ state, refresh, run });
  const connected = useRef(false);
  const refreshing = useRef(false);
  useLayoutEffect(() => {
    latest.current = { state, refresh, run };
  });

  useEffect(() => {
    if (!isDesktopApp()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const subscribe = async () => {
      const off = await getCurrentWebviewWindow().listen<TrayRequest>(TRAY_REQUEST, ({ payload }) => {
        if (payload.type === 'refresh') {
          connected.current = true;
          void emitTo(TRAY_LABEL, TRAY_STATE, latest.current.state).catch(() => {});
          if (!refreshing.current) {
            refreshing.current = true;
            void latest.current.refresh().finally(() => {
              refreshing.current = false;
            });
          }
        } else {
          void latest.current
            .run(payload.action)
            .then((error) => emitTo(TRAY_LABEL, TRAY_RESULT, { id: payload.id, error } satisfies TrayResult))
            .catch(() => {});
        }
      });
      if (disposed) off();
      else unlisten = off;
    };
    void subscribe().catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (connected.current) void emitTo(TRAY_LABEL, TRAY_STATE, state).catch(() => {});
  }, [state]);
}
