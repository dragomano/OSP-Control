import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectStartersWorkspace } from '../src/components/pages/ProjectStartersWorkspace';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import { BUILTIN_STARTERS, DEFAULT_STARTERS } from '../src/projectTemplates';

const mocks = vi.hoisted(() => ({
  listProjectStarters: vi.fn(),
  saveProjectStarter: vi.fn(),
  deleteProjectStarter: vi.fn(),
  openProjectStartersFolder: vi.fn(),
  askConfirm: vi.fn(),
}));

vi.mock('../src/projectStarters', async (original) => ({
  ...(await original<typeof import('../src/projectStarters')>()),
  ...mocks,
}));
vi.mock('../src/ospanel', async (original) => ({
  ...(await original<typeof import('../src/ospanel')>()),
  askConfirm: mocks.askConfirm,
}));

const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));

// jsdom renders dialog elements but does not implement native modal methods.
if (!HTMLDialogElement.prototype.showModal) {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.saveProjectStarter.mockImplementation(async (starter) => ({ ...starter, revision: 'new-revision' }));
  mocks.listProjectStarters.mockResolvedValue(
    DEFAULT_STARTERS.map((document) => ({
      id: document.manifest.id,
      document: structuredClone(document),
      error: null,
    })),
  );
});

afterEach(() => cleanup());

const renderWorkspace = () => {
  const notify = vi.fn();
  const onClose = vi.fn();
  render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
      <ProjectStartersWorkspace notify={notify} onClose={onClose} />
    </I18nContext.Provider>,
  );
  return { notify, onClose };
};

const editablePhpEntry = () => {
  const document = structuredClone(BUILTIN_STARTERS.find((doc) => doc.manifest.id === 'php'));
  if (!document) throw new Error('Missing built-in PHP starter');
  document.manifest.id = 'example-php';
  document.manifest.name = { en: 'Example PHP application' };
  document.builtin = false;
  document.revision = 'example-revision';
  return { id: document.manifest.id, document, error: null };
};

