import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { embeddedDict, makeTranslator } from '../src/i18n';
import type { TrayAppState } from '../src/tray/bridge';
import { TrayPanel } from '../src/tray/TrayPanel';

const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const state: TrayAppState = {
  panel: 'online',
  busy: false,
  pendingServices: [],
  services: [{ name: 'PHP-8.4', version: '8.4', port: '', status: 'running', detail: '', kind: 'runtime' }],
  projects: [
    { domain: 'sample.test', path: 'C:\\SampleSites\\sample.test', php: '8.4', type: 'PHP', ssl: true },
  ],
  installation: 'C:\\SampleSites',
  appearance: { lang: 'en', colorTheme: 'default', light: true, accent: 'blue', font: 'dm-sans' },
};

afterEach(cleanup);

it('keeps root program captions, icons and order alongside the window actions', async () => {
  const run = vi.fn(async () => undefined);
  render(
    <TrayPanel
      state={state}
      programs={[
        { id: 'editor', fields: { caption: 'Example Editor', icon: 'code' } },
        { id: 'database', fields: { caption: 'Example Database', icon: 'database' } },
      ]}
      t={t}
      run={run}
    />,
  );
  const programs = within(screen.getByRole('region', { name: 'Programs' }));
  const editor = programs.getByRole('button', { name: 'Example Editor' });
  const database = programs.getByRole('button', { name: 'Example Database' });
  expect(programs.getAllByRole('button')).toEqual([editor, database]);
  expect(editor.querySelector('.menu-fa-icon, .menu-fa-fallback')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Show window' }).querySelector('svg')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Quit' }).querySelector('svg')).toBeInTheDocument();
  const panel = screen.getByRole('main');
  expect(panel).toHaveFocus();
  fireEvent.keyDown(panel, { key: 'Escape' });
  expect(run).toHaveBeenCalledWith({ type: 'window', action: 'hide' });
  await act(async () => {
    fireEvent.click(database);
  });
  expect(run).toHaveBeenCalledWith({ type: 'program', id: 'database' });
});

it('opens distinct module and project views and returns focus to the root action', async () => {
  const run = vi.fn(async () => undefined);
  render(<TrayPanel state={state} programs={[]} t={t} run={run} />);
  const modules = screen.getByRole('button', { name: /Modules/ });
  fireEvent.click(modules);
  expect(screen.getByRole('button', { name: 'Back' })).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Stop · PHP-8.4' })).toBeEnabled();
  expect(screen.queryByText('sample.test')).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Back' }), { key: 'Escape' });
  expect(screen.getByRole('button', { name: /Modules/ })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: /Projects/ }));
  expect(screen.queryByText('PHP-8.4')).not.toBeInTheDocument();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open in browser · sample.test' }));
  });
  expect(run).toHaveBeenCalledWith({ type: 'project', domain: 'sample.test', action: 'browser' });
});
