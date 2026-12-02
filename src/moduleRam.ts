import { useEffect, useRef, useState } from 'react';
import { fetchModuleRamHistory, isDesktopApp, type ModuleRamSample } from './ospanel';

export const RAM_WINDOW_MS = 60 * 60 * 1000;
export const RAM_SAMPLE_INTERVAL_MS = 15_000;

export type RamHistory = { samples: ModuleRamSample[]; endTime: number };
type InstallationHistory = RamHistory & { installation: string | null };

export function useModuleRamHistory(installation: string | null, visible: boolean): RamHistory | null {
  const [history, setHistory] = useState<InstallationHistory | null>(null);
  const latest = useRef<InstallationHistory | null>(null);

  useEffect(() => {
    if (!isDesktopApp() && import.meta.env.VITE_UI_WORKSHOP !== '1') return;
    if (!visible && latest.current?.installation === installation) return;
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const buffer = latest.current?.installation === installation ? latest.current.samples : [];
        const after = buffer[buffer.length - 1]?.timestamp ?? null;
        const update = await fetchModuleRamHistory(installation, after);
        if (active && (update.reset || update.samples.length > 0)) {
          const endTime = Date.now();
          const samples = (update.reset ? update.samples : [...buffer, ...update.samples]).filter(
            ({ timestamp }) => timestamp >= endTime - RAM_WINDOW_MS,
          );
          latest.current = { installation, samples, endTime };
          setHistory(latest.current);
        }
      } catch {
        // Keep the last reading and retry on the next refresh.
      } finally {
        pending = false;
      }
    };

    // The first read also tells the native sampler which installation to monitor.
    if (!document.hidden || latest.current?.installation !== installation) void refresh();
    const onVisibility = () => {
      if (!document.hidden) void refresh();
    };
    const timer = installation && visible ? window.setInterval(onVisibility, 5000) : undefined;
    if (timer !== undefined) document.addEventListener('visibilitychange', onVisibility);

    return () => {
      active = false;
      if (timer !== undefined) {
        window.clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [installation, visible]);

  return installation && history?.installation === installation ? history : null;
}