describe('ProjectStartersWorkspace', () => {
  it('lists built-in templates as read-only and shipped starters as editable', async () => {
    renderWorkspace();
    expect(screen.getByText('Built-in templates')).toBeVisible();
    expect(await screen.findByRole('button', { name: /Laravel/ })).toBeVisible();
    for (const name of [
      'Empty project',
      'Static site',
      'PHP application',
      'Node.js application',
      'Rust application',
      'Go application',
    ]) {
      expect(screen.getByRole('button', { name: `Duplicate ${name}` })).toBeVisible();
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('omits shipped starters that are missing from the catalog', async () => {
    mocks.listProjectStarters.mockResolvedValue([]);
    renderWorkspace();

    await waitFor(() => expect(mocks.listProjectStarters).toHaveBeenCalled());
    expect(screen.getByText('Empty project')).toBeVisible();
    expect(screen.getByText('Static site')).toBeVisible();
    expect(screen.getByText('PHP application')).toBeVisible();
    expect(screen.getByText('Node.js application')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Laravel/ })).not.toBeInTheDocument();
  });

  it('duplicates a built-in package with editable assets and settings', async () => {
    renderWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate PHP application' }));
    fireEvent.change(await screen.findByLabelText('Template ID'), { target: { value: 'example-php' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Example PHP application' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Files' }));
    fireEvent.change(screen.getByLabelText('Editable project configuration files'), {
      target: { value: 'public/settings.ini' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    expect(mocks.saveProjectStarter.mock.calls[0][0]).toMatchObject({
      builtin: false,
      assets: { 'files/public/index.php': expect.any(String) },
      manifest: { id: 'example-php', php: true, applicationFiles: ['public/settings.ini'] },
    });
  });

  it('edits and saves domain aliases on a custom starter', async () => {
    const entry = editablePhpEntry();
    entry.document.manifest.domainAliases = ['ex'];
    mocks.listProjectStarters.mockResolvedValue([entry]);
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example PHP application/ }));
    const aliases = await screen.findByLabelText('Domain aliases (one per line)');
    const save = screen.getByRole('button', { name: 'Save' });

    expect(aliases).toHaveValue('ex');
    fireEvent.change(aliases, { target: { value: 'ex\ninvalid/alias' } });
    expect(save).toBeDisabled();
    fireEvent.change(aliases, { target: { value: 'ex\nexample-app' } });
    fireEvent.click(save);

    await waitFor(() =>
      expect(mocks.saveProjectStarter).toHaveBeenCalledWith(
        expect.objectContaining({
          manifest: expect.objectContaining({ id: entry.id, domainAliases: ['ex', 'example-app'] }),
        }),
      ),
    );
  });

  it('edits and saves the required add-ons on a duplicate starter', async () => {
    renderWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate Rust application' }));
    fireEvent.change(await screen.findByLabelText('Template ID'), { target: { value: 'example-backend' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rust', pressed: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Go', pressed: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(mocks.saveProjectStarter).toHaveBeenCalledWith(
        expect.objectContaining({
          manifest: expect.objectContaining({ id: 'example-backend', requiredAddons: ['go'] }),
        }),
      ),
    );
  });

  it('edits and saves an example on a duplicate starter', async () => {
    renderWorkspace();
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate Go application' }));
    fireEvent.change(await screen.findByLabelText('Template ID'), { target: { value: 'example-go' } });
    fireEvent.change(screen.getByDisplayValue('Laravel setup example'), {
      target: { value: 'Example setup' },
    });
    const installer = screen.getAllByLabelText('Example installer')[1] as HTMLTextAreaElement;
    const settings = JSON.parse(installer.value);
    fireEvent.change(installer, {
      target: {
        value: JSON.stringify({
          ...settings,
          button: 'Set up the application',
          tool: { ...settings.tool, installButton: 'Get the CLI' },
        }),
      },
    });
    const database = screen.getAllByLabelText('Database')[1] as HTMLTextAreaElement;
    fireEvent.change(database, {
      target: { value: JSON.stringify({ ...JSON.parse(database.value), engines: ['sqlite', 'postgresql'] }) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(mocks.saveProjectStarter).toHaveBeenCalledWith(
        expect.objectContaining({
          manifest: expect.objectContaining({
            id: 'example-go',
            examples: expect.arrayContaining([
              expect.objectContaining({
                id: 'laravel',
                label: expect.objectContaining({ en: 'Example setup' }),
                installer: expect.objectContaining({
                  button: 'Set up the application',
                  tool: expect.objectContaining({ installButton: 'Get the CLI' }),
                }),
                database: expect.objectContaining({ engines: ['sqlite', 'postgresql'] }),
              }),
            ]),
          }),
        }),
      ),
    );
  });

  it('saves a Composer source and dotted environment settings and discards a legacy payload name', async () => {
    const doc = structuredClone(DEFAULT_STARTERS.find((item) => item.manifest.id === 'codeigniter'));
    if (!doc?.manifest.install) throw new Error('Missing Composer fixture');
    doc.manifest.id = 'example-composer';
    doc.manifest.name = 'Example Composer application';
    doc.manifest.install.createProject = 'example/application';
    doc.manifest.install.payload.composerName = 'example/application';
    mocks.listProjectStarters.mockResolvedValue([{ id: doc.manifest.id, document: doc, error: null }]);

    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example Composer application/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    expect(screen.queryByLabelText('composer.json package name')).not.toBeInTheDocument();
    const source = screen.getByLabelText('Composer package (create-project)');
    expect(source).toHaveValue('example/application');
    fireEvent.change(source, { target: { value: 'example/replacement' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Environment and SQLite' }));
    expect(screen.getByLabelText('Environment source file')).toHaveValue('env');
    const variables = screen.getByLabelText('Environment variables');
    expect(variables).toHaveValue('app.baseURL={url}/\napp.indexPage=');
    fireEvent.change(variables, { target: { value: 'app.baseURL={url}/\napp.indexPage=front.php' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    const { install } = mocks.saveProjectStarter.mock.calls[0][0].manifest;
    expect(install.createProject).toBe('example/replacement');
    expect(install.env).toEqual({ 'app.baseURL': '{url}/', 'app.indexPage': 'front.php' });
    expect(JSON.parse(JSON.stringify(install.payload))).toEqual({
      files: doc.manifest.install.payload.files,
    });
  });

  it('edits the CakePHP Composer version constraint and setup scripts on a synthetic starter', async () => {
    const doc = structuredClone(DEFAULT_STARTERS.find((item) => item.manifest.id === 'cakephp'));
    if (!doc?.manifest.install) throw new Error('Missing CakePHP fixture');
    doc.manifest.id = 'example-cakephp';
    doc.manifest.name = 'Example CakePHP application';
    mocks.listProjectStarters.mockResolvedValue([{ id: doc.manifest.id, document: doc, error: null }]);

    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example CakePHP application/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    const source = screen.getByLabelText('Composer package (create-project)');
    expect(source).toHaveValue('cakephp/app:~5.4');
    expect(screen.getByRole('switch', { name: 'Run package scripts' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.change(source, { target: { value: 'example/framework:~5.4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    const { install } = mocks.saveProjectStarter.mock.calls[0][0].manifest;
    expect(install.createProject).toBe('example/framework:~5.4');
    expect(install.scripts).toBe(true);
  });

  it('edits archive checks, checksums and a database setup on a starter with a synthetic ID', async () => {
    const doc = structuredClone(DEFAULT_STARTERS.find((item) => item.manifest.id === 'flarum'));
    if (!doc) throw new Error('Missing archive setup fixture');
    doc.manifest.id = 'example-forum';
    doc.manifest.name = 'Example forum';
    doc.assets['example.php'] = '<?php exit(0);';
    mocks.listProjectStarters.mockResolvedValue([{ id: doc.manifest.id, document: doc, error: null }]);

    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example forum/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    expect(screen.queryByLabelText('Composer package (create-project)')).not.toBeInTheDocument();
    const payloadName = screen.getByLabelText('composer.json package name');
    expect(payloadName).toHaveValue('flarum/flarum');
    fireEvent.change(payloadName, { target: { value: 'example/forum' } });
    const checksums = screen.getByLabelText('SHA-256 by PHP version (version=hash)');
    const previous = (checksums as HTMLTextAreaElement).value;
    const hash = 'a'.repeat(64);
    fireEvent.change(checksums, { target: { value: `${previous}\n8.6` } });
    expect(checksums).toHaveValue(`${previous}\n8.6`);
    fireEvent.change(checksums, { target: { value: `${previous}\n8.6=${hash}` } });
    fireEvent.click(screen.getByRole('tab', { name: 'Install options' }));
    fireEvent.change(screen.getByLabelText('Frontend build script'), { target: { value: 'build-assets' } });
    fireEvent.change(screen.getByLabelText('Packages allowed to run build scripts in pnpm (one per line)'), {
      target: { value: 'example-native\n@example/browser' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Application setup' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Run a script from the starter package' }));
    fireEvent.change(screen.getByLabelText('Setup command, one argument per line'), {
      target: { value: 'example.php\n{file}' },
    });
    fireEvent.change(screen.getByLabelText('Setup result file'), { target: { value: 'example.php' } });
    const request = screen.getByLabelText('Setup request JSON');
    fireEvent.change(request, { target: { value: '{' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(request, { target: { value: '{"domain":"{domain}"}' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    expect(mocks.saveProjectStarter.mock.calls[0][0].manifest.install).toMatchObject({
      archive: { sha256ByPhpVersion: { '8.6': hash } },
      payload: { composerName: 'example/forum' },
      nodeBuildScript: 'build-assets',
      pnpmAllowedBuilds: ['example-native', '@example/browser'],
      setup: {
        packageScript: true,
        command: ['example.php', '{file}'],
        resultFile: 'example.php',
        request: { domain: '{domain}' },
      },
    });
  });

  it('edits the PHP minimum and pinned archive checksum for a starter with a synthetic ID', async () => {
    const doc = structuredClone(DEFAULT_STARTERS.find((item) => item.manifest.id === 'joomla'));
    if (!doc) throw new Error('Missing archive fixture');
    doc.manifest.id = 'example-cms';
    doc.manifest.name = 'Example CMS';
    mocks.listProjectStarters.mockResolvedValue([{ id: doc.manifest.id, document: doc, error: null }]);

    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example CMS/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    const minimum = screen.getByLabelText('Minimum PHP version (major.minor)');
    expect(minimum).toHaveValue('8.3');
    fireEvent.change(minimum, { target: { value: '8.4' } });
    const sha256 = 'b'.repeat(64);
    fireEvent.change(screen.getByLabelText('Archive SHA-256'), { target: { value: sha256 } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    expect(mocks.saveProjectStarter.mock.calls[0][0].manifest.install).toMatchObject({
      phpMinVersion: '8.4',
      archive: { sha256 },
    });
  });

  it('adds, edits and deletes project variants through dialogs and reopens the saved catalog', async () => {
    const doc = structuredClone(DEFAULT_STARTERS.find((item) => item.manifest.id === 'laravel'));
    if (!doc?.manifest.install?.projectVariants) throw new Error('Missing variants fixture');
    doc.manifest.id = 'example-framework';
    doc.manifest.name = 'Example framework';
    doc.manifest.install.projectVariants.items = [{ package: 'example/old-kit' }];
    mocks.listProjectStarters.mockResolvedValue([{ id: doc.manifest.id, document: doc, error: null }]);
    mocks.saveProjectStarter.mockImplementation(async (starter) => {
      const saved = { ...starter, revision: 'new-revision' };
      mocks.listProjectStarters.mockResolvedValue([{ id: saved.manifest.id, document: saved, error: null }]);
      return saved;
    });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example framework/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Install options' }));
    const table = () => within(screen.getByRole('table'));
    expect(table().getByRole('columnheader', { name: 'Package' })).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Package' })).not.toBeInTheDocument();
    fireEvent.click(table().getByRole('button', { name: 'Edit example/old-kit' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    const add = within(screen.getByRole('dialog', { name: 'Add starter kit' }));
    fireEvent.change(add.getByLabelText('Package'), { target: { value: 'example/new-kit' } });
    fireEvent.change(add.getByLabelText('Name'), { target: { value: 'Example kit' } });
    fireEvent.change(add.getByLabelText('Repository URL (optional)'), {
      target: { value: 'http://example.test/kit' },
    });
    fireEvent.click(add.getByRole('button', { name: 'Add' }));
    expect(add.getByRole('alert')).toHaveTextContent('Enter an HTTPS repository URL without credentials.');
    fireEvent.change(add.getByLabelText('Repository URL (optional)'), {
      target: { value: 'https://example.test/kit' },
    });
    fireEvent.click(add.getByRole('button', { name: 'Add' }));
    const repositoryLink = table().getByRole('link', { name: 'Repository' });
    expect(repositoryLink).toHaveAttribute('href', 'https://example.test/kit');
    expect(repositoryLink).toHaveTextContent(/^$/);
    fireEvent.click(table().getByRole('button', { name: 'Edit Example kit' }));
    const edit = within(screen.getByRole('dialog', { name: 'Edit starter kit' }));
    const note = 'Install the frontend dependencies.\nBuild the assets.';
    fireEvent.change(edit.getByLabelText('Installation note (optional)'), { target: { value: note } });
    fireEvent.click(edit.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    expect(mocks.saveProjectStarter.mock.calls[0][0].manifest.install.projectVariants.items).toEqual([
      {
        package: 'example/new-kit',
        label: 'Example kit',
        repository: 'https://example.test/kit',
        hint: note,
      },
    ]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'All templates' }));
    fireEvent.click(await screen.findByRole('button', { name: /Example framework/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Install options' }));
    fireEvent.click(table().getByRole('button', { name: 'Edit Example kit' }));
    expect(screen.getByLabelText('Package')).toHaveValue('example/new-kit');
    expect(screen.getByLabelText('Installation note (optional)')).toHaveValue(note);
  });

  it('edits and reopens scaffold options on a starter with a synthetic ID', async () => {
    const doc = structuredClone(DEFAULT_STARTERS.find((item) => item.manifest.id === 'astro'));
    if (!doc?.manifest.install?.nodeScaffold) throw new Error('Missing package initializer fixture');
    doc.manifest.id = 'example-ui';
    doc.manifest.name = 'Example UI';
    mocks.listProjectStarters.mockResolvedValue([{ id: doc.manifest.id, document: doc, error: null }]);
    mocks.saveProjectStarter.mockImplementation(async (starter) => {
      const saved = { ...starter, revision: 'new-revision' };
      mocks.listProjectStarters.mockResolvedValue([{ id: saved.manifest.id, document: saved, error: null }]);
      return saved;
    });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example UI/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Install options' }));
    const editor = await screen.findByRole('textbox', { name: 'Node.js scaffold options' });
    const config = {
      ...doc.manifest.install.nodeScaffold,
      templates: [{ id: 'plain', preset: 'vanilla', label: 'Plain JavaScript' }],
      options: {
        label: 'Features',
        command: ['setup'],
        flags: ['--yes'],
        items: [
          { id: 'search', label: 'Search' },
          { id: 'feed', label: 'Feed' },
        ],
      },
    };
    fireEvent.change(editor, { target: { value: JSON.stringify(config) } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    expect(mocks.saveProjectStarter.mock.calls[0][0].manifest.install.nodeScaffold).toEqual(config);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
    fireEvent.click(screen.getByRole('button', { name: 'All templates' }));
    fireEvent.click(await screen.findByRole('button', { name: /Example UI/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Install options' }));
    expect(await screen.findByRole('textbox', { name: 'Node.js scaffold options' })).toHaveValue(
      JSON.stringify(config, null, 2),
    );
  });

  it('edits Node.js actions and package translations independently of the app language', async () => {
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /VitePress/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Node.js actions' }));
    fireEvent.change(screen.getByLabelText('Minimum Node.js major version'), { target: { value: '24' } });
    fireEvent.change(screen.getAllByLabelText('npm script')[0], { target: { value: 'compile' } });
    fireEvent.change(screen.getByLabelText('Language of the texts'), { target: { value: 'es' } });
    fireEvent.change(screen.getByLabelText('Port field label'), { target: { value: 'Puerto de prueba' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    expect(mocks.saveProjectStarter.mock.calls[0][0].manifest.nodeTools).toMatchObject({
      minVersion: [24, expect.any(Number)],
      actions: [expect.objectContaining({ script: 'compile' }), expect.anything()],
      portLabel: { es: 'Puerto de prueba', en: expect.any(String) },
    });
  });

  it('reports a broken user folder without dropping the rest of the catalog', async () => {
    mocks.listProjectStarters.mockResolvedValue([
      { id: 'broken', document: null, error: { code: 'err.projectTemplateInvalid' } },
      editablePhpEntry(),
    ]);
    renderWorkspace();
    expect(await screen.findByRole('button', { name: /Example PHP application/ })).toBeVisible();
    expect(screen.getByText('broken')).toBeVisible();
  });

  it('opens a starter whose install section arrived as an explicit null', async () => {
    const entry = editablePhpEntry();
    // Rust serializes an absent optional section as null in older documents.
    entry.document.manifest.install = null as unknown as undefined;
    mocks.listProjectStarters.mockResolvedValue([entry]);
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example PHP application/ }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Example PHP application' })).toBeVisible();
    expect(screen.getByRole('tab', { name: 'Install' })).toBeVisible();
  });

  it('opens starters whose manifest leaves optional install collections out', async () => {
    // Shipped starter.json files omit empty collections; Rust fills defaults on read,
    // while documents built straight from JSON must get the same shape.
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /WordPress/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    expect(screen.getByRole('tabpanel', { name: 'Install texts' })).toBeVisible();
  });

  it('edits the manifest fields and saves through the adapter', async () => {
    mocks.listProjectStarters.mockResolvedValue([editablePhpEntry()]);
    const { notify } = renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example PHP application/ }));
    const name = (await screen.findByLabelText('Name')) as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'My PHP starter' } });
    await waitFor(() => expect(name.value).toBe('My PHP starter'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    expect(notify).toHaveBeenCalledWith('Template saved');
  });

  it('switches to the web server tab and keeps per-engine configs separate', async () => {
    mocks.listProjectStarters.mockResolvedValue([editablePhpEntry()]);
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example PHP application/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Web server' }));
    // The PHP starter defines no web server configs: an empty state offers
    // to create one, and after creation the engine file editor appears.
    expect(screen.getByText(/No configuration for this web server/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create configuration' }));
    expect(screen.getByText(/\.osp\/nginx\/example-php\.conf/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'starter.json' }));
    expect(screen.getByLabelText('starter.json')).toBeVisible();
  });

  it('edits the install section: enable, texts and the composer command', async () => {
    mocks.listProjectStarters.mockResolvedValue([editablePhpEntry()]);
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Example PHP application/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    // The PHP starter has no install section: the tab starts switched off.
    fireEvent.click(screen.getByRole('button', { name: 'Add install section' }));
    const buttonField = await screen.findByLabelText('Install button');
    expect(buttonField).toHaveValue('Example PHP application');
    const logField = screen.getByLabelText('Output label');
    expect(logField).toHaveValue('');
    expect(logField).toHaveAttribute('placeholder', 'Installation log');
    fireEvent.change(logField, { target: { value: 'Example setup log' } });
    expect(screen.queryByLabelText('Composer package (create-project)')).toBeNull();
    fireEvent.change(buttonField, { target: { value: 'Install application' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    expect(screen.queryByLabelText('Install button')).toBeNull();
    fireEvent.change(screen.getByLabelText('Composer package (create-project)'), {
      target: { value: 'vendor/package' },
    });
    const phpVersions = screen.getByLabelText('Compatible PHP versions (one per line)');
    fireEvent.change(phpVersions, { target: { value: '8.4\n8.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    const saved = mocks.saveProjectStarter.mock.calls[0][0];
    expect(saved.manifest.install.createProject).toBe('vendor/package');
    expect(saved.manifest.install.phpVersions).toEqual(['8.4', '8.5']);
    expect(saved.manifest.install.button).toMatchObject({ en: 'Install application' });
    expect(saved.manifest.install.log).toBe('Example setup log');
    fireEvent.click(screen.getByRole('tab', { name: 'Install texts' }));
    expect(screen.getByLabelText('Install button')).toHaveValue('Install application');
    expect(screen.getByLabelText('Output label')).toHaveValue('Example setup log');
    fireEvent.change(screen.getByLabelText('Output label'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    expect(screen.getByLabelText('Compatible PHP versions (one per line)')).toHaveValue('8.4\n8.5');

    // The archive engine replaces the composer fields and parses the line-based maps.
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    fireEvent.change(screen.getByLabelText('Archive URL ({version} is resolved from the catalog)'), {
      target: { value: 'https://example.org/app-{version}.zip' },
    });
    fireEvent.change(screen.getByLabelText('Required archive files'), {
      target: { value: 'index.php\nwp-load.php' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Environment and SQLite' }));
    expect(screen.queryByLabelText('Required archive files')).toBeNull();
    fireEvent.change(screen.getByLabelText('Environment variables'), {
      target: { value: 'APP_ENV=local' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Configuration templates' }));
    fireEvent.change(screen.getByLabelText('Random keys (name=bytes)'), {
      target: { value: 'appSalt=32' },
    });
    fireEvent.change(screen.getByLabelText('Config files (template=destination)'), {
      target: { value: 'config.php=public/config.php' },
    });
    fireEvent.change(screen.getByLabelText('Config patches (JSON asset=destination)'), {
      target: { value: 'defaults.json=public/setup.php' },
    });
    fireEvent.change(screen.getByLabelText('Files kept from the scaffold'), {
      target: { value: '.gitignore' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Install phases' }));
    fireEvent.change(await screen.findByLabelText('Checking the scaffold…'), {
      target: { value: 'Checking…' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalledTimes(2));
    const archived = mocks.saveProjectStarter.mock.calls[1][0];
    expect(archived.manifest.install.log).toBeUndefined();
    expect(archived.manifest.install.phpVersions).toBeUndefined();
    expect(archived.manifest.install.archive.url).toBe('https://example.org/app-{version}.zip');
    expect(archived.manifest.install.archive.extract.requiredFiles).toEqual(['index.php', 'wp-load.php']);
    expect(archived.manifest.install.env).toEqual({ APP_ENV: 'local' });
    expect(archived.manifest.install.randomHex).toEqual({ appSalt: 32 });
    expect(archived.manifest.install.configFiles).toEqual([
      { template: 'config.php', to: 'public/config.php' },
    ]);
    expect(archived.manifest.install.configPatches).toEqual([
      { template: 'defaults.json', to: 'public/setup.php' },
    ]);
    expect(archived.manifest.install.keep).toEqual(['.gitignore']);
    expect(archived.manifest.install.phases.preparing).toBe('Checking…');

    // Back to Composer: the archive section is dropped, the command field returns.
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    expect(screen.getByLabelText('Required archive files')).toHaveValue('index.php\nwp-load.php');
    fireEvent.click(screen.getByRole('button', { name: 'Composer' }));
    expect(screen.getByLabelText('Composer package (create-project)')).toBeInTheDocument();

    // Toggling the section off removes the install button from the starter.
    fireEvent.click(screen.getByRole('switch', { name: 'One-click install' }));
    expect(screen.queryByLabelText('Composer package (create-project)')).toBeNull();
  });

  it('keeps boolean settings on switches and saves their state', async () => {
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Laravel/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Install' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Engine' }));
    const scripts = screen.getByRole('switch', { name: 'Run package scripts' });
    expect(scripts).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(scripts);
    expect(scripts).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('tab', { name: 'Database' }));
    const database = screen.getByRole('switch', { name: 'Ask for a database when creating a project' });
    expect(database).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(database);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectStarter).toHaveBeenCalled());
    const saved = mocks.saveProjectStarter.mock.calls[0][0];
    expect(saved.manifest.install.scripts).toBe(true);
    expect(saved.manifest.database.enabled).toBe(false);
  });
});
