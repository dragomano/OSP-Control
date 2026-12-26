import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectWorkspace } from '../src/components/pages/ProjectWorkspace';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import type { OsPanelProject, ProjectTaskResult } from '../src/ospanel';

const mocks = vi.hoisted(() => ({
  readProjectWorkspace: vi.fn(),
  readProjectFile: vi.fn(),
  saveProjectFile: vi.fn(),
  runProjectTask: vi.fn(),
  runStarterNodeAction: vi.fn(),
  runProjectNodeAction: vi.fn(),
  getProjectApplicationStatus: vi.fn(),
  setProjectApplicationRunning: vi.fn(),
  updateProjectComposerDependencies: vi.fn(),
  getNodePackageManagers: vi.fn(),
  saveProjectNodePackageManager: vi.fn(),
  getProjectModuleOptions: vi.fn(),
  getGlobalProjectEngines: vi.fn(),
  askConfirm: vi.fn(),
  readProjectMenu: vi.fn(),
  writeProjectMenu: vi.fn(),
  readMenu: vi.fn(),
  writeMenu: vi.fn(),
  diagnoseProject: vi.fn(),
  getProjectStarterModuleStatuses: vi.fn(),
  installProjectStarter: vi.fn(),
  installProjectExample: vi.fn(),
  installProjectExampleTool: vi.fn(),
  openFileExternally: vi.fn(),
  openInBrowser: vi.fn(),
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
const content =
  '\uFEFF[shop.test]\r\nphp_engine = PHP-8.3\r\n\r\n[api.shop.test]\r\nweb_root = {base_dir}\\api\r\n';
const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const setup = () => {
  const onClose = vi.fn();
  const notify = vi.fn();
  render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
      <ProjectWorkspace
        project={project}
        notify={notify}
        onClose={onClose}
        onOpenTerminal={vi.fn()}
        onRestartPanel={vi.fn()}
      />
    </I18nContext.Provider>,
  );
  return { onClose, notify };
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.readProjectWorkspace.mockResolvedValue({ baseDir: project.path, content, files: [] });
  mocks.getProjectStarterModuleStatuses.mockResolvedValue({});
  mocks.getProjectApplicationStatus.mockResolvedValue({ running: false, failed: false, output: '' });
  mocks.getNodePackageManagers.mockResolvedValue([]);
  mocks.getProjectModuleOptions.mockResolvedValue({
    httpEngines: ['Nginx', 'Apache'],
    phpEngines: ['PHP-8.3', 'PHP-8.4'],
    nodeEngines: [],
  });
  mocks.getGlobalProjectEngines.mockResolvedValue({
    httpEngine: 'Nginx',
    phpEngine: 'PHP-8.3',
    nodeEngine: '',
  });
  mocks.readProjectFile.mockResolvedValue(null);
  mocks.saveProjectFile.mockImplementation(async (_project, _file, _old, draft) => ({
    content: draft,
    backupPath: null,
  }));
  mocks.askConfirm.mockResolvedValue(false);
  mocks.readProjectMenu.mockResolvedValue({ items: [], revision: 'project-initial' });
  mocks.diagnoseProject.mockResolvedValue({
    domain: 'shop.test',
    checkedAt: 1234,
    checks: [
      {
        id: 'config',
        group: 'configuration',
        status: 'error',
        title: 'diag.title.config',
        message: 'diag.config.invalid',
        hint: 'diag.hint.config',
        params: {},
        evidence: '',
        tab: null,
        filePath: null,
      },
    ],
  });
  mocks.writeProjectMenu.mockImplementation(async (_project, items) => ({
    document: { items, revision: 'project-saved' },
    backupPath: null,
  }));
});
afterEach(cleanup);

it('opens the configured workspace URL with the inherited scheme and port', async () => {
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content: '[shop.test]\nbase_url = {host_scheme}://{host}{scheme_port}/admin\n',
    files: [],
  });
  mocks.getGlobalProjectEngines.mockResolvedValue({
    webDefaults: { tls_enabled: 'off', http_port: '8080' },
  });
  setup();

  const open = screen.getByRole('button', { name: t('common.open') });
  await waitFor(() => expect(open).toBeEnabled());
  fireEvent.click(open);
  expect(mocks.openInBrowser).toHaveBeenCalledWith('http://shop.test:8080/admin');
});

it('passes the chosen framework to the package initializer after a manager is selected', async () => {
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content: '[shop.test]\nnode_engine = Node-24.0.0\n',
    files: [],
    installers: { vite: 'pending' },
  });
  mocks.getProjectModuleOptions.mockResolvedValue({
    httpEngines: [],
    phpEngines: [],
    nodeEngines: ['Node-24.0.0'],
  });
  mocks.getNodePackageManagers.mockResolvedValue(['npm', 'pnpm']);
  mocks.saveProjectNodePackageManager.mockResolvedValue(undefined);
  mocks.installProjectStarter.mockResolvedValue({ backupPath: 'C:\\Example\\backups\\vite' });
  setup();

  const frameworks = await screen.findByRole('combobox', { name: 'Framework' });
  expect(Array.from((frameworks as HTMLSelectElement).options, ({ text }) => text)).toEqual([
    'React',
    'Vue',
    'Solid.js',
    'Alpine.js',
    'Preact',
    'Svelte',
  ]);
  const install = screen.getByRole('button', { name: 'Set up Vite' });
  fireEvent.change(frameworks, { target: { value: 'alpine' } });
  const manager = screen.getByRole('combobox', { name: 'Package manager' });
  await within(manager).findByRole('option', { name: 'pnpm' });
  expect(manager).toHaveDisplayValue('npm (default)');
  await waitFor(() => expect(install).toBeEnabled());
  fireEvent.change(manager, { target: { value: 'pnpm' } });
  await waitFor(() => expect(manager).toHaveValue('pnpm'));
  await waitFor(() => expect(install).toBeEnabled());
  fireEvent.click(install);
  expect(mocks.installProjectStarter).toHaveBeenCalledWith(
    project,
    'vite',
    expect.any(Function),
    [],
    undefined,
    'alpine',
  );
});

