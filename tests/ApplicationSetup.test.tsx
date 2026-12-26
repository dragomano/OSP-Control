import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationSetup } from '../src/components/pages/ApplicationSetup';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import type { NodePackageManager } from '../src/nodePackageManagers';
import {
  getProjectStarterModuleStatuses,
  installProjectStarter,
  saveProjectNodePackageManager,
} from '../src/ospanel';
import type { StarterInstall } from '../src/projectTemplates';
import { DEFAULT_STARTERS } from '../src/projectTemplates';
import type { WorkspaceDatabase } from '../src/projectWorkspace';

vi.mock('../src/ospanel', () => ({
  getProjectStarterModuleStatuses: vi.fn(),
  installProjectStarter: vi.fn(),
  saveProjectNodePackageManager: vi.fn(),
}));

const installConfig = (id: string) =>
  DEFAULT_STARTERS.find((doc) => doc.manifest.id === id)?.manifest.install ?? undefined;
const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const project = {
  domain: 'site.test',
  path: 'C:/OSPanel/home/site.test',
  php: '8.3',
  type: 'Nginx',
  ssl: false,
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
beforeEach(() => {
  vi.mocked(getProjectStarterModuleStatuses).mockResolvedValue({});
});
async function clickInstall(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}
const setup = (
  dirty = false,
  starterId = 'laravel',
  database?: WorkspaceDatabase,
  install: StarterInstall | undefined = installConfig(starterId),
  packageManagers?: NodePackageManager[],
  language = 'en',
) => {
  const onInstalled = vi.fn().mockResolvedValue(undefined);
  const onBusyChange = vi.fn();
  render(
    <I18nContext.Provider value={{ lang: language, t, plural: (key) => key }}>
      <ApplicationSetup
        project={project}
        starterId={starterId}
        database={database}
        install={install}
        packageManagers={packageManagers}
        status="pending"
        dirty={dirty}
        disabled={dirty}
        onInstalled={onInstalled}
        onBusyChange={onBusyChange}
      />
    </I18nContext.Provider>,
  );
  return { onInstalled, onBusyChange };
};

describe('Flarum setup', () => {
  it('submits forum and administrator details with the saved database selected', async () => {
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/forum.test',
    });
    setup(false, 'flarum', { engine: 'sqlite', name: 'forum' });

    expect(screen.getByText('Saved database: SQLite · forum')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Forum title'), { target: { value: 'Example Forum' } });
    fireEvent.change(screen.getByLabelText('Administrator username'), { target: { value: 'example_admin' } });
    fireEvent.change(screen.getByLabelText('Administrator email'), {
      target: { value: 'forum@example.test' },
    });
    fireEvent.change(screen.getByLabelText('Administrator password'), {
      target: { value: 'Sample-password-9' },
    });
    await clickInstall('Install Flarum');

    expect(installProjectStarter).toHaveBeenCalledWith(
      project,
      'flarum',
      expect.any(Function),
      [],
      {
        title: 'Example Forum',
        username: 'example_admin',
        email: 'forum@example.test',
        password: 'Sample-password-9',
      },
      undefined,
      'en',
    );
    expect(await screen.findByText('Flarum is installed. Open the forum.')).toBeVisible();
  });

  it('keeps the browser wizard when the database is deferred', async () => {
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/forum.test',
    });
    setup(false, 'flarum');
    expect(screen.queryByLabelText('Administrator email')).toBeNull();
    await clickInstall('Install Flarum');
    expect(installProjectStarter).toHaveBeenCalledWith(project, 'flarum', expect.any(Function), []);
    expect(await screen.findByText(/Flarum files installed/)).toBeVisible();
  });
});

