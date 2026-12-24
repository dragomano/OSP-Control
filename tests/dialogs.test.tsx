import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateProjectDialog } from '../src/components/dialogs/CreateProjectDialog';
import { ModuleSelect } from '../src/components/dialogs/ModuleSelect';
import { ProjectModulesDialog } from '../src/components/dialogs/ProjectModulesDialog';
import type { Notify } from '../src/components/shared';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import type { CreatedProject, ImportedDockerProject, OsPanelProject } from '../src/ospanel';
import * as projectStarters from '../src/projectStarters';
import { projectTemplate, type StarterEntry, starterText } from '../src/projectTemplates';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../src/projectWorkspace';
import { selectOption } from './selectOption';

const mocks = vi.hoisted(() => ({
  getProjectModuleOptions: vi.fn(),
  getGoVersions: vi.fn(),
  getPythonVersions: vi.fn(),
  getRustAddon: vi.fn(),
  createProject: vi.fn(),
  cancelDockerImport: vi.fn(),
  importDockerProject: vi.fn(),
  previewDockerImport: vi.fn(),
  restoreDockerDependencies: vi.fn(),
  getProjectApplicationStatus: vi.fn(),
  setProjectApplicationRunning: vi.fn(),
  pickDockerComposeFile: vi.fn(),
  pickOsPanelDirectory: vi.fn(),
  getProjectSettings: vi.fn(),
  getGlobalProjectEngines: vi.fn(),
  saveProjectSettings: vi.fn(),
  openFileExternally: vi.fn(),
}));

vi.mock('../src/ospanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ospanel')>();
  return { ...actual, ...mocks };
});

const renderI18n = (ui: ReactElement, lang = 'en') => {
  const dictionary = embeddedDict(lang);
  const translator = makeTranslator(dictionary, embeddedDict('en'));
  return render(
    <I18nContext.Provider value={{ lang, t: translator, plural: makePlural(translator, lang, dictionary) }}>
      {ui}
    </I18nContext.Provider>,
  );
};

const moduleOptions = {
  httpEngines: ['Apache_2.4', 'Nginx_1.25'],
  phpEngines: ['PHP_8.2', 'PHP_8.3'],
  nodeEngines: [],
};

const createdProject: CreatedProject = {
  domain: 'shop.test',
  path: 'C:\\OSPanel\\home\\shop.test',
  http: 'auto',
  php: 'auto',
  ssl: false,
};

const composePreview = {
  revision: 'preview-revision',
  domain: 'sample-app.test',
  source: 'C:\\Projects\\example-site',
  databaseEngine: null,
  webRoot: 'public',
  httpEngine: 'Nginx',
  phpEngine: 'auto',
  phpUnavailable: false,
  nodeEngine: 'auto',
  backendPort: null,
  startCommand: null,
};

const project: OsPanelProject = {
  domain: 'shop.test',
  path: 'C:\\OSPanel\\domains\\shop.test',
  php: '8.3',
  type: 'Laravel',
  ssl: true,
};

const projectSettings = {
  domain: 'shop.test',
  httpEngine: 'Apache_2.4',
  phpEngine: 'PHP_8.2',
  nodeEngine: 'auto',
  tlsEnabled: 'on',
  fileExists: true,
};

const MODULES_FAILED = 'Failed to save module versions for the project';

beforeEach(() => {
  mocks.getProjectModuleOptions.mockReset();
  mocks.getGoVersions.mockReset();
  mocks.getRustAddon.mockReset();
  mocks.createProject.mockReset();
  mocks.cancelDockerImport.mockReset();
  mocks.importDockerProject.mockReset();
  mocks.previewDockerImport.mockReset();
  mocks.restoreDockerDependencies.mockReset();
  mocks.getProjectApplicationStatus
    .mockReset()
    .mockResolvedValue({ running: false, failed: false, output: '' });
  mocks.setProjectApplicationRunning.mockReset();
  mocks.pickDockerComposeFile.mockReset();
  mocks.pickOsPanelDirectory.mockReset();
  mocks.getProjectSettings.mockReset();
  mocks.getGlobalProjectEngines.mockReset();
  mocks.saveProjectSettings.mockReset();
  mocks.openFileExternally.mockReset();
});

afterEach(() => cleanup());

// Chooses a native option through the control's accessible name.
const pickMenu = (control: string | RegExp, item: string) => {
  selectOption(screen.getByRole('combobox', { name: control }), item);
};

describe('ModuleSelect', () => {
  const onChange = vi.fn();

  const renderSelect = (globalHint: string | null) =>
    render(
      <ModuleSelect
        label="HTTP engine"
        value="auto"
        options={['auto', 'Nginx', 'Apache']}
        autoLabel="Auto (module settings)"
        globalHint={globalHint}
        onChange={onChange}
      />,
    );

  afterEach(() => {
    cleanup();
    onChange.mockReset();
  });

  it('renders the auto option first, with its own label, and deduplicates options', () => {
    renderSelect(null);
    const items = within(screen.getByRole('combobox', { name: 'HTTP engine' })).getAllByRole('option');
    expect(items.map((item) => item.textContent)).toEqual(['Auto (module settings)', 'Nginx', 'Apache']);
    expect(items[0]).toHaveProperty('selected', true);
    expect(items[1]).toHaveProperty('selected', false);
  });

  it('reports the selected value to onChange', () => {
    renderSelect(null);
    pickMenu('HTTP engine', 'Nginx');
    expect(onChange).toHaveBeenCalledWith('Nginx');
  });

  it('shows the global hint only when it is provided', () => {
    const view = renderSelect('Global setting: Apache');
    expect(screen.getByText('Global setting: Apache')).toBeInTheDocument();

    view.rerender(
      <ModuleSelect
        label="HTTP engine"
        value="auto"
        options={['auto', 'Nginx', 'Apache']}
        autoLabel="Auto (module settings)"
        globalHint={null}
        onChange={onChange}
      />,
    );
    expect(screen.queryByText('Global setting: Apache')).not.toBeInTheDocument();
  });
});

