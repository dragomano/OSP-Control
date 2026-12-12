import { act, screen, waitFor } from '@testing-library/react';
import type { Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { mountApp } from '../src/mountApp';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {}, emitTo: async () => {} }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

let root: Root | undefined;
vi.mock('react-dom/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom/client')>();
  return {
    ...actual,
    createRoot: (container: HTMLElement) => {
      root = actual.createRoot(container);
      return root;
    },
  };
});

afterEach(async () => {
  await act(async () => root?.unmount());
  document.getElementById('root')?.remove();
  vi.unstubAllGlobals();
});

it('uses the installed system language on the first desktop render', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.stubGlobal('navigator', { ...navigator, languages: ['ar-EG', 'en'] });
  const container = document.createElement('div');
  container.id = 'root';
  document.body.append(container);
  let resolveLocale!: (value: string) => void;
  const dictionary = new Promise<string>((resolve) => {
    resolveLocale = resolve;
  });
  invoke.mockImplementation(async (command, args) => {
    switch (command) {
      case 'load_settings':
        return { values: { 'ospanel.notify': '0' }, migrationNeeded: false };
      case 'list_locales':
        return [
          { code: 'ar', name: 'العربية' },
          { code: 'en', name: 'English' },
        ];
      case 'read_locale':
        return dictionary;
      case 'save_settings':
        return { values: { 'ospanel.notify': '0', ...args.updates }, migrationNeeded: false };
      case 'take_main_view':
        return null;
      case 'list_log_sources':
      case 'read_log_tail':
        return [];
      default:
        throw new Error(`Unexpected native command: ${command}`);
    }
  });

  const mounting = mountApp();
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('read_locale', { lang: 'ar' }));
  expect(container).toBeEmptyDOMElement();
  await act(async () => {
    resolveLocale(JSON.stringify({ _meta: { dir: 'rtl' }, 'nav.settings': 'إعدادات التطبيق' }));
    await mounting;
  });
  expect(screen.getByRole('button', { name: 'إعدادات التطبيق' })).toBeVisible();
  expect(document.documentElement).toHaveAttribute('lang', 'ar');
  expect(document.documentElement).toHaveAttribute('dir', 'rtl');
  expect(invoke.mock.calls.filter(([command]) => command === 'read_locale')).toHaveLength(1);
});