it('renders and submits fields for an arbitrary starter using only its manifest', async () => {
  const install = installConfig('flarum');
  const spec = install?.setup;
  if (!install || !spec) throw new Error('Expected a bundled setup declaration');
  vi.mocked(installProjectStarter).mockImplementation(async (_project, _starterId, progress) => {
    progress({ phase: 'installing', output: 'Preparing the example site\n' });
    return { backupPath: 'C:/OSPanel/backups/starters/demo.test' };
  });
  setup(
    false,
    'example-app',
    { engine: 'sqlite', name: 'site' },
    {
      ...install,
      button: 'Set up example',
      log: { en: 'Example setup log' },
      setup: {
        ...spec,
        done: 'Example installed',
        fields: [{ id: 'label', label: 'Site label', kind: 'text', minLength: 1, maxLength: 50 }],
      },
    },
  );
  fireEvent.change(screen.getByLabelText('Site label'), { target: { value: 'Example site' } });
  await clickInstall('Set up example');
  expect(installProjectStarter).toHaveBeenCalledWith(
    project,
    'example-app',
    expect.any(Function),
    [],
    { label: 'Example site' },
    undefined,
    'en',
  );
  expect(await screen.findByText('Example installed')).toBeVisible();
  expect(screen.getByText('Example setup log')).toBeVisible();
});

describe('Node scaffold package manager', () => {
  const viteInstall = installConfig('vite');
  if (!viteInstall?.nodeScaffold) throw new Error('Expected a bundled node scaffold');
  const install = { ...viteInstall, button: 'Set up example' };

  it('uses available npm for a starter without saving an automatic choice', async () => {
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/site.test',
    });
    const { onInstalled } = setup(false, 'example-ui', undefined, install, ['npm', 'pnpm']);
    expect(screen.getByRole('combobox', { name: 'Package manager' })).toHaveDisplayValue('npm (default)');
    expect(saveProjectNodePackageManager).not.toHaveBeenCalled();

    await clickInstall('Set up example');
    await waitFor(() => expect(onInstalled).toHaveBeenCalled());
    expect(saveProjectNodePackageManager).not.toHaveBeenCalled();
    expect(installProjectStarter).toHaveBeenCalledWith(
      project,
      'example-ui',
      expect.any(Function),
      [],
      undefined,
      'react',
    );
  });

  it('requires a choice when npm is absent from the selectable managers', async () => {
    setup(false, 'example-ui', undefined, install, ['pnpm']);
    await screen.findByRole('option', { name: 'pnpm' });
    expect(screen.getByRole('combobox', { name: 'Package manager' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Set up example' })).toBeDisabled();
    expect(saveProjectNodePackageManager).not.toHaveBeenCalled();
  });

  it.each([
    [[], []],
    [
      ['React', 'MDX', 'Vue'],
      ['react', 'mdx'],
    ],
  ])('installs the selected options for a starter with a synthetic ID (%j)', async (labels, expected) => {
    const astro = installConfig('astro');
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/site.test',
    });
    const { onInstalled } = setup(false, 'example-site', undefined, astro, ['npm']);
    const integrations = screen.getByRole('group', { name: 'Integrations' });
    expect(integrations).toBeVisible();
    for (const label of labels) fireEvent.click(screen.getByRole('checkbox', { name: label }));
    if (labels.includes('Vue')) fireEvent.click(screen.getByRole('checkbox', { name: 'Vue' }));
    await clickInstall('Install Astro');
    await waitFor(() => expect(onInstalled).toHaveBeenCalled());
    expect(installProjectStarter).toHaveBeenCalledWith(
      project,
      'example-site',
      expect.any(Function),
      [],
      undefined,
      'minimal',
      ...(expected.length ? [undefined, expected] : []),
    );
  });

  it('passes a GitHub theme and integration choices in the same install request', async () => {
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/site.test',
    });
    const { onInstalled } = setup(false, 'example-site', undefined, installConfig('astro'), ['npm']);
    fireEvent.change(screen.getByRole('combobox', { name: 'Theme or starter template' }), {
      target: { value: 'custom:' },
    });
    const input = screen.getByRole('textbox', { name: 'Custom template' });
    fireEvent.change(input, { target: { value: 'https://example.test/owner/theme' } });
    expect(screen.getByRole('button', { name: 'Install Astro' })).toBeDisabled();
    const template = 'https://github.com/example-owner/example-theme#feature/blog';
    fireEvent.change(input, { target: { value: template } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'React' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'MDX' }));
    await clickInstall('Install Astro');
    await waitFor(() => expect(onInstalled).toHaveBeenCalled());
    expect(installProjectStarter).toHaveBeenCalledWith(
      project,
      'example-site',
      expect.any(Function),
      [],
      undefined,
      `custom:${template}`,
      undefined,
      ['react', 'mdx'],
    );
  });

  it('installs the bundled Starlight preset with additional integrations', async () => {
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/site.test',
    });
    const { onInstalled } = setup(false, 'astro', undefined, installConfig('astro'), ['npm']);
    const templates = screen.getByRole('combobox', { name: 'Theme or starter template' });
    expect(screen.getByRole('option', { name: 'Starlight' })).toHaveValue('starlight');
    fireEvent.change(templates, { target: { value: 'starlight' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'React' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Partytown' }));
    await clickInstall('Install Astro');
    await waitFor(() => expect(onInstalled).toHaveBeenCalled());
    expect(installProjectStarter).toHaveBeenCalledWith(
      project,
      'astro',
      expect.any(Function),
      [],
      undefined,
      'starlight',
      undefined,
      ['react', 'partytown'],
    );
  });
});