it('launches VitePress preview and build from the project overview', async () => {
  const stdout = ['Installing dependencies', ...Array(24).fill('Rendering a page'), 'Build complete'].join(
    '\n',
  );
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content: content.replace('php_engine = PHP-8.3', 'php_engine = PHP-8.3\r\nnode_engine = Node-24.0.0'),
    files: [],
    nodeStarterId: 'vitepress',
  });
  mocks.getProjectModuleOptions.mockResolvedValue({
    httpEngines: [],
    phpEngines: [],
    nodeEngines: ['Node-24.0.0'],
  });
  mocks.getNodePackageManagers.mockResolvedValue(['npm', 'deno']);
  mocks.saveProjectNodePackageManager.mockResolvedValue(undefined);
  mocks.runStarterNodeAction.mockResolvedValue({
    exitCode: 0,
    stdout,
    stderr: '',
    truncated: false,
  });
  setup();

  const build = await screen.findByRole('button', { name: 'Build' });
  const preview = screen.getByRole('button', { name: 'Preview' });
  expect(build).toHaveClass('primary-button');
  expect(preview).toHaveClass('primary-button');
  const manager = await screen.findByRole('combobox', { name: 'Package manager' });
  expect(manager).toHaveDisplayValue('npm (default)');
  await within(manager).findByRole('option', { name: 'Deno' });
  fireEvent.change(manager, { target: { value: 'deno' } });
  expect(mocks.saveProjectNodePackageManager).toHaveBeenCalledWith(project, 'deno');
  await waitFor(() => expect(manager).toHaveValue('deno'));
  fireEvent.click(build);
  expect(mocks.runStarterNodeAction).toHaveBeenCalledWith(project, 'vitepress', 'build');
  const output = await screen.findByRole('region', { name: t('tasks.runStdout') });
  expect(screen.getByRole('region', { name: 'Run result' })).toContainElement(output);
  expect(output).toHaveAttribute('tabindex', '0');
  expect(output.textContent).toBe(stdout);
  expect(screen.getByText('node --run build', { exact: true })).toBeVisible();

  mocks.runStarterNodeAction.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', truncated: false });
  fireEvent.click(preview);
  expect(mocks.runStarterNodeAction).toHaveBeenLastCalledWith(project, 'vitepress', 'preview');
  const update = screen.getByRole('button', { name: 'Update dependencies' });
  expect(update).toHaveClass('primary-button');
  await waitFor(() => expect(update).toBeEnabled());
  fireEvent.click(update);
  expect(mocks.runStarterNodeAction).toHaveBeenLastCalledWith(project, 'vitepress', null);
  expect(manager).toBeDisabled();
  await waitFor(() => expect(manager).toBeEnabled());
  expect(await screen.findByRole('region', { name: 'Update log' })).toBeVisible();
});

it('controls a running application and updates Composer dependencies without a starter', async () => {
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content,
    files: [],
    hasPackageJson: true,
    hasComposerJson: true,
  });
  mocks.getProjectApplicationStatus.mockResolvedValue({ running: true, failed: false, output: '' });
  mocks.setProjectApplicationRunning.mockResolvedValue({ running: false, failed: false, output: '' });
  let finishUpdate = () => {};
  const update = new Promise<void>((resolve) => {
    finishUpdate = resolve;
  });
  mocks.updateProjectComposerDependencies.mockImplementation(async (_project, output) => {
    output('\u001b[32mUpdating packages\u001b[0m');
    await update;
  });
  setup();

  fireEvent.click(await screen.findByRole('button', { name: 'Stop application' }));
  expect(mocks.setProjectApplicationRunning).toHaveBeenCalledWith(project, false);
  await screen.findByRole('button', { name: 'Start application' });
  const composer = screen.getByRole('region', { name: 'Composer' });
  fireEvent.click(within(composer).getByRole('button', { name: 'Update dependencies' }));
  const log = within(composer).getByText('Update log').closest('details');
  expect(log).toHaveClass('installation-log');
  expect(log).toHaveAttribute('open');
  expect(within(composer).getByText('Updating packages')).toBeVisible();
  finishUpdate();
  await screen.findByText('Dependencies updated.');
  expect(log).not.toHaveAttribute('open');
  expect(mocks.updateProjectComposerDependencies).toHaveBeenCalledWith(project, expect.any(Function));
});

it('does not show startup controls for a Composer-only project', async () => {
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content,
    files: [],
    hasPackageJson: false,
    hasComposerJson: true,
  });
  setup();
  await screen.findByRole('button', { name: 'Update dependencies' });
  expect(screen.queryByRole('button', { name: 'Start application' })).not.toBeInTheDocument();
  expect(mocks.getProjectApplicationStatus).not.toHaveBeenCalled();
});

it('offers build, dependency update and additional declared scripts without a starter', async () => {
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content,
    files: [],
    hasPackageJson: true,
    nodeScripts: ['start', 'build', 'lint', 'test'],
  });
  mocks.runProjectNodeAction.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', truncated: false });
  setup();

  const build = await screen.findByRole('button', { name: 'Build' });
  fireEvent.click(build);
  expect(mocks.runProjectNodeAction).toHaveBeenLastCalledWith(project, 'build');
  const update = screen.getByRole('button', { name: 'Update dependencies' });
  await waitFor(() => expect(update).toBeEnabled());
  mocks.runProjectNodeAction.mockResolvedValueOnce({
    exitCode: 1,
    stdout: 'Updating packages',
    stderr: 'A package could not be resolved',
    truncated: false,
  });
  fireEvent.click(update);
  expect(mocks.runProjectNodeAction).toHaveBeenLastCalledWith(project, null);
  const log = await screen.findByRole('region', { name: 'Update log' });
  expect(await within(log).findByRole('region', { name: t('tasks.runStderr') })).toHaveTextContent(
    'A package could not be resolved',
  );
  expect(within(log).getByRole('region', { name: t('tasks.runStdout') })).toHaveTextContent(
    'Updating packages',
  );
  const scripts = screen.getByRole('combobox', { name: 'Script' });
  await waitFor(() => expect(scripts).toBeEnabled());
  expect(
    within(scripts)
      .getAllByRole('option')
      .map((option) => option.textContent),
  ).toEqual(['lint', 'test']);
  fireEvent.change(scripts, { target: { value: 'test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run script' }));
  expect(mocks.runProjectNodeAction).toHaveBeenLastCalledWith(project, 'test');
  expect(await screen.findByRole('region', { name: 'Run result' })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Update log' })).not.toBeInTheDocument();
});

