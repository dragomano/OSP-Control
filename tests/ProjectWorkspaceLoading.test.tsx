import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectWorkspace } from '../src/components/pages/ProjectWorkspace';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import type { OsPanelProject } from '../src/ospanel';

const mocks = vi.hoisted(() => ({
  readProjectWorkspace: vi.fn(),
  readProjectFile: vi.fn(),
  saveProjectFile: vi.fn(),
  getProjectModuleOptions: vi.fn(),
  getGlobalProjectEngines: vi.fn(),
  askConfirm: vi.fn(),
  listProjectStarters: vi.fn(),
}));
vi.mock('../src/ospanel', async (original) => ({
  ...(await original<typeof import('../src/ospanel')>()),
  ...mocks,
}));
const project: OsPanelProject = {
  domain: 'shop.test',
  path: 'C:\\OSPanel\\home\\shared',
  php: '8.3',
  type: 'Nginx',
  ssl: true,
};
const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content: '[shop.test]\r\n',
    files: ['.user.ini'],
    phpFiles: { 'shop.test': ['.user.ini'] },
  });
  mocks.getProjectModuleOptions.mockResolvedValue({ httpEngines: [], phpEngines: [], nodeEngines: [] });
  mocks.getGlobalProjectEngines.mockResolvedValue({ httpEngine: 'Nginx', phpEngine: '', nodeEngine: '' });
});
afterEach(cleanup);

it('keeps a background config read out of the reported workspace busy state', async () => {
  let finish!: (value: string | null) => void;
  mocks.readProjectFile.mockImplementation((_project, file) => {
    if (file === '.user.ini')
      return new Promise<string | null>((resolve) => {
        finish = resolve;
      });
    return Promise.resolve(null);
  });
  const states: { dirty: boolean; busy: boolean }[] = [];
  render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
      <ProjectWorkspace
        project={project}
        notify={vi.fn()}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onRestartPanel={vi.fn()}
        onStateChange={(state) => states.push(state)}
      />
    </I18nContext.Provider>,
  );
  fireEvent.click(await screen.findByRole('tab', { name: 'Configurations' }));
  // The workspace itself is loaded at this point; only reading a file remains.
  await screen.findByRole('textbox', { name: 'Contents of nginx/shop.test.conf' });
  fireEvent.click(screen.getByRole('button', { name: 'PHP' }));
  const panel = within(screen.getByRole('tabpanel', { name: 'Configurations' }));
  expect(await panel.findByRole('status')).toHaveTextContent(t('common.loading'));
  const reported = states.length;
  expect(states.filter((state) => state.busy)).toHaveLength(1);
  finish('memory_limit=256M\n');
  expect(await screen.findByRole('textbox', { name: 'Contents of .user.ini' })).toHaveValue(
    'memory_limit=256M\n',
  );
  expect(states.slice(reported).some((state) => state.busy)).toBe(false);
  expect(states[states.length - 1]).toMatchObject({
    dirty: false,
    busy: false,
    view: { project: project.domain, tab: 'configs', engine: 'php', advanced: false, restartNeeded: false },
  });
});

it.each([true, false])(
  'restores the selected PHP file if the subdomain still exists (%s)',
  async (exists) => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content: exists ? '[shop.test]\n[admin.shop.test]\n' : '[shop.test]\n',
      files: ['.user.ini', 'admin/.user.ini', 'admin/public/.user.ini'],
      phpFiles: {
        'shop.test': ['.user.ini'],
        ...(exists ? { 'admin.shop.test': ['admin/.user.ini', 'admin/public/.user.ini'] } : {}),
      },
    });
    mocks.readProjectFile.mockResolvedValue('memory_limit=128M\n');
    render(
      <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
        <ProjectWorkspace
          project={project}
          initialView={{
            project: project.domain,
            tab: 'configs',
            advanced: false,
            restartNeeded: false,
            domain: 'admin.shop.test',
            engine: 'php',
            phpFile: 'admin/public/.user.ini',
            apacheFile: '',
            applicationFile: '.env',
          }}
          notify={vi.fn()}
          onClose={vi.fn()}
          onOpenTerminal={vi.fn()}
          onRestartPanel={vi.fn()}
        />
      </I18nContext.Provider>,
    );
    const name = exists ? 'Contents of admin/public/.user.ini' : 'Contents of .user.ini';
    expect(await screen.findByRole('textbox', { name })).toHaveValue('memory_limit=128M\n');
  },
);