describe('Laravel setup', () => {
  it('requires saved settings before starting Composer', () => {
    setup(true);
    expect(screen.getByRole('button', { name: 'Install Laravel' })).toBeDisabled();
    expect(
      screen.getByText('Save or discard your project changes before installing Laravel.'),
    ).toBeInTheDocument();
    expect(installProjectStarter).not.toHaveBeenCalled();
  });

  it('shows installation failures and keeps the action available for retry', async () => {
    vi.mocked(installProjectStarter).mockRejectedValue(new Error('err.installConflict'));
    const { onInstalled, onBusyChange } = setup();
    await clickInstall('Install Laravel');
    expect(await screen.findByRole('alert')).toHaveTextContent('The scaffold has extra files');
    expect(screen.getByRole('button', { name: 'Install Laravel' })).toBeEnabled();
    expect(onInstalled).not.toHaveBeenCalled();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  it('requests startup only for the displayed modules and refreshes the action after failure', async () => {
    vi.mocked(getProjectStarterModuleStatuses)
      .mockResolvedValueOnce({ Apache: 'running', 'PHP-8.3': 'running', 'MySQL-8.4': 'stopped' })
      .mockResolvedValue({ Apache: 'running', 'PHP-8.3': 'running', 'MySQL-8.4': 'running' });
    vi.mocked(installProjectStarter).mockRejectedValue(
      Object.assign(new Error('err.projectModuleNotReady'), { params: { module: 'MySQL-8.4' } }),
    );
    const { onInstalled } = setup();
    expect(await screen.findByText('Modules to start: MySQL-8.4.')).toBeVisible();
    await clickInstall('Start and install');
    expect(installProjectStarter).toHaveBeenCalledWith(project, 'laravel', expect.any(Function), [
      'MySQL-8.4',
    ]);
    expect(await screen.findByRole('alert')).toHaveTextContent('MySQL-8.4 is not ready');
    expect(await screen.findByRole('button', { name: 'Install Laravel' })).toBeEnabled();
    expect(onInstalled).not.toHaveBeenCalled();
  });
});

describe('Joomla setup', () => {
  it('submits the administrator details and current language when a database is saved', async () => {
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/site.test',
    });
    setup(false, 'joomla', { engine: 'MariaDB-11.8', name: 'site_db' }, undefined, undefined, 'ru-RU');
    expect(screen.getByText('Выбранная база: MariaDB-11.8 · site_db')).toBeVisible();
    const fields = {
      'Название сайта': 'Example Site',
      'Имя администратора': 'Example Operator',
      'Логин администратора': 'example_operator',
      'Email администратора': 'operator@example.test',
      'Пароль администратора': 'Fixture-password-12',
    };
    for (const [label, value] of Object.entries(fields)) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    await clickInstall('Установить Joomla');
    expect(installProjectStarter).toHaveBeenCalledWith(
      project,
      'joomla',
      expect.any(Function),
      [],
      {
        'site-name': 'Example Site',
        'admin-name': 'Example Operator',
        'admin-username': 'example_operator',
        'admin-email': 'operator@example.test',
        'admin-password': 'Fixture-password-12',
      },
      undefined,
      'ru-RU',
    );
    expect(await screen.findByText('Joomla установлена. Откройте сайт.')).toBeVisible();
  });

  it('leaves setup to the Joomla web wizard when the database is deferred', async () => {
    vi.mocked(installProjectStarter).mockResolvedValue({
      backupPath: 'C:/OSPanel/backups/starters/site.test',
    });
    setup(false, 'joomla');
    expect(screen.queryByLabelText('Site name')).not.toBeInTheDocument();
    await clickInstall('Install Joomla');
    expect(installProjectStarter).toHaveBeenCalledWith(project, 'joomla', expect.any(Function), []);
    expect(await screen.findByText('Joomla files are ready. Open the site to complete setup.')).toBeVisible();
  });
});