describe('CreateProjectDialog', () => {
  const renderDialog = (lang = 'en') => {
    const notify = vi.fn<Notify>();
    const onCreated = vi.fn();
    const onRestartPanel = vi.fn();
    const onClose = vi.fn();
    renderI18n(
      <CreateProjectDialog
        notify={notify}
        onCreated={onCreated}
        onRestartPanel={onRestartPanel}
        onClose={onClose}
      />,
      lang,
    );
    return { notify, onCreated, onRestartPanel, onClose };
  };

  it('prepares the matching starter and its defaults from the project domain', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      ...moduleOptions,
      phpEngines: ['PHP-8.2', 'PHP-8.3'],
      databaseEngines: ['MySQL-8.4'],
    });
    mocks.createProject.mockResolvedValue({ ...createdProject, domain: 'shop-joomla.test' });
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    fireEvent.change(domain, { target: { value: ' shop-JOOMLA.test ' } });

    expect(screen.getByRole('combobox', { name: 'Project template' })).toHaveValue('joomla');
    expect(screen.getByRole('combobox', { name: 'Database engine' })).toHaveValue('MySQL-8.4');
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    await waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(
        expect.objectContaining({ domain: 'shop-joomla.test', template: 'joomla', phpEngine: 'PHP-8.3' }),
      ),
    );
  });

  it('initializes a git repository when the checkbox is selected', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    const git = screen.getByRole('checkbox', { name: 'Initialize git repository' });
    expect(git).not.toBeChecked();
    fireEvent.click(git);
    expect(git).toBeChecked();
    fireEvent.change(domain, { target: { value: 'shop.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ initGit: true })),
    );
  });

  it.each([
    ['joom.test', 'joomla'],
    ['WP.test', 'wordpress'],
    ['shop-word.test', 'wordpress'],
    ['wp-joom.test', 'joomla'],
    ['lara.test', 'laravel'],
    ['fl.test', 'flarum'],
    ['sym.test', 'symfony'],
    ['yii.test', 'yii3'],
    ['1c.test', 'bitrix'],
    ['1C.test', 'bitrix'],
    ['vp.test', 'vitepress'],
  ])('matches a starter alias in %s', async (name, id) => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: name } });
    expect(screen.getByRole('combobox', { name: 'Project template' })).toHaveValue(id);
  });

  it.each(['python.test', 'pt.test'])('selects the Python starter for %s', async (name) => {
    mocks.getProjectModuleOptions.mockResolvedValue({ ...moduleOptions, runtimeAddons: ['python'] });
    mocks.getPythonVersions.mockResolvedValue({ primary: '3.14.7', installed: ['3.14.7'] });
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: name } });
    expect(screen.getByRole('combobox', { name: 'Project template' })).toHaveValue('python');
  });

  it('prefers matching IDs and updates the choice until a template is chosen manually', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    const template = screen.getByRole('combobox', { name: 'Project template' });

    fireEvent.change(domain, { target: { value: 'wp-vitepress.test' } });
    expect(template).toHaveValue('vitepress');
    fireEvent.change(domain, { target: { value: 'rust.test' } });
    expect(template).toHaveValue('empty');
    fireEvent.change(domain, { target: { value: 'joomla.test' } });
    expect(template).toHaveValue('joomla');

    selectOption(template, 'Empty project');
    fireEvent.change(domain, { target: { value: 'wp.test' } });
    expect(template).toHaveValue('empty');
  });

  it('matches a custom starter alias that loads after the domain is entered', async () => {
    const base = projectTemplate('static').starter;
    if (!base) throw new Error('Missing built-in static starter');
    const id = 'example-kit';
    const document = {
      ...base,
      manifest: { ...base.manifest, id, domainAliases: ['exk'], name: 'Example kit' },
      builtin: false,
    };
    let resolveCatalog!: (entries: StarterEntry[]) => void;
    const catalog = new Promise<StarterEntry[]>((resolve) => {
      resolveCatalog = resolve;
    });
    const list = vi.spyOn(projectStarters, 'listProjectStarters').mockReturnValueOnce(catalog);
    try {
      mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
      renderDialog();
      const domain = await screen.findByLabelText('Domain name');
      const template = screen.getByRole('combobox', { name: 'Project template' });
      fireEvent.change(domain, { target: { value: 'exk.test' } });
      expect(template).toHaveValue('empty');

      await act(async () => resolveCatalog([{ id, document, error: null }]));
      expect(template).toHaveValue(id);
    } finally {
      list.mockRestore();
    }
  });

  it.each([
    { runtimeAddons: [], visible: [], hidden: ['Go application', 'Rust application', 'Python application'] },
    { runtimeAddons: ['go'], visible: ['Go application'], hidden: ['Rust application'] },
    { runtimeAddons: ['rust'], visible: ['Rust application'], hidden: ['Go application'] },
    { runtimeAddons: ['go', 'rust'], visible: ['Go application', 'Rust application'], hidden: [] },
    {
      runtimeAddons: ['python'],
      visible: ['Python application'],
      hidden: ['Go application', 'Rust application'],
    },
  ])(
    'offers only starters with configured runtime add-ons ($runtimeAddons)',
    async ({ runtimeAddons, visible, hidden }) => {
      mocks.getProjectModuleOptions.mockResolvedValue({ ...moduleOptions, runtimeAddons });
      renderDialog();
      const menu = within(await screen.findByRole('combobox', { name: 'Project template' }));
      expect(menu.getByRole('option', { name: 'Empty project' })).toBeInTheDocument();
      for (const name of visible) expect(menu.getByRole('option', { name })).toBeInTheDocument();
      for (const name of hidden) expect(menu.queryByRole('option', { name })).not.toBeInTheDocument();
    },
  );

  it('offers the console and Zensical examples for the Python starter', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({ ...moduleOptions, runtimeAddons: ['python'] });
    mocks.getPythonVersions.mockResolvedValue({ primary: '3.14.7', installed: ['3.14.7'] });
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    pickMenu('Project template', 'Python application');
    await within(screen.getByRole('combobox', { name: 'Python version' })).findByRole('option', {
      name: 'Default (3.14.7)',
      selected: true,
    });
    const example = screen.getByRole('combobox', { name: 'Example' });
    expect(example).toHaveValue('app');
    expect(
      within(example)
        .getAllByRole('option')
        .map((option) => option.getAttribute('value')),
    ).toEqual(['app', 'zensical']);
    pickMenu('Example', 'Zensical setup example');
    fireEvent.change(domain, { target: { value: 'shop.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(
        expect.objectContaining({ template: 'python', example: 'zensical' }),
      ),
    );
  });

  it('offers the default Rust or Go version in place of the PHP choice', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({ ...moduleOptions, runtimeAddons: ['rust', 'go'] });
    mocks.getRustAddon.mockResolvedValue({
      primary: 'stable-x86_64-pc-windows-msvc',
      toolchainVersions: { 'stable-x86_64-pc-windows-msvc': '1.98.0' },
      systemPrimary: true,
      system: { version: '1.99.0' },
    });
    mocks.getGoVersions.mockResolvedValue({
      primary: '1.26.0',
      activeVersion: '1.27.0',
      systemPrimary: true,
    });
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    pickMenu('Project template', 'Rust application');
    const rust = screen.getByRole('combobox', { name: 'Rust version' });
    expect(rust).toBeEnabled();
    await within(rust).findByRole('option', { name: 'Default (1.99.0)', selected: true });
    expect(within(rust).getAllByRole('option')).toHaveLength(1);
    expect(screen.queryByRole('combobox', { name: 'PHP version' })).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Node.js version' })).toBeEnabled();

    pickMenu('Project template', 'Go application');
    const go = screen.getByRole('combobox', { name: 'Go version' });
    expect(go).toBeEnabled();
    await within(go).findByRole('option', { name: 'Default (1.27.0)', selected: true });
    expect(within(go).getAllByRole('option')).toHaveLength(1);
    expect(screen.queryByRole('combobox', { name: 'Rust version' })).not.toBeInTheDocument();

    fireEvent.change(domain, { target: { value: 'shop.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(
        expect.objectContaining({ template: 'go', example: 'app', phpEngine: undefined }),
      ),
    );
  });

  it('creates the selected Laravel example and resets the choice when switching starters', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      ...moduleOptions,
      runtimeAddons: ['go', 'rust'],
      databaseEngines: ['MySQL-8.4', 'MariaDB-11.8', 'PostgreSQL-17'],
    });
    mocks.getGoVersions.mockResolvedValue({ activeVersion: '1.27.0' });
    mocks.getRustAddon.mockResolvedValue({
      primary: null,
      systemPrimary: true,
      system: { version: '1.99.0' },
    });
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    pickMenu('Project template', 'Rust application');
    expect(screen.queryByRole('combobox', { name: 'Database engine' })).not.toBeInTheDocument();
    pickMenu('Example', 'Laravel setup example');
    expect(screen.getByText(/Creates a Laravel application with the selected database/)).toBeInTheDocument();
    const database = screen.getByRole('combobox', { name: 'Database engine' });
    expect(database).toHaveValue('sqlite');
    expect(
      within(database)
        .getAllByRole('option')
        .map((option) => (option as HTMLOptionElement).value),
    ).toEqual(['sqlite', 'MySQL-8.4', 'MariaDB-11.8', 'PostgreSQL-17']);
    fireEvent.change(database, { target: { value: 'PostgreSQL-17' } });
    pickMenu('Project template', 'Go application');
    expect(screen.getByRole('combobox', { name: 'Example' })).toHaveValue('app');
    expect(screen.queryByRole('combobox', { name: 'Database engine' })).not.toBeInTheDocument();
    pickMenu('Example', 'Laravel setup example');
    expect(screen.getByRole('combobox', { name: 'Database engine' })).toHaveValue('sqlite');
    fireEvent.change(domain, { target: { value: 'shop.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(
        expect.objectContaining({
          template: 'go',
          example: 'laravel',
          database: { engine: 'sqlite', name: 'shop_test', username: '', password: '' },
        }),
      ),
    );
  });

  it.each(['entered', 'selected'])(
    'automatically previews a Compose file with the %s path',
    async (method) => {
      mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
      mocks.previewDockerImport.mockResolvedValue(composePreview);
      const imported = {
        ...createdProject,
        dependencyDirectories: [],
        startCommand: null,
        hasPackageJson: false,
      };
      mocks.importDockerProject.mockResolvedValue(imported);
      const { onCreated, onClose } = renderDialog();
      const domain = await screen.findByLabelText('Domain name');
      pickMenu('Project template', 'Import from Docker Compose');
      expect(screen.queryByRole('button', { name: 'Read configuration' })).not.toBeInTheDocument();
      const path = screen.getByLabelText('Path to Compose file');
      const create = screen.getByRole('button', { name: 'Create project' });
      const filename = 'C:\\Projects\\example-site\\development.yaml';
      expect(create).toBeDisabled();
      if (method === 'entered') {
        fireEvent.change(path, { target: { value: filename } });
      } else {
        mocks.pickDockerComposeFile.mockResolvedValue(filename);
        fireEvent.click(screen.getByRole('button', { name: 'Choose file…' }));
      }
      await screen.findByText('C:\\Projects\\example-site');
      expect(path).toHaveValue(filename);
      expect(domain).toHaveValue('sample-app.test');
      fireEvent.change(domain, { target: { value: 'joomla.test' } });
      fireEvent.click(create);
      await waitFor(() =>
        expect(mocks.importDockerProject).toHaveBeenCalledWith(
          filename,
          'joomla.test',
          'preview-revision',
          expect.any(Function),
          undefined,
        ),
      );
      expect(onCreated).toHaveBeenCalledWith(imported);
      expect(onClose).toHaveBeenCalled();
      expect(mocks.createProject).not.toHaveBeenCalled();
    },
  );

  it('selects Compose import from the domain and keeps it after a Compose file is chosen', async () => {
    const filename = 'C:\\Projects\\example-site\\development.yaml';
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.pickDockerComposeFile.mockResolvedValue(filename);
    mocks.previewDockerImport.mockResolvedValue(composePreview);
    mocks.importDockerProject.mockResolvedValue({
      ...createdProject,
      dependencyDirectories: [],
      startCommand: null,
      hasPackageJson: false,
    });
    const { onClose } = renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    fireEvent.change(domain, { target: { value: 'docker.test' } });
    const template = screen.getByRole('combobox', { name: 'Project template' });
    expect(template).toHaveValue('import:docker-compose');
    fireEvent.change(domain, { target: { value: 'shop.test' } });
    expect(template).toHaveValue('empty');

    fireEvent.change(domain, { target: { value: 'docker.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Choose file…' }));
    await screen.findByText(composePreview.source);
    fireEvent.change(domain, { target: { value: 'shop.test' } });
    expect(template).toHaveValue('import:docker-compose');
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.importDockerProject).toHaveBeenCalledWith(
      filename,
      'shop.test',
      composePreview.revision,
      expect.any(Function),
      undefined,
    );
  });

  it('requires source files for a named volume and uses the selected application directory', async () => {
    const filename = 'C:\\Projects\\example-site\\development.yaml';
    const directory = 'C:\\Projects\\local application';
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.pickDockerComposeFile.mockResolvedValue(filename);
    mocks.pickOsPanelDirectory.mockResolvedValue(directory);
    mocks.previewDockerImport
      .mockResolvedValueOnce({ ...composePreview, source: null })
      .mockResolvedValueOnce({ ...composePreview, source: directory, revision: 'local-revision' });
    mocks.importDockerProject.mockResolvedValue({
      ...createdProject,
      dependencyDirectories: [],
      startCommand: null,
      hasPackageJson: false,
    });
    renderDialog();
    await screen.findByLabelText('Domain name');
    pickMenu('Project template', 'Import from Docker Compose');
    fireEvent.click(screen.getByRole('button', { name: 'Choose file…' }));
    await screen.findByText('No local source directory found');
    const create = screen.getByRole('button', { name: 'Create project' });
    expect(create).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Choose source folder…' }));
    await screen.findByText(directory);
    fireEvent.click(create);
    await waitFor(() =>
      expect(mocks.importDockerProject).toHaveBeenCalledWith(
        filename,
        'sample-app.test',
        'local-revision',
        expect.any(Function),
        directory,
      ),
    );
  });

  it('shows copy progress and restores dependencies only after the user clicks the button', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.previewDockerImport.mockResolvedValue(composePreview);
    mocks.pickDockerComposeFile.mockResolvedValue('C:\\Projects\\example-site\\development.yaml');
    let finishImport: (project: ImportedDockerProject) => void = () => {};
    const pending = new Promise<ImportedDockerProject>((resolve) => {
      finishImport = resolve;
    });
    mocks.importDockerProject.mockImplementation((_path, _domain, _revision, onProgress) => {
      onProgress({ phase: 'copying', bytes: 42, total: 128 });
      return pending;
    });
    let finishRestore = () => {};
    const restoration = new Promise<void>((resolve) => {
      finishRestore = resolve;
    });
    mocks.restoreDockerDependencies.mockImplementation(async (_domain, _directories, onOutput) => {
      onOutput('\u001b[32mRestoring project packages\u001b[0m\n');
      await restoration;
    });
    const { onCreated, onClose } = renderDialog();
    await screen.findByLabelText('Domain name');
    pickMenu('Project template', 'Import from Docker Compose');
    fireEvent.click(screen.getByRole('button', { name: 'Choose file…' }));
    await screen.findByText('C:\\Projects\\example-site');
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    const progress = await screen.findByRole('progressbar', { name: 'Import progress' });
    expect(progress).toHaveAttribute('value', '42');
    expect(progress).toHaveAttribute('max', '128');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();

    await act(async () =>
      finishImport({
        ...createdProject,
        dependencyDirectories: ['.', 'app'],
        startCommand: null,
        hasPackageJson: false,
      }),
    );
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.restoreDockerDependencies).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Start application' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Restore dependencies' }));
    const log = screen.getByText('Restore log').closest('details');
    expect(log).toHaveClass('installation-log');
    expect(log).toHaveAttribute('open');
    expect(screen.getByText('Restoring project packages')).toBeVisible();
    finishRestore();
    await screen.findByText('Dependencies restored.');
    expect(log).not.toHaveAttribute('open');
    expect(mocks.restoreDockerDependencies).toHaveBeenCalledWith(
      'shop.test',
      ['.', 'app'],
      expect.any(Function),
    );
  });

  it('starts and stops the imported Node.js project from the result dialog and allows a retry', async () => {
    const startCommand = 'npm run serve';
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.previewDockerImport.mockResolvedValue({ ...composePreview, startCommand, backendPort: 3000 });
    mocks.pickDockerComposeFile.mockResolvedValue('C:\\Projects\\example-site\\development.yaml');
    mocks.importDockerProject.mockResolvedValue({
      ...createdProject,
      dependencyDirectories: ['.'],
      startCommand,
      hasPackageJson: true,
    });
    mocks.setProjectApplicationRunning.mockRejectedValueOnce(new Error('err.projectApplicationStart'));
    mocks.setProjectApplicationRunning.mockImplementation(async (_project, running) => {
      const status = { running, failed: false, output: '' };
      mocks.getProjectApplicationStatus.mockResolvedValue(status);
      return status;
    });
    const { onClose } = renderDialog();
    await screen.findByLabelText('Domain name');
    pickMenu('Project template', 'Import from Docker Compose');
    fireEvent.click(screen.getByRole('button', { name: 'Choose file…' }));
    await screen.findByText(startCommand);
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    const start = await screen.findByRole('button', { name: 'Start application' });
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.setProjectApplicationRunning).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Restore dependencies' })).toBeEnabled();
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await screen.findByText('Failed to start the application.');
    expect(start).toBeEnabled();

    fireEvent.click(start);
    const stop = await screen.findByRole('button', { name: 'Stop application' });
    expect(mocks.setProjectApplicationRunning).toHaveBeenLastCalledWith(
      expect.objectContaining({ domain: 'shop.test', path: createdProject.path }),
      true,
    );
    fireEvent.click(stop);
    await screen.findByRole('button', { name: 'Start application' });
    expect(mocks.setProjectApplicationRunning).toHaveBeenLastCalledWith(
      expect.objectContaining({ domain: 'shop.test', path: createdProject.path }),
      false,
    );
    expect(mocks.restoreDockerDependencies).not.toHaveBeenCalled();
  });

  it('sorts directories, database files and substituted template paths together', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'SHOP.test' } });
    pickMenu('Project template', 'WordPress — preparation');
    fireEvent.click(screen.getByText('Files to create: 11'));
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '.gitignore',
      '.osp/.gitignore',
      '.osp/apache/shop.test.conf',
      '.osp/caddy/shop.test.conf',
      '.osp/database.json',
      '.osp/nginx/shop.test.conf',
      '.osp/project.ini',
      '.osp/wordpress-readme.md',
      '.osp/wordpress.json',
      'public/',
      'public/.htaccess',
      'public/index.php',
    ]);
    pickMenu('Project template', 'Static site');
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '.osp/project.ini',
      'public/',
      'public/index.html',
      'public/styles.css',
      'README.md',
    ]);
  });

  it('offers a .test domain without silently changing a single-label project name', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    fireEvent.change(domain, { target: { value: 'my-project' } });
    expect(domain).toHaveValue('my-project');
    fireEvent.click(screen.getByRole('button', { name: 'Use my-project.test' }));
    expect(domain).toHaveValue('my-project.test');
    expect(screen.queryByRole('button', { name: 'Use my-project.test' })).not.toBeInTheDocument();
  });

  it('keeps the database control and focus across parent re-renders and commits the choice', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      ...moduleOptions,
      databaseEngines: ['MySQL-8.4', 'PostgreSQL-17'],
    });
    const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
    const context = { lang: 'en', t, plural: makePlural(t, 'en') };
    const dialog = () => (
      <I18nContext.Provider value={context}>
        <CreateProjectDialog
          notify={vi.fn()}
          onCreated={vi.fn()}
          onClose={vi.fn()}
          onRestartPanel={vi.fn()}
        />
      </I18nContext.Provider>
    );
    const view = render(dialog());
    await screen.findByLabelText('Domain name');
    pickMenu('Project template', 'Laravel — preparation');
    const control = screen.getByRole('combobox', { name: 'Database engine' });
    control.focus();
    // Keeping the native control mounted also preserves its picker and keyboard focus.
    view.rerender(dialog());
    expect(screen.getByRole('combobox', { name: 'Database engine' })).toBe(control);
    expect(control).toHaveFocus();
    expect(mocks.getProjectModuleOptions).toHaveBeenCalledTimes(1);
    selectOption(control, 'PostgreSQL-17');
    expect(control).toHaveValue('PostgreSQL-17');
    expect(screen.getByLabelText('Database user')).toHaveValue('postgres');
  });

  it.each(['en', 'ru', 'uk', 'be', 'es'])(
    'passes the current application language %s to scaffold creation',
    async (language) => {
      mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
      mocks.createProject.mockResolvedValue(createdProject);
      const translator = makeTranslator(embeddedDict(language), embeddedDict('en'));
      renderDialog(language);
      fireEvent.change(await screen.findByLabelText(translator('projects.createDomain')), {
        target: { value: 'site.test' },
      });
      pickMenu(translator('templates.label'), starterText(projectTemplate('static').name, language));
      fireEvent.click(screen.getByRole('button', { name: translator('projects.create') }));
      await vi.waitFor(() =>
        expect(mocks.createProject).toHaveBeenCalledWith(
          expect.objectContaining({ domain: 'site.test', template: 'static', language }),
        ),
      );
    },
  );

  it('shows the loading note, then the form with the domain field focused', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();

    expect(screen.getByText('Loading...')).toBeInTheDocument();
    const domain = await screen.findByLabelText('Domain name');
    await waitFor(() => expect(domain).toHaveFocus());
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument();
    // The global engines could not be read in this test — no parentheses.
    const autoLabel = 'Default';
    expect(screen.getByRole('combobox', { name: 'HTTP engine' })).toHaveTextContent(autoLabel);
    expect(screen.getByRole('combobox', { name: 'PHP version' })).toHaveTextContent(autoLabel);
    expect(screen.getByRole('combobox', { name: 'Node.js version' })).toHaveTextContent(autoLabel);
  });

  it('keeps Create disabled until a domain is typed and previews the config path', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();

    const create = await screen.findByRole('button', { name: 'Create project' });
    expect(create).toBeDisabled();

    const domain = screen.getByLabelText('Domain name');
    const pathBadge = { selector: '.ui-path-badge' };
    expect(screen.getByText('home/<domain>', pathBadge)).toBeVisible();
    fireEvent.change(domain, { target: { value: '   ' } });
    expect(create).toBeDisabled();

    fireEvent.change(domain, { target: { value: 'shop' } });
    expect(screen.getByText('home/shop', pathBadge)).toBeVisible();

    fireEvent.change(domain, { target: { value: 'shop.test' } });
    expect(create).toBeEnabled();
    expect(screen.getByText('home/shop.test', pathBadge)).toBeVisible();
    expect(screen.getByText('home/shop.test/.osp/project.ini')).toBeInTheDocument();

    fireEvent.change(domain, { target: { value: '../example' } });
    expect(screen.getByText('home/<domain>', pathBadge)).toBeVisible();
    expect(create).toBeDisabled();
  });

  it('creates the project with trimmed domain and omitted auto engines', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject.mockResolvedValue(createdProject);
    const { notify, onCreated, onRestartPanel, onClose } = renderDialog();

    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: ' shop.test ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.createProject).toHaveBeenCalledWith({
      language: 'en',
      domain: 'shop.test',
      httpEngine: undefined,
      phpEngine: undefined,
      nodeEngine: undefined,
    });
    expect(onCreated).toHaveBeenCalledWith(createdProject);
    expect(notify).toHaveBeenCalledWith('Project shop.test created', {
      label: 'Restart panel',
      run: onRestartPanel,
    });
  });

  it.each([
    ['café.test', 'xn--caf-dma.test'],
    ['XN--CAF-DMA.TEST', 'xn--caf-dma.test'],
    ['\u0432\u0430\u043b\u044e\u0442\u0430.test', 'xn--80aae1b9a9d.test'],
  ])('previews and submits the normalized project domain for %s', async (input, domain) => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    const created = { ...createdProject, domain, path: `C:\\OSPanel\\home\\${domain}` };
    mocks.createProject.mockResolvedValue(created);
    const { onCreated } = renderDialog();

    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: input } });
    expect(screen.getByText(`home/${domain}`, { selector: '.ui-path-badge' })).toBeVisible();
    expect(screen.getByText(`home/${domain}/.osp/project.ini`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ domain }));
  });

  it('rejects malformed punycode before creating a project', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'xn--.test' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid domain name');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('sends only the engines changed away from auto', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject.mockResolvedValue(createdProject);
    const { onClose } = renderDialog();

    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'shop.test' } });
    pickMenu('HTTP engine', 'Nginx_1.25');
    pickMenu('PHP version', 'PHP_8.3');
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.createProject).toHaveBeenCalledWith({
      language: 'en',
      domain: 'shop.test',
      httpEngine: 'Nginx_1.25',
      phpEngine: 'PHP_8.3',
      nodeEngine: undefined,
    });
  });

  it('reports a failed creation and keeps the dialog open', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject.mockRejectedValue(new Error('boom'));
    const { notify, onClose } = renderDialog();

    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'shop.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to create project');
    expect(notify).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('retries publishing the prepared project after its database was created', async () => {
    const stagedPath = 'C:\\OSPanel\\home\\.osp-control-create-example\\project';
    const recovery = '.osp-control-create-example';
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject
      .mockRejectedValueOnce(
        Object.assign(new Error('err.projectCreateRecovery'), {
          params: {
            recovery,
            name: 'shop_db',
            path: stagedPath,
            cause: 'err.projectExists',
            domain: createdProject.domain,
          },
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('err.projectExists'), { params: { domain: createdProject.domain } }),
      )
      .mockResolvedValueOnce(createdProject);
    const { onCreated, onClose } = renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    fireEvent.change(domain, { target: { value: createdProject.domain } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));

    const retry = await screen.findByRole('button', { name: 'Retry publication' });
    const recoveryNotice = screen.getByRole('alert');
    expect(recoveryNotice).toHaveTextContent('Database shop_db was created');
    expect(recoveryNotice).toHaveTextContent(stagedPath);
    expect(domain).toBeDisabled();
    fireEvent.click(retry);

    await vi.waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdProject));
    expect(mocks.createProject).toHaveBeenNthCalledWith(2, { domain: createdProject.domain, recovery });
    expect(mocks.createProject).toHaveBeenNthCalledWith(3, { domain: createdProject.domain, recovery });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shows the occupied domain in the form without notifications and lets the user retry', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject
      .mockRejectedValueOnce(
        Object.assign(new Error('err.projectExists'), { params: { domain: 'taken.test' } }),
      )
      .mockResolvedValueOnce(createdProject);
    const { notify, onCreated, onClose } = renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    const create = screen.getByRole('button', { name: 'Create project' });

    fireEvent.change(domain, { target: { value: 'taken.test' } });
    fireEvent.click(create);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Project taken.test already exists');
    expect(domain.closest('label')?.nextElementSibling).toBe(alert);
    expect(domain).toHaveAccessibleDescription('Project taken.test already exists');
    expect(domain).toHaveAttribute('aria-invalid', 'true');
    expect(domain).toHaveFocus();
    expect(notify).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(domain).toHaveValue('taken.test');

    fireEvent.change(domain, { target: { value: createdProject.domain } });
    expect(alert).not.toBeInTheDocument();
    expect(domain).toHaveAttribute('aria-invalid', 'false');
    fireEvent.click(create);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith(createdProject));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes with a notification when the module options fail to load', async () => {
    mocks.getProjectModuleOptions.mockRejectedValue(new Error('boom'));
    const { notify, onClose } = renderDialog();

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(MODULES_FAILED));
    expect(onClose).toHaveBeenCalled();
    expect(screen.getByText('Loading...')).toBeInTheDocument();
  });

  it('previews a Laravel scaffold and retains the domain when switching templates', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getGlobalProjectEngines.mockResolvedValue({
      httpEngine: 'Apache_2.4',
      phpEngine: 'PHP_8.2',
      nodeEngine: '',
    });
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    fireEvent.change(domain, { target: { value: 'CAFÉ.test' } });
    pickMenu('Project template', 'Yii 3');
    expect(domain).toHaveValue('CAFÉ.test');
    expect(screen.getByText(/click Install Yii 3/)).toBeInTheDocument();
    pickMenu('Project template', 'Laravel — preparation');
    expect(domain).toHaveValue('CAFÉ.test');
    expect(screen.getByText('{base_dir}\\public')).toBeInTheDocument();
    expect(screen.getByText(/click Install Laravel in the project overview/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Files to create: 10'));
    expect(screen.getByText('.osp/nginx/xn--caf-dma.test.conf')).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'HTTP engine' })).toHaveTextContent('Apache_2.4');
    expect(screen.getByRole('combobox', { name: 'PHP version' })).toHaveTextContent('PHP_8.2');
    expect(screen.getByRole('combobox', { name: 'Node.js version' })).toHaveTextContent('Not used');
    pickMenu('Project template', 'Empty project');
    // The auto option shows the global PHP value read from the panel settings.
    expect(screen.getByRole('combobox', { name: 'PHP version' })).toHaveTextContent('Default (PHP_8.2)');
    expect(domain).toHaveValue('CAFÉ.test');
  });

  it('lists only installed compatible PHP modules for Yii 3 and updates the selection when modules change', async () => {
    const available = {
      httpEngines: ['Apache'],
      phpEngines: ['PHP-7.4', 'PHP-8.1', 'PHP-8.2', 'PHP-8.3', 'PHP-8.4', 'PHP-8.5', 'PHP-8.6'],
      nodeEngines: [],
    };
    mocks.getProjectModuleOptions.mockResolvedValue(available);
    mocks.getGlobalProjectEngines.mockResolvedValue({
      httpEngine: 'Apache',
      phpEngine: 'PHP-8.6',
      nodeEngine: '',
    });
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'site.test' } });
    pickMenu('Project template', 'Yii 3');
    const select = screen.getByRole('combobox', { name: 'PHP version' });
    const create = screen.getByRole('button', { name: 'Create project' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['PHP-8.2', 'PHP-8.3', 'PHP-8.4', 'PHP-8.5']);
    expect(select).toHaveValue('PHP-8.5');

    mocks.getProjectModuleOptions.mockResolvedValue({ ...available, phpEngines: ['PHP-8.6'] });
    await act(async () => window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT)));
    expect(create).toBeDisabled();

    mocks.getProjectModuleOptions.mockResolvedValue({ ...available, phpEngines: ['PHP-8.4', 'PHP-8.6'] });
    await act(async () => window.dispatchEvent(new Event(PROJECT_ENGINES_UPDATED_EVENT)));
    expect(select).toHaveValue('PHP-8.4');
    fireEvent.click(create);
    await waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(
        expect.objectContaining({ template: 'yii3', phpEngine: 'PHP-8.4' }),
      ),
    );
  });

  it.each(['wordpress', 'laravel'])(
    'defaults %s to installed Apache even when Nginx is global and preserves a manual override',
    async (template) => {
      mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
      mocks.getGlobalProjectEngines.mockResolvedValue({
        httpEngine: 'Nginx_1.25',
        phpEngine: 'PHP_8.3',
        nodeEngine: '',
      });
      mocks.createProject.mockResolvedValue(createdProject);
      renderDialog();
      fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'site.test' } });
      pickMenu(
        'Project template',
        template === 'wordpress' ? 'WordPress — preparation' : 'Laravel — preparation',
      );
      const http = screen.getByRole('combobox', { name: 'HTTP engine' });
      expect(http).toHaveTextContent('Apache_2.4');
      pickMenu('HTTP engine', 'Nginx_1.25');
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
      await vi.waitFor(() =>
        expect(mocks.createProject).toHaveBeenCalledWith(
          expect.objectContaining({ template, httpEngine: 'Nginx_1.25' }),
        ),
      );
    },
  );

  it.each(['wordpress', 'laravel'])(
    'falls back to an installed server for %s without Apache',
    async (template) => {
      mocks.getProjectModuleOptions.mockResolvedValue({ ...moduleOptions, httpEngines: ['Nginx_1.25'] });
      renderDialog();
      await screen.findByLabelText('Domain name');
      pickMenu(
        'Project template',
        template === 'wordpress' ? 'WordPress — preparation' : 'Laravel — preparation',
      );
      expect(screen.getByRole('combobox', { name: 'HTTP engine' })).toHaveTextContent('Nginx_1.25');
    },
  );

  it('defaults Laravel to a named SQLite database and submits the choice', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'site.test' } });
    pickMenu('Project template', 'Laravel — preparation');
    expect(screen.getByLabelText('Database engine')).toHaveTextContent('SQLite — built in');
    expect(screen.getByLabelText('New database name')).toHaveValue('site_test');
    expect(screen.queryByLabelText('Database password')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('New database name'), { target: { value: '../invalid' } });
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('New database name'), { target: { value: 'site_app' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await vi.waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(
        expect.objectContaining({
          template: 'laravel',
          database: { engine: 'sqlite', name: 'site_app', username: '', password: '' },
        }),
      ),
    );
  });

  it('defaults Symfony to its declared SQLite database', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'site.test' } });
    pickMenu('Project template', 'Symfony');
    expect(screen.getByLabelText('Database engine')).toHaveTextContent('SQLite — built in');
    expect(screen.getByLabelText('New database name')).toHaveValue('site_test');
  });

  it('limits WordPress to MySQL/MariaDB and submits database credentials', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      ...moduleOptions,
      databaseEngines: ['MySQL-8.4', 'PostgreSQL-17', 'MariaDB-11.8'],
    });
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'site.test' } });
    pickMenu('Project template', 'WordPress — preparation');
    const database = screen.getByRole('combobox', { name: 'Database engine' });
    expect(
      within(database)
        .getAllByRole('option')
        .map((item) => item.textContent),
    ).toEqual(['MySQL-8.4', 'MariaDB-11.8', 'Configure later']);
    expect(screen.getByText('public/', { selector: '.ui-path-badge' })).toBeVisible();
    expect(screen.getByText('.osp/database.json', { selector: '.ui-path-badge' })).toBeVisible();
    selectOption(database, 'MySQL-8.4');
    fireEvent.change(screen.getByLabelText('New database name'), { target: { value: 'cms_data' } });
    fireEvent.change(screen.getByLabelText('Database user'), { target: { value: 'local_admin' } });
    fireEvent.change(screen.getByLabelText('Database password'), { target: { value: 'synthetic-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await vi.waitFor(() =>
      expect(mocks.createProject).toHaveBeenCalledWith(
        expect.objectContaining({
          template: 'wordpress',
          database: {
            engine: 'MySQL-8.4',
            name: 'cms_data',
            username: 'local_admin',
            password: 'synthetic-password',
          },
        }),
      ),
    );
  });

  it('allows WordPress preparation without installed database modules', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'site.test' } });
    pickMenu('Project template', 'WordPress — preparation');
    expect(screen.getByLabelText('Database engine')).toHaveTextContent('Configure later');
    expect(screen.getByText(/Install a MySQL or MariaDB module/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled();
  });

  it('prefers running compatible modules while keeping stopped modules selectable', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      httpEngines: ['Apache', 'Nginx'],
      phpEngines: ['PHP-8.3', 'PHP-8.4'],
      nodeEngines: [],
      databaseEngines: ['MySQL-8.4', 'MariaDB-11.8', 'PostgreSQL-17'],
      moduleStatuses: {
        Apache: 'stopped',
        Nginx: 'running',
        'PHP-8.3': 'running',
        'PHP-8.4': 'stopped',
        'MySQL-8.4': 'stopped',
        'MariaDB-11.8': 'running',
        'PostgreSQL-17': 'running',
      },
    });
    mocks.createProject.mockResolvedValue(createdProject);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'site.test' } });
    pickMenu('Project template', 'WordPress — preparation');
    expect(screen.getByRole('combobox', { name: 'HTTP engine' })).toHaveValue('Nginx');
    expect(screen.getByRole('combobox', { name: 'PHP version' })).toHaveValue('PHP-8.3');
    expect(screen.getByRole('combobox', { name: 'Database engine' })).toHaveValue('MariaDB-11.8');
    expect(screen.queryByRole('option', { name: /PostgreSQL/ })).not.toBeInTheDocument();
    pickMenu('PHP version', 'PHP-8.4 · Stopped');
    expect(screen.getByText('Modules to start before installation: PHP-8.4.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(mocks.createProject).toHaveBeenCalledWith(expect.objectContaining({ phpEngine: 'PHP-8.4' }));
    expect(mocks.createProject.mock.calls[0][0]).not.toHaveProperty('approvedModuleStarts');
  });

  it('keeps the scaffold form after module startup fails', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      ...moduleOptions,
      moduleStatuses: { 'Apache_2.4': 'stopped' },
    });
    mocks.createProject.mockRejectedValue(
      Object.assign(new Error('err.projectModuleStart'), { params: { module: 'Apache_2.4' } }),
    );
    const { onClose } = renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    fireEvent.change(domain, { target: { value: 'site.test' } });
    pickMenu('Project template', 'Static site');
    fireEvent.click(screen.getByRole('button', { name: 'Start and create' }));
    expect(mocks.createProject).toHaveBeenCalledWith(
      expect.objectContaining({ approvedModuleStarts: ['Apache_2.4'] }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not start Apache_2.4');
    expect(domain).toHaveValue('site.test');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('defaults SMF to its declared MySQL database family instead of the highest version', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      ...moduleOptions,
      databaseEngines: ['MySQL-8.4', 'PostgreSQL-17', 'MariaDB-11.8'],
    });
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'forum.test' } });
    pickMenu('Project template', 'SMF — preparation');
    expect(screen.getByRole('combobox', { name: 'Database engine' })).toHaveTextContent('MySQL-8.4');
  });

  it('creates a static scaffold with unused runtimes and offers README instructions', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.createProject.mockResolvedValue(createdProject);
    const { notify, onClose } = renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'shop.test' } });
    pickMenu('Project template', 'Static site');
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.createProject).toHaveBeenCalledWith({
      language: 'en',
      domain: 'shop.test',
      template: 'static',
      httpEngine: 'Apache_2.4',
      phpEngine: '',
      nodeEngine: '',
    });
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining('README.md'),
      expect.objectContaining({ label: 'Restart panel' }),
    );
  });

  it('blocks a Node scaffold with a missing runtime and requires an explicit installed version', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'shop.test' } });
    pickMenu('Project template', 'Node.js application');
    expect(screen.getByRole('alert')).toHaveTextContent('No Node.js versions are installed');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: 'Node.js version' })).not.toBeInTheDocument();
    expect(mocks.createProject).not.toHaveBeenCalled();
  });

  it('validates the Node port and locks the creation form while publishing', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue({
      ...moduleOptions,
      nodeEngines: ['Node-22', 'Node-24'],
    });
    let resolveCreate!: (created: CreatedProject) => void;
    mocks.createProject.mockReturnValue(
      new Promise<CreatedProject>((resolve) => {
        resolveCreate = resolve;
      }),
    );
    const { onClose } = renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'shop.test' } });
    pickMenu('Project template', 'Node.js application');
    const port = screen.getByRole('spinbutton', { name: 'Application port' });
    for (const value of ['0', '65536', '3.5', '']) {
      fireEvent.change(port, { target: { value } });
      expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
    }
    fireEvent.change(port, { target: { value: '4321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    expect(mocks.createProject).toHaveBeenCalledWith(
      expect.objectContaining({ template: 'node', backendPort: 4321, nodeEngine: 'Node-24', phpEngine: '' }),
    );
    expect(screen.getByRole('combobox', { name: 'Project template' })).toBeDisabled();
    expect(screen.getByLabelText('Domain name')).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.mouseDown(document.body);
    expect(onClose).not.toHaveBeenCalled();
    resolveCreate(createdProject);
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('copies the NVM command and refreshes installed versions without resetting the form', async () => {
    mocks.getProjectModuleOptions
      .mockResolvedValueOnce({ ...moduleOptions, nvmAvailable: true })
      .mockResolvedValueOnce({
        ...moduleOptions,
        nodeEngines: ['Node-22.0.0', 'Node-24.10.0'],
        nvmAvailable: true,
      });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    renderDialog();
    const domain = await screen.findByLabelText('Domain name');
    fireEvent.change(domain, { target: { value: 'shop.test' } });
    pickMenu('Project template', 'Node.js application');
    pickMenu('HTTP engine', 'Nginx_1.25');
    pickMenu('PHP version', 'PHP_8.2');
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Application port' }), {
      target: { value: '4321' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Copy command' }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('osp node install lts'));
    screen.getByRole('button', { name: 'Refresh versions' }).focus();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh versions' }));
    const node = await screen.findByRole('combobox', { name: 'Node.js version' });
    expect(node).toHaveTextContent('Node-24.10.0');
    expect(screen.queryByRole('combobox', { name: 'Package manager' })).not.toBeInTheDocument();
    expect(domain).toHaveValue('shop.test');
    expect(screen.getByRole('combobox', { name: 'Project template' })).toHaveTextContent(
      'Node.js application',
    );
    expect(screen.getByRole('combobox', { name: 'HTTP engine' })).toHaveTextContent('Nginx_1.25');
    expect(screen.getByRole('combobox', { name: 'PHP version' })).toHaveTextContent('PHP_8.2');
    expect(screen.getByRole('spinbutton', { name: 'Application port' })).toHaveValue(4321);
    expect(screen.getByRole('button', { name: 'Create project' })).toBeEnabled();
    expect(domain).not.toHaveFocus();
  });

  it('explains a missing NVM add-on and keeps the form after a refresh failure', async () => {
    mocks.getProjectModuleOptions
      .mockResolvedValueOnce({ ...moduleOptions, nvmAvailable: false })
      .mockRejectedValueOnce(new Error('failure'));
    const { notify } = renderDialog();
    fireEvent.change(await screen.findByLabelText('Domain name'), { target: { value: 'shop.test' } });
    pickMenu('Project template', 'Node.js application');
    expect(screen.getByRole('alert')).toHaveTextContent('The NVM add-on is not available');
    expect(screen.queryByRole('button', { name: 'Copy command' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh versions' }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(MODULES_FAILED));
    expect(screen.getByLabelText('Domain name')).toHaveValue('shop.test');
    expect(screen.getByRole('button', { name: 'Create project' })).toBeDisabled();
  });

  it('closes on Escape and on an outside mousedown', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    const { onClose } = renderDialog();
    await screen.findByLabelText('Domain name');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe('ProjectModulesDialog', () => {
  const renderDialog = () => {
    const notify = vi.fn<Notify>();
    const onRestartPanel = vi.fn();
    const onClose = vi.fn();
    renderI18n(
      <ProjectModulesDialog
        project={project}
        notify={notify}
        onRestartPanel={onRestartPanel}
        onClose={onClose}
      />,
    );
    return { notify, onRestartPanel, onClose };
  };

  it('loads the saved values and shows the global engine hints', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockResolvedValue(projectSettings);
    mocks.getGlobalProjectEngines.mockResolvedValue({ httpEngine: 'Apache', phpEngine: '', nodeEngine: '' });
    renderDialog();

    const http = await screen.findByRole('combobox', { name: 'HTTP engine' });
    expect(http).toHaveTextContent('Apache_2.4');
    expect(screen.getByRole('combobox', { name: 'PHP version' })).toHaveTextContent('PHP_8.2');
    expect(screen.getByText('Global setting: Apache')).toBeInTheDocument();
    expect(screen.getAllByText('Not set globally — the engine is not used')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    // The auto option carries the global value from the panel settings in parentheses.
    expect(within(http).getAllByRole('option')[0].textContent).toBe('Default (Apache)');
    selectOption(http, 'Default (Apache)');
    expect(http).toHaveValue('auto');
    expect(
      within(screen.getByRole('combobox', { name: 'PHP version' })).getAllByRole('option')[0].textContent,
    ).toBe('Default (not set)');
  });

  it('stays usable and hides the hints when the global engines cannot be read', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockResolvedValue(projectSettings);
    mocks.getGlobalProjectEngines.mockRejectedValue(new Error('boom'));
    renderDialog();

    expect(await screen.findByRole('combobox', { name: 'HTTP engine' })).toHaveTextContent('Apache_2.4');
    expect(screen.queryByText('Global setting: Apache')).not.toBeInTheDocument();
  });

  it('saves the draft, closes the dialog and offers a panel restart', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockResolvedValue(projectSettings);
    mocks.getGlobalProjectEngines.mockRejectedValue(new Error('boom'));
    mocks.saveProjectSettings.mockResolvedValue({ ...projectSettings, httpEngine: 'Nginx_1.25' });
    const { notify, onRestartPanel, onClose } = renderDialog();

    await screen.findByRole('combobox', { name: 'HTTP engine' });
    pickMenu('HTTP engine', 'Nginx_1.25');
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        'Module versions for shop.test saved — restart the panel to apply',
        { label: 'Restart panel', run: onRestartPanel },
      ),
    );
    expect(mocks.saveProjectSettings).toHaveBeenCalledWith('shop.test', {
      httpEngine: 'Nginx_1.25',
      phpEngine: 'PHP_8.2',
      nodeEngine: 'auto',
      tlsEnabled: 'on',
    });
    expect(save).toBeDisabled();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onRestartPanel).not.toHaveBeenCalled();
    notify.mock.calls[0][1]?.run();
    expect(onRestartPanel).toHaveBeenCalledOnce();
  });

  it('reports a failed save without closing or offering a restart', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockResolvedValue(projectSettings);
    mocks.getGlobalProjectEngines.mockRejectedValue(new Error('boom'));
    mocks.saveProjectSettings.mockRejectedValue(new Error('boom'));
    const { notify, onRestartPanel, onClose } = renderDialog();

    await screen.findByRole('combobox', { name: 'HTTP engine' });
    pickMenu('HTTP engine', 'Nginx_1.25');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(MODULES_FAILED));
    expect(notify).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(onRestartPanel).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('opens project.ini from the file link and reports a failure', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockResolvedValue(projectSettings);
    mocks.getGlobalProjectEngines.mockRejectedValue(new Error('boom'));
    mocks.openFileExternally.mockRejectedValue(new Error('boom'));
    const { notify } = renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: '.osp/project.ini' }));

    expect(mocks.openFileExternally).toHaveBeenCalledWith(
      'C:\\OSPanel\\domains\\shop.test\\.osp\\project.ini',
    );
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Failed to open the file'));
  });

  it('tells that the settings file does not exist yet', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockResolvedValue({ ...projectSettings, fileExists: false });
    mocks.getGlobalProjectEngines.mockRejectedValue(new Error('boom'));
    renderDialog();

    expect(await screen.findByText('The settings file will be created on save')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '.osp/project.ini' })).not.toBeInTheDocument();
  });

  it('closes with a notification when the project settings fail to load', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockRejectedValue(new Error('boom'));
    const { notify, onClose } = renderDialog();

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(MODULES_FAILED));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes on an outside mousedown', async () => {
    mocks.getProjectModuleOptions.mockResolvedValue(moduleOptions);
    mocks.getProjectSettings.mockResolvedValue(projectSettings);
    mocks.getGlobalProjectEngines.mockRejectedValue(new Error('boom'));
    const { onClose } = renderDialog();

    await screen.findByRole('combobox', { name: 'HTTP engine' });
    fireEvent.mouseDown(document.body);
    expect(onClose).toHaveBeenCalled();
  });
});