it('installs a project example and exposes the built application files', async () => {
  const database = { engine: 'PostgreSQL-17', name: 'example_database' };
  const example = {
    title: 'Set up the application',
    button: 'Install the example',
    ready: 'Example installed.',
    installed: false,
  };
  mocks.readProjectWorkspace
    .mockResolvedValueOnce({ baseDir: project.path, content, files: [], database, exampleInstaller: example })
    .mockResolvedValue({
      baseDir: project.path,
      content,
      files: ['application/Cargo.toml'],
      applicationFiles: ['application/Cargo.toml'],
      database,
      exampleInstaller: { ...example, installed: true },
    });
  mocks.getProjectApplicationStatus.mockResolvedValue({ running: true, failed: false, output: '' });
  mocks.getProjectModuleOptions.mockResolvedValue({
    moduleStatuses: { 'PostgreSQL-17': 'stopped' },
    httpEngines: [],
    phpEngines: [],
    nodeEngines: [],
  });
  mocks.installProjectExample.mockImplementation(async (_project, progress) => {
    progress({ phase: 'installing', output: 'Installing the example\n' });
  });
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Start and install' }));
  expect(mocks.installProjectExample).toHaveBeenCalledWith(project, expect.any(Function), ['PostgreSQL-17']);
  expect(await screen.findByText('Example installed.')).toBeInTheDocument();
  const log = screen.getByText('Installation log').closest('details');
  expect(log).toHaveClass('installation-log');
  expect(log).toHaveTextContent('Installing the example');
  expect(await screen.findByRole('button', { name: 'Stop application' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('tab', { name: 'Application files' }));
  expect(await screen.findByRole('button', { name: 'application/Cargo.toml', pressed: true })).toBeVisible();
});

it('offers to install a missing example tool and changes the button to update after installation', async () => {
  const example = {
    title: 'Set up the application',
    button: 'Install the example',
    ready: 'Example installed.',
    installed: false,
    webRoot: '{base_dir}\\application\\public',
  };
  mocks.readProjectWorkspace
    .mockResolvedValueOnce({
      baseDir: project.path,
      content,
      files: [],
      exampleInstaller: { ...example, tool: { installed: false, button: 'Install the CLI' } },
    })
    .mockResolvedValue({
      baseDir: project.path,
      content,
      files: [],
      exampleInstaller: { ...example, tool: { installed: true, button: 'Update the CLI' } },
    });
  mocks.installProjectExampleTool.mockResolvedValue(undefined);
  setup();
  expect(await screen.findByRole('button', { name: 'Install the example' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Install the CLI' }));
  expect(mocks.installProjectExampleTool).toHaveBeenCalledWith(project, expect.any(Function));
  expect(await screen.findByRole('button', { name: 'Update the CLI' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Install the example' })).toBeEnabled();
});

it('repairs the previous example web root without changing another domain', async () => {
  const before =
    '[shop.test]\nweb_root = {base_dir}\\public\n\n[api.shop.test]\nweb_root = {base_dir}\\api\n';
  const after = before.replace('\\public', '\\application\\public');
  const example = {
    title: 'Set up the application',
    button: 'Install the example',
    ready: 'Example installed.',
    installed: true,
    webRoot: '{base_dir}\\application\\public',
    previousWebRoot: '{base_dir}\\public',
  };
  mocks.readProjectWorkspace
    .mockResolvedValueOnce({ baseDir: project.path, content: before, files: [], exampleInstaller: example })
    .mockResolvedValue({ baseDir: project.path, content: after, files: [], exampleInstaller: example });
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Update web directory' }));
  expect(mocks.saveProjectFile).toHaveBeenCalledWith(project, 'project.ini', before, after);
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Update web directory' })).not.toBeInTheDocument(),
  );
  expect(await screen.findByRole('button', { name: 'Start application' })).toBeEnabled();
});

it('edits the VitePress config in Application files', async () => {
  const file = '.vitepress/config.ts';
  const original = "export default { outDir: 'public' };\n";
  const modified = "export default { outDir: 'public', title: 'Example' };\n";
  mocks.readProjectWorkspace.mockResolvedValue({
    baseDir: project.path,
    content,
    files: [file],
    applicationFiles: [file],
    nodeStarterId: 'vitepress',
  });
  mocks.readProjectFile.mockResolvedValue(original);
  setup();
  fireEvent.click(await screen.findByRole('tab', { name: 'Application files' }));
  const editor = await screen.findByRole('textbox', { name: `Contents of ${file}` });
  expect(editor).toHaveValue(original);
  expect(screen.getByRole('button', { name: file, pressed: true })).toBeVisible();
  expect(screen.queryByText('TypeScript')).toBeNull();
  fireEvent.change(editor, { target: { value: modified } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(mocks.saveProjectFile).toHaveBeenCalledWith(project, file, original, modified));
});

describe('project workspace drafts', () => {
  it('opens PHP settings from environment, creates on save and shares drafts across domains', async () => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: ['public/.user.ini', 'public/assets/.user.ini'],
      phpFiles: {
        'shop.test': ['public/.user.ini', 'public/assets/.user.ini'],
        'api.shop.test': ['public/.user.ini', 'public/assets/.user.ini'],
      },
    });
    const { notify } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Environment' }));
    fireEvent.click(screen.getByRole('button', { name: t('workspace.phpSettings') }));
    expect(screen.getByRole('tab', { name: 'Configurations' })).toHaveAttribute('aria-selected', 'true');
    const editor = await screen.findByRole('textbox', { name: 'Contents of public/.user.ini' });
    // The PHP file tab already names the file, so the editor head repeats neither its path nor language.
    expect(screen.getByRole('button', { name: 'public/.user.ini', pressed: true })).toBeVisible();
    expect(screen.queryByRole('button', { name: '.user.ini' })).not.toBeInTheDocument();
    expect(screen.queryByText(`${project.path}\\public\\.user.ini`)).toBeNull();
    expect(screen.queryByText('INI')).toBeNull();
    // Both PHP hints highlight the path while preserving the surrounding sentence.
    const badges = screen.getAllByText('.user.ini', { selector: '.ui-path-badge' });
    expect(badges).toHaveLength(2);
    const hints = badges.map((badge) => badge.closest('p'));
    expect(hints.map((hint) => hint?.textContent)).toEqual([t('workspace.phpScope'), t('workspace.phpHint')]);
    for (const hint of hints) {
      expect(hint).toHaveClass('ui-info-notice');
      expect(hint?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    }
    expect(screen.getByText(t('workspace.createFile'))).toBeInTheDocument();
    expect(screen.getByRole('note')).toHaveTextContent('shop.test, api.shop.test');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(mocks.saveProjectFile).not.toHaveBeenCalled();
    fireEvent.change(editor, { target: { value: 'memory_limit=256M\n' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Domain' }), {
      target: { value: 'api.shop.test' },
    });
    expect(screen.getByRole('textbox', { name: 'Contents of public/.user.ini' })).toHaveValue(
      'memory_limit=256M\n',
    );
    fireEvent.click(screen.getByRole('button', { name: 'public/assets/.user.ini' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Contents of public/assets/.user.ini' }), {
      target: { value: 'memory_limit=128M\n' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'public/.user.ini' }));
    expect(await screen.findByRole('textbox', { name: 'Contents of public/.user.ini' })).toHaveValue(
      'memory_limit=256M\n',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('workspace.savedFiles'), undefined));
    expect(mocks.saveProjectFile).toHaveBeenCalledWith(
      project,
      'public/.user.ini',
      null,
      'memory_limit=256M\n',
    );
    expect(mocks.saveProjectFile).toHaveBeenCalledWith(
      project,
      'public/assets/.user.ini',
      null,
      'memory_limit=128M\n',
    );
    expect(screen.queryByText(t('workspace.createFile'))).not.toBeInTheDocument();
    expect(screen.queryByText(t('workspace.restartNeeded'))).not.toBeInTheDocument();
  });

  it('saves PHP drafts before changing their configured root and refreshes available paths', async () => {
    mocks.readProjectWorkspace
      .mockResolvedValueOnce({
        baseDir: project.path,
        content,
        files: ['public/.user.ini'],
        phpFiles: { 'shop.test': ['public/.user.ini'], 'api.shop.test': ['api/.user.ini'] },
      })
      .mockResolvedValue({
        baseDir: project.path,
        content,
        files: ['public/.user.ini'],
        phpFiles: { 'shop.test': ['public/.user.ini'], 'api.shop.test': ['new-api/.user.ini'] },
      });
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Configurations' }));
    fireEvent.click(screen.getByRole('button', { name: 'PHP' }));
    expect(screen.getByRole('button', { name: 'public/.user.ini', pressed: true })).toBeVisible();
    fireEvent.change(screen.getByRole('combobox', { name: 'Domain' }), {
      target: { value: 'api.shop.test' },
    });
    expect(screen.queryByRole('button', { name: 'public/.user.ini' })).not.toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Contents of api/.user.ini' }), {
      target: { value: 'memory_limit=256M\n' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Web server' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Domain' }), {
      target: { value: 'api.shop.test' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Public directory' }), {
      target: { value: '{base_dir}\\new-api' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.readProjectWorkspace).toHaveBeenCalledTimes(2));
    expect(mocks.saveProjectFile.mock.calls.map((call) => call[1])).toEqual(['api/.user.ini', 'project.ini']);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
    fireEvent.click(screen.getByRole('tab', { name: 'Configurations' }));
    expect(await screen.findByRole('button', { name: 'new-api/.user.ini', pressed: true })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'api/.user.ini' })).not.toBeInTheDocument();
  });

  it('retains a PHP draft after a save conflict and retries with its original revision', async () => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content: '[shop.test]\n',
      files: ['.user.ini'],
      phpFiles: { 'shop.test': ['.user.ini'] },
    });
    mocks.readProjectFile.mockResolvedValue('memory_limit=128M\n');
    mocks.saveProjectFile.mockRejectedValueOnce(new Error('err.projectWorkspaceConflict'));
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Configurations' }));
    fireEvent.click(screen.getByRole('button', { name: 'PHP' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Contents of .user.ini' }), {
      target: { value: 'memory_limit=256M\n' },
    });
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed by another program');
    expect(screen.getByRole('textbox', { name: 'Contents of .user.ini' })).toHaveValue('memory_limit=256M\n');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectFile).toHaveBeenCalledTimes(2));
    expect(mocks.saveProjectFile.mock.calls[1]).toEqual([
      project,
      '.user.ini',
      'memory_limit=128M\n',
      'memory_limit=256M\n',
    ]);
  });

  it.each(['.osp/wordpress-readme.md', '.osp/laravel-readme.md', 'README.md'])(
    'opens %s from the overview in an external editor',
    async (readme) => {
      mocks.readProjectWorkspace.mockResolvedValue({ baseDir: project.path, content, files: [], readme });
      setup();
      const link = await screen.findByRole('button', { name: readme });
      expect(link).toHaveAttribute('title', t('workspace.openReadme'));
      expect(screen.getByText(t('workspace.readme'))).toBeInTheDocument();
      fireEvent.click(link);
      expect(mocks.openFileExternally).toHaveBeenCalledWith(
        `${project.path}\\${readme.replace(/\//g, '\\')}`,
      );
    },
  );

  it('does not show instructions when the project has no description file', async () => {
    setup();
    await screen.findByText('Project directories');
    expect(screen.queryByText(t('workspace.readme'))).not.toBeInTheDocument();
  });

  it.each([
    ['Configurations', 'nginx/shop.test.conf'],
    ['Application files', '.env'],
  ])('does not add footer actions after saving an existing file on %s', async (tab, file) => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: ['.env'],
      applicationFiles: ['.env'],
    });
    mocks.readProjectFile.mockResolvedValue('original content\n');
    mocks.saveProjectFile.mockResolvedValue({
      content: 'updated content\n',
      backupPath: 'C:/OSPanel/backups/project-settings/example/original.bak',
    });
    const { notify } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: tab }));
    const fileLabel = tab === 'Configurations' ? `.osp/${file}` : file;
    expect(screen.getByRole('button', { name: fileLabel, pressed: true })).toBeVisible();
    fireEvent.change(await screen.findByRole('textbox', { name: `Contents of ${file}` }), {
      target: { value: 'updated content\n' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(notify).toHaveBeenCalled());
    expect(mocks.saveProjectFile).toHaveBeenCalledWith(
      project,
      file,
      'original content\n',
      'updated content\n',
    );
    expect(screen.getByText(t('workspace.backupHint'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t('workspace.openBackup') })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: t('projects.restartPanel') })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    if (tab === 'Configurations') {
      expect(screen.getByText(t('workspace.restartNeeded'))).toBeInTheDocument();
      expect(notify).toHaveBeenCalledWith(t('workspace.saved'), {
        label: t('projects.restartPanel'),
        run: expect.any(Function),
      });
    } else {
      expect(notify).toHaveBeenCalledWith(t('workspace.savedFiles'), undefined);
    }
  });

  it('edits existing application configuration and retains drafts across files without a panel restart', async () => {
    const applicationFiles = ['.env', '.env.local', '.env.dev', '.env.dev.local', 'public/wp-config.php'];
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: applicationFiles,
      applicationFiles,
    });
    mocks.readProjectFile.mockImplementation(async (_project, file) => {
      if (file === '.env') return 'APP_ENV=dev\n';
      return file.startsWith('.env.') ? 'APP_DEBUG=0\n' : '<?php\n';
    });
    const { notify } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Application files' }));
    const env = await screen.findByRole('textbox', { name: 'Contents of .env' });
    fireEvent.change(env, { target: { value: 'APP_ENV=testing\n' } });
    expect(
      screen.queryByRole('combobox', { name: 'Application configuration file' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '.env' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '.env.local' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '.env.dev.local' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '.env.dev' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Contents of .env.dev' }), {
      target: { value: 'APP_DEBUG=1\n' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'public/wp-config.php' }));
    expect(screen.getByRole('button', { name: 'public/wp-config.php' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.change(await screen.findByRole('textbox', { name: 'Contents of public/wp-config.php' }), {
      target: { value: '<?php\n// Project configuration\n' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Web server' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Application files' }));
    fireEvent.click(screen.getByRole('button', { name: '.env' }));
    expect(await screen.findByRole('textbox', { name: 'Contents of .env' })).toHaveValue('APP_ENV=testing\n');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectFile).toHaveBeenCalledTimes(3));
    expect(mocks.saveProjectFile).toHaveBeenCalledWith(project, '.env', 'APP_ENV=dev\n', 'APP_ENV=testing\n');
    expect(mocks.saveProjectFile).toHaveBeenCalledWith(project, '.env.dev', 'APP_DEBUG=0\n', 'APP_DEBUG=1\n');
    expect(mocks.saveProjectFile).toHaveBeenCalledWith(
      project,
      'public/wp-config.php',
      '<?php\n',
      '<?php\n// Project configuration\n',
    );
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('workspace.savedFiles'), undefined));
    expect(screen.queryByText(t('workspace.restartNeeded'))).not.toBeInTheDocument();
  });

  it('edits SMF Settings.php as an application configuration file', async () => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: ['public/Settings.php'],
      applicationFiles: ['public/Settings.php'],
    });
    mocks.readProjectFile.mockResolvedValue("<?php\n$db_server = 'localhost';\n");
    mocks.saveProjectFile.mockResolvedValue({ content: '<?php\n', backupPath: null });
    const { notify } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Application files' }));
    const box = await screen.findByRole('textbox', { name: 'Contents of public/Settings.php' });
    expect(box).toHaveValue("<?php\n$db_server = 'localhost';\n");
    fireEvent.change(box, { target: { value: "<?php\n$db_server = '127.0.0.1';\n" } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('workspace.savedFiles'), undefined));
    expect(mocks.saveProjectFile).toHaveBeenCalledWith(
      project,
      'public/Settings.php',
      "<?php\n$db_server = 'localhost';\n",
      "<?php\n$db_server = '127.0.0.1';\n",
    );
  });

  it('shows the example beside an existing .env without offering to replace it', async () => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: ['.env', '.env.example'],
      applicationFiles: ['.env', '.env.example'],
    });
    mocks.readProjectFile.mockImplementation(async (_project, file) =>
      file === '.env' ? 'APP_ENV=local\n' : 'APP_ENV=example\n',
    );
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Application files' }));
    expect(await screen.findByRole('textbox', { name: 'Contents of .env' })).toHaveValue('APP_ENV=local\n');
    fireEvent.click(screen.getByRole('button', { name: '.env.example' }));
    const example = await screen.findByRole('textbox', { name: 'Contents of .env.example' });
    expect(example).toHaveValue('APP_ENV=example\n');
    expect(example).toHaveAttribute('readonly');
    expect(
      screen.queryByRole('button', { name: t('workspace.createEnvFromExample') }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it.each(['APP_ENV=example\n', ''])(
    'creates a sibling .env only on save from example %j',
    async (example) => {
      mocks.readProjectWorkspace.mockResolvedValue({
        baseDir: project.path,
        content,
        files: ['api/.env.example'],
        applicationFiles: ['api/.env.example'],
      });
      mocks.readProjectFile.mockResolvedValue(example);
      const { notify } = setup();
      fireEvent.click(await screen.findByRole('tab', { name: 'Application files' }));
      expect(await screen.findByRole('textbox', { name: 'Contents of api/.env.example' })).toHaveValue(
        example,
      );
      fireEvent.click(screen.getByRole('button', { name: t('workspace.createEnvFromExample') }));
      const draft = screen.getByRole('textbox', { name: 'Contents of api/.env' });
      expect(draft).toHaveValue(example);
      expect(draft).not.toHaveAttribute('readonly');
      expect(mocks.saveProjectFile).not.toHaveBeenCalled();
      const updated = example ? 'APP_ENV=local\n' : '';
      if (example) fireEvent.change(draft, { target: { value: updated } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(notify).toHaveBeenCalledWith(t('workspace.savedFiles'), undefined));
      expect(mocks.saveProjectFile).toHaveBeenCalledExactlyOnceWith(project, 'api/.env', null, updated);
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    },
  );

  it('edits .htaccess in Apache configurations without requesting a panel restart', async () => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: ['public/.htaccess'],
    });
    mocks.readProjectFile.mockImplementation(async (_project, file) =>
      file === 'public/.htaccess' ? 'DirectoryIndex index.html\n' : null,
    );
    const { notify } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Configurations' }));
    expect(screen.queryByRole('tab', { name: 'Application files' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apache' }));
    expect(screen.getByRole('button', { name: '.osp/apache/shop.test.conf' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: 'public/.htaccess' }));
    const editor = await screen.findByRole('textbox', { name: 'Contents of public/.htaccess' });
    expect(editor).toHaveValue('DirectoryIndex index.html\n');
    expect(screen.getByRole('button', { name: 'public/.htaccess', pressed: true })).toBeVisible();
    expect(screen.queryByText(`${project.path}\\public\\.htaccess`)).toBeNull();
    fireEvent.change(editor, { target: { value: 'DirectoryIndex index.php\n' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('workspace.savedFiles'), undefined));
    expect(mocks.saveProjectFile).toHaveBeenCalledExactlyOnceWith(
      project,
      'public/.htaccess',
      'DirectoryIndex index.html\n',
      'DirectoryIndex index.php\n',
    );
    expect(screen.queryByText(t('workspace.restartNeeded'))).not.toBeInTheDocument();
  });

  it('keeps Laravel installation visible, blocks navigation while running and reloads its successful state', async () => {
    mocks.readProjectWorkspace
      .mockResolvedValueOnce({
        baseDir: project.path,
        content,
        files: [],
        installers: { laravel: 'pending' },
      })
      .mockResolvedValue({ baseDir: project.path, content, files: [], installers: { laravel: 'installed' } });
    let finish!: (result: { backupPath: string }) => void;
    mocks.installProjectStarter.mockImplementation((_project, _starterId, progress) => {
      progress({ phase: 'installing', output: 'Installing dependencies\n' });
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const { onClose, notify } = setup();
    const install = await screen.findByRole('button', { name: 'Install Laravel' });
    await waitFor(() => expect(install).toBeEnabled());
    const kit = screen.getByRole('combobox', { name: 'Laravel starter kit' });
    expect(kit).toHaveValue('');
    expect(within(kit).getByRole('option', { name: 'No starter kit' })).toBeInTheDocument();
    fireEvent.change(kit, { target: { value: 'laravel/react-starter-kit' } });
    fireEvent.click(install);
    expect(mocks.installProjectStarter).toHaveBeenCalledWith(
      project,
      'laravel',
      expect.any(Function),
      [],
      undefined,
      'laravel/react-starter-kit',
    );
    expect(await screen.findByText('Installing Laravel with Composer…')).toHaveAttribute('role', 'status');
    expect(screen.getByText('Installing dependencies')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Tasks' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    expect(onClose).not.toHaveBeenCalled();
    finish({ backupPath: 'C:/OSPanel/backups/starters/laravel-site.test' });
    const done = 'Laravel installed in the project root. Open the project site.';
    await screen.findByText(done);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Install Laravel' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('tab', { name: 'Tasks' })).toBeEnabled();
    expect(mocks.readProjectWorkspace).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(done, { label: 'Open', run: expect.any(Function) }),
    );
    expect(screen.queryByText(t('workspace.restartNeeded'))).not.toBeInTheDocument();
    notify.mock.calls[0][1].run();
    expect(mocks.openInBrowser).toHaveBeenCalledWith('https://shop.test');
  });

  it('allows diagnostics even when project settings cannot be loaded', async () => {
    mocks.readProjectWorkspace.mockRejectedValue(new Error('err.projectWorkspaceInvalid'));
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: t('workspace.tab.diagnostics') }));
    fireEvent.click(await screen.findByRole('button', { name: t('diag.run') }));
    expect(await screen.findByText(t('diag.config.invalid'))).toBeInTheDocument();
    expect(mocks.diagnoseProject).toHaveBeenCalledWith(project, 'shop.test');
    expect(mocks.saveProjectFile).not.toHaveBeenCalled();
  });

  it('marks diagnostics stale after saving settings but not after reading another tab', async () => {
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: t('workspace.tab.diagnostics') }));
    fireEvent.click(await screen.findByRole('button', { name: t('diag.run') }));
    await screen.findByText(t('diag.config.invalid'));
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }));
    await screen.findByRole('button', { name: 'Add task' });
    fireEvent.click(screen.getByRole('tab', { name: t('workspace.tab.diagnostics') }));
    expect(screen.queryByText(t('diag.stale'))).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Web server' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Public directory' }), {
      target: { value: '{base_dir}\\new-public' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'All projects' })).toBeEnabled());
    fireEvent.click(screen.getByRole('tab', { name: t('workspace.tab.diagnostics') }));
    expect(await screen.findByText(t('diag.stale'))).toBeInTheDocument();
  });

  it('edits tasks visually, keeps incomplete drafts across tabs and domains and saves only tasks.ini', async () => {
    const original =
      '; Automation\r\n[shop.test]\r\nBuild = */5 * * * * * 0 echo {host}\r\n\r\n[api.shop.test]\r\nCheck = 0 9 * * 1-5 0 * echo api\r\n';
    mocks.readProjectFile.mockResolvedValue(original);
    const { onClose } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Tasks' }));
    const name = await screen.findByRole('textbox', { name: 'Name' });
    expect(name).toHaveValue('Build');
    fireEvent.change(name, { target: { value: 'Compile assets' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Minute' }), { target: { value: '' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }));
    expect(await screen.findByRole('textbox', { name: 'Minute' })).toHaveValue('');
    fireEvent.change(screen.getByRole('combobox', { name: 'Domain' }), {
      target: { value: 'api.shop.test' },
    });
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Check');
    fireEvent.change(screen.getByRole('combobox', { name: 'Domain' }), {
      target: { value: 'shop.test' },
    });
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Compile assets');
    expect(screen.getByRole('textbox', { name: 'Minute' })).toHaveValue('');
    fireEvent.change(screen.getByRole('combobox', { name: 'Schedule' }), {
      target: { value: 'daily' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Task enabled' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Execution limit' }), {
      target: { value: 'limited' },
    });
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Number of launches' }), {
      target: { value: '3' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Command' }), {
      target: { value: 'cmd.exe /c "osp project {host} & pnpm build"' },
    });
    expect(screen.queryByRole('textbox', { name: 'Contents of tasks.ini' })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() =>
      expect(mocks.saveProjectFile).toHaveBeenCalledWith(
        project,
        'tasks.ini',
        original,
        '; Automation\r\n[shop.test]\r\nCompile assets = 0 0 * * * 3 1 cmd.exe /c "osp project {host} & pnpm build"\r\n\r\n[api.shop.test]\r\nCheck = 0 9 * * 1-5 0 * echo api\r\n',
      ),
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'All projects' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.askConfirm).not.toHaveBeenCalled();
    expect(mocks.saveProjectFile).toHaveBeenCalledTimes(1);
  });

  it('creates, duplicates and deletes tasks, blocks invalid schedules and retains drafts after conflicts', async () => {
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Tasks' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add task' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Run job' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Command' }), {
      target: { value: 'echo {host} & echo x=y' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Weekday' }), {
      target: { value: '0' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t('tasks.fixErrors'));
    expect(screen.getByRole('tab', { name: 'Tasks' })).toHaveAttribute('aria-selected', 'true');
    expect(mocks.saveProjectFile).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Weekday' }), {
      target: { value: '7' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate task' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Run job (copy)');
    expect(screen.getByRole('checkbox', { name: 'Task enabled' })).not.toBeChecked();
    mocks.askConfirm.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Delete task' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Run job'));
    mocks.saveProjectFile.mockRejectedValueOnce(new Error('err.projectWorkspaceConflict'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed by another program');
    expect(screen.getByRole('textbox', { name: 'Command' })).toHaveValue('echo {host} & echo x=y');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectFile).toHaveBeenCalledTimes(2));
    expect(mocks.saveProjectFile.mock.calls[1]).toEqual([
      project,
      'tasks.ini',
      null,
      '[shop.test]\nRun job = * * * * 7 * 0 echo {host} & echo x=y\n',
    ]);
  });

  it('runs edited and new task commands without saving or validating the schedule', async () => {
    mocks.readProjectFile.mockResolvedValue('[api.shop.test]\nBuild = * * * * * 1 0 echo api\n');
    mocks.runProjectTask.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', truncated: false });
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Tasks' }));
    await screen.findByRole('button', { name: 'Add task' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Domain' }), {
      target: { value: 'api.shop.test' },
    });
    expect(screen.getByRole('checkbox', { name: 'Task enabled' })).not.toBeChecked();
    const runNow = screen.getByRole('button', { name: 'Run now' });
    expect(runNow.nextElementSibling).toBe(screen.getByRole('button', { name: 'Duplicate task' }));
    const minute = screen.getByRole('textbox', { name: 'Minute' });
    fireEvent.change(minute, { target: { value: '' } });
    const command = screen.getByRole('textbox', { name: 'Command' });
    fireEvent.change(command, { target: { value: 'echo edited' } });
    fireEvent.click(runNow);
    expect(mocks.runProjectTask).toHaveBeenCalledWith(project, 'api.shop.test', 'echo edited');
    expect(await screen.findByText(t('tasks.runSuccess', { code: 0 }))).toBeInTheDocument();
    expect(screen.getByText(t('tasks.runEmpty'))).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Add task' }));
    expect(command).toHaveValue('');
    expect(runNow).toBeDisabled();
    fireEvent.change(command, { target: { value: 'echo first\necho second' } });
    expect(runNow).toBeDisabled();
    fireEvent.change(command, { target: { value: 'cmd.exe /c "echo {host} & echo x=y"' } });
    fireEvent.click(runNow);
    expect(mocks.runProjectTask).toHaveBeenLastCalledWith(
      project,
      'api.shop.test',
      'cmd.exe /c "echo {host} & echo x=y"',
    );
    expect(mocks.saveProjectFile).not.toHaveBeenCalled();
    await waitFor(() => expect(runNow).toBeEnabled());
  });

  it('shows a running task, both output streams and its exit code after changing tabs', async () => {
    mocks.readProjectFile.mockResolvedValue('[shop.test]\nCheck = * * * * * 1 0 echo sample\n');
    let finish!: (result: ProjectTaskResult) => void;
    mocks.runProjectTask.mockReturnValueOnce(
      new Promise<ProjectTaskResult>((resolve) => {
        finish = resolve;
      }),
    );
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Tasks' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Run now' }));
    expect(screen.getByText(t('tasks.runRunning'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run now' })).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
    finish({
      exitCode: 7,
      stdout: '\u001b[32m<sample output>\u001b[0m\n',
      stderr: 'Sample error\n',
      truncated: true,
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Tasks' }));
    const result = await screen.findByRole('region', { name: t('tasks.runResult') });
    const taskList = screen.getByRole('region', { name: t('tasks.list') });
    expect(taskList.nextElementSibling).toBe(result);
    const output = within(result);
    expect(await output.findByRole('status')).toHaveTextContent(t('tasks.runNonzero', { code: 7 }));
    expect(output.getByText('<sample output>').textContent).toBe('<sample output>\n');
    expect(output.getByRole('region', { name: t('tasks.runStdout') })).toHaveTextContent('<sample output>');
    expect(output.getByLabelText(t('tasks.runStderr'))).toHaveTextContent('Sample error');
    expect(output.getByText(t('tasks.runTruncated'))).toBeInTheDocument();

    mocks.runProjectTask.mockRejectedValueOnce(new Error('err.desktopOnly'));
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(await output.findByRole('alert')).toHaveTextContent(t('err.desktopOnly'));
    expect(output.queryByLabelText(t('tasks.runStdout'))).not.toBeInTheDocument();
  });

  it('keeps the selected new task open after saving the file', async () => {
    mocks.readProjectFile.mockResolvedValue('[shop.test]\nFirst = * * * * * * 0 echo first\n');
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Tasks' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add task' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Second action' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Command' }), {
      target: { value: 'echo second' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'All projects' })).toBeEnabled());
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Second action');
    expect(screen.getByRole('textbox', { name: 'Command' })).toHaveValue('echo second');
  });

  it('creates a project-scoped visual menu item and retains it across tabs before the shared save', async () => {
    const { onClose } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Menu' }));
    fireEvent.click(await screen.findByRole('button', { name: t('menu.addItem') }));
    fireEvent.change(screen.getByRole('textbox', { name: t('common.name') }), {
      target: { value: 'Project tools' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: t('tasks.command') }), {
      target: { value: 'echo {project_root}' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Web server' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Domain' }), {
      target: { value: 'api.shop.test' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Public directory' }), {
      target: { value: '{base_dir}\\api\\public' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Menu' }));
    expect(await screen.findByRole('textbox', { name: t('common.name') })).toHaveValue('Project tools');
    expect(screen.getByRole('combobox', { name: t('menu.category') })).toHaveValue('projects\\shop.test');
    expect(screen.getByRole('combobox', { name: t('menu.category') })).toHaveTextContent('api.shop.test');
    expect(screen.queryByRole('textbox', { name: 'Contents of menu.ini' })).not.toBeInTheDocument();
    expect(localStorage.getItem('ospanel.menuTree')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(mocks.writeProjectMenu).toHaveBeenCalledWith(
        project,
        expect.arrayContaining([
          expect.objectContaining({
            id: expect.stringMatching(/^project_shop\.test_/),
            fields: expect.objectContaining({
              caption: 'Project tools',
              category: 'projects\\shop.test',
              command: 'echo {project_root}',
            }),
          }),
        ]),
        'project-initial',
      ),
    );
    await waitFor(() =>
      expect(mocks.saveProjectFile).toHaveBeenCalledWith(
        project,
        'project.ini',
        content,
        expect.stringContaining('{base_dir}\\api\\public'),
      ),
    );
    expect(mocks.readMenu).not.toHaveBeenCalled();
    expect(mocks.writeMenu).not.toHaveBeenCalled();
    expect(mocks.readProjectFile).not.toHaveBeenCalledWith(project, 'menu.ini');
    await waitFor(() => expect(screen.getByRole('button', { name: 'All projects' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mocks.askConfirm).not.toHaveBeenCalled();
  });

  it('retains a menu draft and other settings if the menu was changed by an external editor', async () => {
    const { onClose } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Domains' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Domain aliases' }), {
      target: { value: 'www.shop.test' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Menu' }));
    fireEvent.click(await screen.findByRole('button', { name: t('menu.addItem') }));
    fireEvent.change(screen.getByRole('textbox', { name: t('common.name') }), {
      target: { value: 'Local action' },
    });
    mocks.writeProjectMenu.mockRejectedValueOnce(new Error('err.projectWorkspaceConflict'));
    fireEvent.click(screen.getByRole('tab', { name: 'Web server' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed by another program');
    expect(screen.getByRole('tab', { name: 'Menu' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('textbox', { name: t('common.name') })).toHaveValue('Local action');
    expect(mocks.saveProjectFile).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    await waitFor(() => expect(mocks.askConfirm).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveProjectFile).toHaveBeenCalled());
  });

  it('keeps file drafts across web-server tabs and preserves them after an external conflict', async () => {
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Configurations' }));
    const code = await screen.findByRole('textbox', { name: 'Contents of nginx/shop.test.conf' });
    expect(code).toHaveAttribute('wrap', 'off');
    fireEvent.scroll(code, { target: { scrollLeft: 64, scrollTop: 120 } });
    expect(code.parentElement?.querySelector('pre code')).toHaveStyle({ translate: '-64px -120px' });
    fireEvent.change(code, { target: { value: 'location / { try_files $uri /index.php; }' } });
    fireEvent.click(screen.getByRole('button', { name: 'Caddy' }));
    await screen.findByRole('textbox', { name: 'Contents of caddy/shop.test.conf' });
    fireEvent.click(screen.getByRole('button', { name: 'Nginx' }));
    expect(await screen.findByRole('textbox', { name: 'Contents of nginx/shop.test.conf' })).toHaveValue(
      'location / { try_files $uri /index.php; }',
    );
    mocks.saveProjectFile.mockRejectedValue(new Error('err.projectWorkspaceConflict'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed by another program');
    expect(screen.getByRole('textbox', { name: 'Contents of nginx/shop.test.conf' })).toHaveValue(
      'location / { try_files $uri /index.php; }',
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('prefetches the configuration tabs so the first switch has no loading state', async () => {
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: ['public/.user.ini', 'public/assets/.user.ini', 'public/.htaccess'],
      phpFiles: { 'shop.test': ['public/.user.ini', 'public/assets/.user.ini'] },
    });
    mocks.readProjectFile.mockImplementation(async (_project, file) => `# ${file}\n`);
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Configurations' }));
    await screen.findByRole('textbox', { name: 'Contents of nginx/shop.test.conf' });
    await waitFor(() =>
      expect(mocks.readProjectFile.mock.calls.map((call) => call[1]).sort()).toEqual([
        'apache/shop.test.conf',
        'caddy/shop.test.conf',
        'nginx/shop.test.conf',
        'public/.htaccess',
        'public/.user.ini',
        'public/assets/.user.ini',
      ]),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Caddy' }));
    expect(screen.queryByText(t('common.loading'))).not.toBeInTheDocument();
    expect(await screen.findByRole('textbox', { name: 'Contents of caddy/shop.test.conf' })).toHaveValue(
      '# caddy/shop.test.conf\n',
    );
    fireEvent.click(screen.getByRole('button', { name: 'PHP' }));
    expect(screen.getByRole('textbox', { name: 'Contents of public/.user.ini' })).toHaveValue(
      '# public/.user.ini\n',
    );
    fireEvent.click(screen.getByRole('button', { name: 'public/assets/.user.ini' }));
    expect(screen.getByRole('textbox', { name: 'Contents of public/assets/.user.ini' })).toHaveValue(
      '# public/assets/.user.ini\n',
    );
  });

  it('keeps the editor footprint while an application file loads and offers retry after a read failure', async () => {
    const file = 'config/example.json';
    mocks.readProjectWorkspace.mockResolvedValue({
      baseDir: project.path,
      content,
      files: [],
      applicationFiles: ['.env', file],
    });
    let fail!: (error: Error) => void;
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Application files' }));
    await screen.findByRole('textbox', { name: 'Contents of .env' });
    mocks.readProjectFile.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          fail = reject;
        }),
    );
    fireEvent.click(screen.getByRole('button', { name: file }));
    const panel = within(screen.getByRole('tabpanel', { name: 'Application files' }));
    const placeholder = panel.getByRole('status');
    expect(placeholder).toHaveClass('config-editor');
    expect(placeholder).toHaveAttribute('aria-busy', 'true');
    expect(within(placeholder).queryByRole('button', { name: t('workspace.reload') })).toBeNull();
    fail(new Error('err.projectWorkspaceConflict'));
    expect(await screen.findByRole('alert')).toHaveTextContent(t('err.projectWorkspaceConflict'));
    const retry = within(placeholder).getByRole('button', { name: t('workspace.reload') });
    mocks.readProjectFile.mockResolvedValueOnce('{}\n');
    fireEvent.click(retry);
    expect(await screen.findByRole('textbox', { name: `Contents of ${file}` })).toHaveValue('{}\n');
  });

  it('edits the selected domain in a shared folder and retains other sections', async () => {
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Web server' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Domain' }), {
      target: { value: 'api.shop.test' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Public directory' }), {
      target: { value: '{base_dir}\\api\\public' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(mocks.saveProjectFile).toHaveBeenCalledWith(
        project,
        'project.ini',
        content,
        expect.stringContaining('web_root = {base_dir}\\api\\public'),
      ),
    );
    expect(mocks.saveProjectFile.mock.calls[0][3]).toContain('php_engine = PHP-8.3');
  });

  it('asks before discarding changes and leaves the editor open when declined', async () => {
    const { onClose } = setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Domains' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Domain aliases' }), {
      target: { value: 'www.shop.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'All projects' }));
    await waitFor(() => expect(mocks.askConfirm).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Domain aliases' })).toHaveValue('www.shop.test');
  });

  it('retains remaining drafts when a later file fails and retries only unsaved files', async () => {
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Environment' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'PHP version' }), {
      target: { value: 'PHP-8.4' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Configurations' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Contents of nginx/shop.test.conf' }), {
      target: { value: 'location / {}' },
    });
    mocks.saveProjectFile
      .mockResolvedValueOnce({ content: content.replace('PHP-8.3', 'PHP-8.4'), backupPath: null })
      .mockRejectedValueOnce(new Error('err.projectWorkspaceConflict'));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(mocks.saveProjectFile.mock.calls.map((call) => call[1])).toEqual([
        'project.ini',
        'nginx/shop.test.conf',
        'nginx/shop.test.conf',
      ]),
    );
  });
});