describe('WordPress setup', () => {
  it('emphasizes the public directory in the installation hint', () => {
    setup(false, 'wordpress');
    expect(screen.getByText('public/')).toHaveClass('ui-path-badge');
  });

  it('reports download progress through the generic starter adapter', async () => {
    let finish: (value: { backupPath: string }) => void = () => {};
    let extracting = () => {};
    vi.mocked(installProjectStarter).mockImplementation((_project, _starterId, progress) => {
      progress({ phase: 'downloading', output: '', downloaded: 50, total: 100 });
      extracting = () => progress({ phase: 'extracting', output: '' });
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const { onInstalled, onBusyChange } = setup(false, 'wordpress');
    await clickInstall('Install WordPress');
    expect(await screen.findByRole('status')).toHaveTextContent('Downloading WordPress');
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '50');
    expect(screen.getByText('50%')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Install WordPress' })).toBeDisabled();
    expect(onInstalled).not.toHaveBeenCalled();
    act(extracting);
    expect(screen.getByRole('status')).toHaveTextContent(/extract/i);
    expect(screen.getByRole('progressbar')).not.toHaveAttribute('value');
    await act(async () => {
      finish({ backupPath: 'C:/OSPanel/backups/starters/wordpress-site.test' });
    });
    expect(onInstalled).toHaveBeenCalledOnce();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install WordPress' })).not.toBeInTheDocument();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  it('shows an actionable error and enables retry after a failed checksum', async () => {
    vi.mocked(installProjectStarter).mockRejectedValue(new Error('err.installChecksum'));
    const { onInstalled } = setup(false, 'wordpress');
    await clickInstall('Install WordPress');
    expect(await screen.findByRole('alert')).toHaveTextContent('does not match the published checksum');
    expect(screen.getByRole('button', { name: 'Install WordPress' })).toBeEnabled();
    expect(onInstalled).not.toHaveBeenCalled();
  });
});

describe('Symfony setup', () => {
  it('routes the installation through the Symfony adapter and reports completion', async () => {
    let finish: (value: { backupPath: string }) => void = () => {};
    vi.mocked(installProjectStarter).mockImplementation((_project, _starterId, progress) => {
      progress({ phase: 'installing', output: 'composer require webapp\n' });
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const { onInstalled, onBusyChange } = setup(false, 'symfony');
    await clickInstall('Install Symfony');
    expect(await screen.findByRole('status')).toHaveTextContent('Installing Symfony with Composer');
    expect(screen.getByText('Installation log')).toBeVisible();
    await act(async () => {
      finish({ backupPath: 'C:/OSPanel/backups/starters/symfony-site.test' });
    });
    expect(onInstalled).toHaveBeenCalledOnce();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });
});
