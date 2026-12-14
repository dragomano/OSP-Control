import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Layers } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from '../src/components/dialogs/ConfirmDialog';
import { ModuleProfilesDialog } from '../src/components/dialogs/ModuleProfilesDialog';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import { profileNameExists, validProfileName } from '../src/moduleProfiles';
import * as panel from '../src/ospanel';

vi.mock('../src/ospanel', async (importOriginal) => ({
  ...(await importOriginal<typeof panel>()),
  listModuleProfiles: vi.fn(),
  readModuleProfile: vi.fn(),
  readProfileFile: vi.fn(),
  saveProfileFile: vi.fn(),
  createModuleProfile: vi.fn(),
  renameModuleProfile: vi.fn(),
  deleteModuleProfile: vi.fn(),
  isDesktopApp: vi.fn(),
  openFileExternally: vi.fn(),
  openProjectFolder: vi.fn(),
  askConfirm: vi.fn(),
}));
const dict = embeddedDict('en');
const t = makeTranslator(dict, dict);
const source = '[main]\n; Preserve this comment\ncustom_option = yes\n';
const moduleName = 'Example';
const setup = (name = moduleName) => {
  const notify = vi.fn(),
    onClose = vi.fn(),
    onActivate = vi.fn().mockResolvedValue(undefined),
    onBusyChange = vi.fn();
  render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: makePlural(t, 'en', dict) }}>
      <ConfirmDialog />
      <ModuleProfilesDialog
        service={{
          name,
          version: '1.0',
          port: ':80',
          status: 'running',
          detail: 'svc.detail.web',
          kind: 'web',
          icon: Layers,
        }}
        blocked={false}
        notify={notify}
        onClose={onClose}
        onActivate={onActivate}
        onBusyChange={onBusyChange}
      />
    </I18nContext.Provider>,
  );
  return { notify, onClose, onActivate, onBusyChange };
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(panel.listModuleProfiles).mockResolvedValue({
    active: 'default',
    online: true,
    factoryAvailable: true,
    factoryData: false,
    profiles: [
      { name: 'default', builtin: true, hasData: false },
      { name: 'testing', builtin: false, hasData: false },
    ],
  });
  vi.mocked(panel.readModuleProfile).mockResolvedValue({
    path: 'C:/OSPanel/config/Example/default',
    files: [
      { name: 'settings.ini', sizeBytes: 64 },
      { name: 'templates/nested/example.conf', sizeBytes: 30 },
    ],
  });
  vi.mocked(panel.readProfileFile).mockResolvedValue(source);
  vi.mocked(panel.askConfirm).mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('profile identity', () => {
  it('accepts OSPanel names and rejects paths, shell input and Windows devices', () => {
    for (const name of ['default', 'dev+debug', 'local_2.0']) expect(validProfileName(name)).toBe(true);
    for (const name of [
      '',
      '..',
      '../default',
      'a\\b',
      'a&echo',
      'name.',
      '.hidden',
      'NUL',
      'CON.ini',
      'COM1',
      'a b',
    ])
      expect(validProfileName(name)).toBe(false);
    expect(profileNameExists([{ name: 'Testing', builtin: false, hasData: false }], 'testing')).toBe(true);
  });
});
describe('module profiles window', () => {
  it('keeps long PHP lines and the highlighted text aligned on both scroll axes', async () => {
    const observe = vi.fn();
    const disconnect = vi.fn();
    const resize = vi.fn<() => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize.mockImplementation(callback);
        }
        observe = observe;
        disconnect = disconnect;
      },
    );
    const file = 'templates/php.ini';
    const comment = `; ${'x'.repeat(250)}\n`;
    const text = `[PHP]\n${comment.repeat(100)}memory_limit = 256M`;
    vi.mocked(panel.readModuleProfile).mockResolvedValue({
      path: 'C:/OSPanel/config/PHP-8.4/default',
      files: [{ name: file, sizeBytes: text.length }],
    });
    vi.mocked(panel.readProfileFile).mockResolvedValue(text);
    setup('PHP-8.4');
    fireEvent.click(await screen.findByRole('button', { name: t('phpIni.code') }));
    const editor = screen.getByRole('textbox', { name: t('workspace.fileContent', { file }) });
    const preview = editor.parentElement?.querySelector('pre code') as HTMLElement;
    expect(editor).toHaveAttribute('wrap', 'off');
    expect(editor).toHaveValue(text);
    expect(preview.textContent).toBe(`${text}\n`);
    expect(observe).toHaveBeenCalledWith(editor);
    for (const [width, height] of [
      [670, 420],
      [685, 435],
    ]) {
      Object.defineProperties(editor, {
        clientWidth: { configurable: true, value: width },
        clientHeight: { configurable: true, value: height },
      });
      resize();
      expect(preview.parentElement).toHaveStyle({ width: `${width}px`, height: `${height}px` });
    }
    fireEvent.scroll(editor, { target: { scrollLeft: 576, scrollTop: 1860 } });
    expect(preview.style.translate).toBe('-576px -1860px');
    fireEvent.scroll(editor, { target: { scrollLeft: 0, scrollTop: 0 } });
    expect(preview.style.translate).toBe('0px');
    expect(screen.getByRole('button', { name: t('profiles.openExternal', { file }) })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^Extensions/ }));
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it('opens the selected PHP template on disk without writing the draft and reports launch failures', async () => {
    const file = 'templates/php.ini';
    vi.mocked(panel.isDesktopApp).mockReturnValue(true);
    vi.mocked(panel.readModuleProfile).mockImplementation(async (name, profile) => ({
      path: `C:\\Example Panel\\config\\${name}\\${profile}`,
      files: [{ name: file, sizeBytes: 32 }],
    }));
    vi.mocked(panel.readProfileFile).mockResolvedValue('[PHP]\nmemory_limit = 128M\n');
    vi.mocked(panel.openFileExternally).mockResolvedValue(undefined);
    const { notify } = setup('PHP-8.4');
    await screen.findByLabelText(t('phpIni.memoryLimit'));
    fireEvent.click(screen.getByRole('button', { name: /^testing/ }));
    await screen.findByRole('heading', { name: 'testing' });
    fireEvent.click(await screen.findByRole('button', { name: t('phpIni.code') }));
    const editor = screen.getByRole('textbox', { name: t('workspace.fileContent', { file }) });
    fireEvent.change(editor, { target: { value: 'memory_limit = 1G' } });
    const open = screen.getByRole('button', { name: t('profiles.openExternal', { file }) });
    fireEvent.click(open);
    expect(panel.openFileExternally).toHaveBeenCalledExactlyOnceWith(
      'C:\\Example Panel\\config\\PHP-8.4\\testing\\templates\\php.ini',
    );
    vi.mocked(panel.openFileExternally).mockRejectedValueOnce(new Error('err.fileOutsideRoot'));
    fireEvent.click(open);
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('err.fileOutsideRoot')));
    expect(editor).toHaveValue('memory_limit = 1G');
    expect(panel.saveProfileFile).not.toHaveBeenCalled();
    expect(panel.askConfirm).not.toHaveBeenCalled();
  });

  it('always offers all size presets for populated limits and keeps manual input editable', async () => {
    const file = 'templates/php.ini';
    const initial =
      '[PHP]\nmemory_limit = 256M\nupload_max_filesize = 64M\npost_max_size = 80M\ndate.timezone = "{time_zone}"\n';
    vi.mocked(panel.readModuleProfile).mockResolvedValue({
      path: 'C:/OSPanel/config/PHP-8.4/default',
      files: [{ name: file, sizeBytes: initial.length }],
    });
    vi.mocked(panel.readProfileFile).mockResolvedValue(initial);
    setup('PHP-8.4');
    const upload = await screen.findByLabelText(t('phpIni.uploadMaxFilesize'));
    const presets = ['8M', '16M', '32M', '64M', '128M', '256M', '512M', '1G', '2G'];
    for (const [key, size] of [
      ['phpIni.memoryLimit', '512M'],
      ['phpIni.uploadMaxFilesize', '32M'],
      ['phpIni.postMaxSize', '128M'],
    ]) {
      const field = t(key);
      const input = screen.getByRole('textbox', { name: field });
      const picker = screen.getByRole('combobox', { name: t('phpIni.sizePresets', { field }) });
      expect(
        within(picker)
          .getAllByRole('option')
          .map((option) => option.textContent),
      ).toEqual(presets);
      fireEvent.change(picker, { target: { value: size } });
      expect(input).toHaveValue(size);
    }
    const zone = screen.getByRole('textbox', { name: t('phpIni.dateTimezone') });
    expect(zone).toHaveValue('{time_zone}');
    expect(zone).not.toHaveAttribute('list');
    fireEvent.change(zone, { target: { value: 'Europe/Paris' } });
    fireEvent.change(upload, { target: { value: '48M' } });
    expect(upload).toHaveAttribute('aria-invalid', 'false');
    fireEvent.click(screen.getByRole('button', { name: t('phpIni.code') }));
    expect(screen.getByRole('textbox', { name: t('workspace.fileContent', { file }) })).toHaveValue(
      '[PHP]\nmemory_limit = 512M\nupload_max_filesize = 48M\npost_max_size = 128M\ndate.timezone = "Europe/Paris"\n',
    );
  });

  it('reuses the PHP backup hint row for the save confirmation and backup link', async () => {
    const file = 'templates/php.ini';
    const source = '[PHP]\nmemory_limit = 256M\n';
    const backupPath = 'C:/OSPanel/backups/example';
    vi.mocked(panel.readModuleProfile).mockResolvedValue({
      path: 'C:/OSPanel/config/PHP-8.4/default',
      files: [{ name: file, sizeBytes: source.length }],
    });
    vi.mocked(panel.readProfileFile).mockResolvedValue(source);
    vi.mocked(panel.saveProfileFile).mockResolvedValue({
      content: source.replace('256M', '512M'),
      backupPath,
    });
    vi.mocked(panel.openProjectFolder).mockResolvedValue(undefined);
    setup('PHP-8.4');
    const memory = await screen.findByLabelText(t('phpIni.memoryLimit'));
    const row = screen.getByText(t('profiles.backupHint')).closest('.profiles-feedback');
    fireEvent.change(memory, { target: { value: '512M' } });
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }));
    const status = await screen.findByRole('status');
    const backup = screen.getByRole('button', { name: t('profiles.openBackup') });
    expect(status.parentElement).toBe(row);
    expect(backup.parentElement).toBe(row);
    expect(row?.childElementCount).toBe(2);
    fireEvent.click(backup);
    expect(panel.openProjectFolder).toHaveBeenCalledExactlyOnceWith(backupPath);
    fireEvent.change(memory, { target: { value: '1G' } });
    expect(screen.getByText(t('profiles.backupHint')).closest('.profiles-feedback')).toBe(row);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('edits PHP settings and extensions in the same draft, including search, undo, and source edits', async () => {
    const file = 'templates/php.ini';
    const initial =
      '[PHP]\nmemory_limit = 256M\n; display_errors = Off\n; zend_extension = xdebug ; Debugger\nextension = curl\n; extension = missing\n';
    vi.mocked(panel.readModuleProfile).mockResolvedValue({
      path: 'C:/OSPanel/config/PHP-8.4/default',
      files: [
        { name: 'settings.ini', sizeBytes: 64 },
        { name: file, sizeBytes: initial.length },
      ],
      phpExtensions: ['curl', 'xdebug', 'redis'],
    });
    vi.mocked(panel.readProfileFile).mockResolvedValue(initial);
    vi.mocked(panel.saveProfileFile).mockImplementation(
      async (_name, _profile, _file, _original, content) => ({
        content,
        backupPath: 'C:/OSPanel/backups/example',
      }),
    );
    const { onActivate } = setup('PHP-8.4');
    const memory = await screen.findByLabelText(t('phpIni.memoryLimit'));
    const button = (name: string | RegExp) => screen.getByRole('button', { name });
    const toggle = (name: string) => screen.getByRole('switch', { name });
    expect(panel.readProfileFile).toHaveBeenCalledWith('PHP-8.4', 'default', file);
    expect(memory).toHaveValue('256M');
    fireEvent.change(memory, { target: { value: 'bad' } });
    expect(screen.getByRole('alert')).toHaveTextContent(t('phpIni.invalidSize'));
    expect(button(t('common.save'))).toBeDisabled();
    expect(button(t('phpIni.code'))).toBeDisabled();
    fireEvent.change(memory, { target: { value: '512M' } });
    fireEvent.click(toggle(t('phpIni.displayErrors')));
    fireEvent.click(button(/^Extensions/));
    expect(button('All 4')).toHaveAttribute('aria-pressed', 'true');
    expect(button('Changed 0')).toHaveAttribute('aria-pressed', 'false');
    expect(toggle('missing')).toBeDisabled();
    expect(toggle('redis')).not.toBeChecked();
    expect(toggle('curl')).toBeChecked();
    const search = screen.getByRole('textbox', { name: t('phpIni.search') });
    fireEvent.change(search, { target: { value: 'DEBUGGER' } });
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    fireEvent.click(toggle('xdebug'));
    fireEvent.click(button(t('common.clearSearch')));
    expect(search).toHaveValue('');
    expect(search).toHaveFocus();
    expect(screen.queryByRole('button', { name: t('common.clearSearch') })).not.toBeInTheDocument();
    fireEvent.click(button('Changed 1'));
    expect(button('Changed 1')).toHaveAttribute('aria-pressed', 'true');
    expect(button('All 4')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(toggle('xdebug')).toBeChecked();
    fireEvent.click(button(t('phpIni.undo', { name: 'xdebug' })));
    expect(button('Changed 0')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
    fireEvent.click(button(/^All/));
    fireEvent.click(toggle('xdebug'));
    fireEvent.click(button(t('phpIni.code')));
    const generated = initial
      .replace('256M', '512M')
      .replace('; display_errors', 'display_errors')
      .replace('; zend_extension', 'zend_extension');
    const editor = screen.getByRole('textbox', { name: t('workspace.fileContent', { file }) });
    expect(editor).toHaveValue(generated);
    const manual = generated.replace('512M', '1G');
    fireEvent.change(editor, { target: { value: manual } });
    fireEvent.click(button(/^Extensions/));
    fireEvent.click(button(/^Changed/));
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    expect(toggle('xdebug')).toBeChecked();
    fireEvent.click(button(t('nav.settings')));
    expect(screen.getByLabelText(t('phpIni.memoryLimit'))).toHaveValue('1G');
    expect(button(t('profiles.apply'))).toBeDisabled();
    vi.mocked(panel.askConfirm).mockResolvedValue(false);
    fireEvent.change(screen.getByRole('combobox', { name: t('profiles.files') }), {
      target: { value: 'settings.ini' },
    });
    await waitFor(() => expect(panel.askConfirm).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('combobox', { name: t('profiles.files') })).toHaveValue(file);
    expect(panel.readProfileFile).toHaveBeenCalledTimes(1);
    vi.mocked(panel.saveProfileFile).mockRejectedValueOnce(new Error('err.profileConflict'));
    fireEvent.click(button(t('common.save')));
    expect(await screen.findByRole('alert')).toHaveTextContent(t('err.profileConflict'));
    expect(screen.getByLabelText(t('phpIni.memoryLimit'))).toHaveValue('1G');
    fireEvent.click(button(t('common.save')));
    expect(await screen.findByRole('status')).toHaveTextContent(t('profiles.saved'));
    expect(panel.saveProfileFile).toHaveBeenLastCalledWith('PHP-8.4', 'default', file, initial, manual);
    expect(button(t('common.save'))).toBeDisabled();
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('opens settings.ini from the active profile after switching away from the PHP template', async () => {
    const file = 'settings.ini';
    const template = 'templates/php.ini';
    vi.mocked(panel.isDesktopApp).mockReturnValue(true);
    vi.mocked(panel.openFileExternally).mockResolvedValue(undefined);
    vi.mocked(panel.readModuleProfile).mockResolvedValue({
      path: 'C:/OSPanel/config/PHP-8.4/default',
      files: [
        { name: file, sizeBytes: 64 },
        { name: template, sizeBytes: 32 },
      ],
    });
    setup('PHP-8.4');
    const picker = await screen.findByRole('combobox', { name: t('profiles.files') });
    expect(picker).toHaveValue(template);
    fireEvent.change(picker, { target: { value: file } });
    const editor = await screen.findByRole('textbox', { name: t('workspace.fileContent', { file }) });
    fireEvent.change(editor, { target: { value: 'log_level = debug' } });
    fireEvent.click(screen.getByRole('button', { name: t('profiles.openExternal', { file }) }));
    expect(panel.openFileExternally).toHaveBeenCalledExactlyOnceWith(
      'C:\\OSPanel\\config\\PHP-8.4\\default\\settings.ini',
    );
    expect(editor).toHaveValue('log_level = debug');
    expect(panel.saveProfileFile).not.toHaveBeenCalled();
  });

  it('keeps the normal profile editor when a PHP template is missing', async () => {
    setup('PHP-8.4');
    expect(
      await screen.findByRole('textbox', { name: t('workspace.fileContent', { file: 'settings.ini' }) }),
    ).toHaveValue(source);
    expect(screen.queryByRole('switch')).toBeNull();
    const label = t('profiles.openExternal', { file: 'settings.ini' });
    expect(screen.getByRole('button', { name: label })).toBeDisabled();
  });

  it('keeps the selected file tab and editor surface in place during a slow read', async () => {
    const file = 'templates/nested/example.conf';
    let finish!: (content: string) => void;
    setup();
    await screen.findByRole('textbox', { name: t('workspace.fileContent', { file: 'settings.ini' }) });
    vi.mocked(panel.readProfileFile).mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    fireEvent.click(screen.getByRole('button', { name: file }));
    const loading = await screen.findByRole('status');
    expect(loading).toHaveClass('profiles-code');
    expect(loading).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('button', { name: file, pressed: true })).toBeDisabled();
    finish('# module configuration\n');
    expect(await screen.findByRole('textbox', { name: t('workspace.fileContent', { file }) })).toHaveValue(
      '# module configuration\n',
    );
  });

  it('edits built-in settings without dropping unknown keys and keeps a conflicting draft', async () => {
    const { onBusyChange } = setup();
    const editor = await screen.findByRole('textbox', {
      name: t('workspace.fileContent', { file: 'settings.ini' }),
    });
    const draft = source.replace('yes', 'no');
    fireEvent.change(editor, { target: { value: draft } });
    vi.mocked(panel.saveProfileFile).mockRejectedValue(new Error('err.profileConflict'));
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t('err.profileConflict'));
    expect(editor).toHaveValue(draft);
    expect(panel.saveProfileFile).toHaveBeenCalledWith(moduleName, 'default', 'settings.ini', source, draft);
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });

  it('guards closing and switching files with unsaved changes', async () => {
    const { onClose } = setup();
    const editor = await screen.findByRole('textbox', {
      name: t('workspace.fileContent', { file: 'settings.ini' }),
    });
    fireEvent.change(editor, { target: { value: `${source}extra = yes\n` } });
    vi.mocked(panel.askConfirm).mockResolvedValue(false);
    fireEvent.click(screen.getByRole('button', { name: t('common.close') }));
    await waitFor(() => expect(panel.askConfirm).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'templates/nested/example.conf' }));
    await waitFor(() => expect(panel.askConfirm).toHaveBeenCalledTimes(2));
    expect(panel.readProfileFile).toHaveBeenCalledTimes(1);
    expect(editor).toHaveValue(`${source}extra = yes\n`);
  });

  it('creates an inactive profile and prevents case-insensitive duplicate names', async () => {
    setup();
    await screen.findByRole('textbox', { name: t('workspace.fileContent', { file: 'settings.ini' }) });
    fireEvent.click(screen.getByRole('button', { name: t('common.create') }));
    const form = (await screen.findByRole('heading', { name: t('profiles.new') })).closest('form');
    if (!form) throw new Error('Creation form is missing');
    const name = within(form).getByRole('textbox');
    const submit = within(form).getByRole('button', { name: t('common.create') });
    fireEvent.change(name, { target: { value: 'TESTING' } });
    expect(submit).toBeDisabled();
    fireEvent.change(name, { target: { value: 'new+profile' } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(panel.createModuleProfile).toHaveBeenCalledWith(
        moduleName,
        'new+profile',
        'default',
        false,
        false,
      ),
    );
    expect(await screen.findByRole('status')).toHaveTextContent(t('profiles.created'));
  });

  it('keeps the creation form open while dismissing or accepting the copy-data confirmation', async () => {
    vi.mocked(panel.listModuleProfiles).mockResolvedValue({
      active: 'default',
      online: true,
      factoryAvailable: true,
      factoryData: true,
      profiles: [{ name: 'default', builtin: true, hasData: true }],
    });
    vi.mocked(panel.askConfirm).mockImplementation(panel.requestAppConfirm);
    const { onClose } = setup();
    await screen.findByRole('textbox', { name: t('workspace.fileContent', { file: 'settings.ini' }) });
    const profiles = screen.getByRole('dialog', { name: t('profiles.title', { name: moduleName }) });
    fireEvent.click(within(profiles).getByRole('button', { name: t('common.create') }));
    await within(profiles).findByRole('heading', { name: t('profiles.new') });
    const name = within(profiles).getByRole('textbox');
    fireEvent.change(name, { target: { value: 'data-copy' } });
    fireEvent.change(within(profiles).getByRole('combobox', { name: new RegExp(t('profiles.data')) }), {
      target: { value: 'true' },
    });
    const submit = within(profiles).getAllByRole('button', { name: t('common.create') })[1];
    const confirmation = () => screen.findByRole('dialog', { name: t('common.confirmTitle') });

    submit.focus();
    fireEvent.click(submit);
    const focusedOk = within(await confirmation()).getByRole('button', { name: t('common.ok') });
    fireEvent.keyDown(focusedOk, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: t('common.confirmTitle') })).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(submit).toHaveFocus();
    });
    expect(panel.createModuleProfile).not.toHaveBeenCalled();
    expect(name).toHaveValue('data-copy');

    fireEvent.click(submit);
    const ok = within(await confirmation()).getByRole('button', { name: t('common.ok') });
    fireEvent.mouseDown(ok);
    fireEvent.click(ok);
    expect(await screen.findByRole('status')).toHaveTextContent(t('profiles.created'));
    expect(panel.createModuleProfile).toHaveBeenCalledExactlyOnceWith(
      moduleName,
      'data-copy',
      'default',
      false,
      true,
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not announce activation when restarting or verification fails', async () => {
    const { onActivate } = setup();
    await screen.findByRole('textbox', { name: t('workspace.fileContent', { file: 'settings.ini' }) });
    fireEvent.click(screen.getByRole('button', { name: /^testing/ }));
    await waitFor(() => expect(panel.readModuleProfile).toHaveBeenCalledWith(moduleName, 'testing'));
    const activate = await screen.findByRole('button', { name: t('profiles.activate') });
    await waitFor(() => expect(activate).not.toBeDisabled());
    onActivate.mockRejectedValue(new Error('err.profileActivation'));
    fireEvent.click(activate);
    expect(await screen.findByRole('alert')).toHaveTextContent(t('err.profileActivation'));
    expect(onActivate).toHaveBeenCalledWith('testing');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('uses a popover for profile actions and deletes a custom inactive profile', async () => {
    const { onClose } = setup();
    await screen.findByRole('textbox', { name: t('workspace.fileContent', { file: 'settings.ini' }) });
    const actions = screen.getByRole('button', { name: t('common.actions') });
    const menu = () => screen.getByRole('menu', { hidden: true });
    const remove = () => within(menu()).getByText(t('profiles.delete'));
    fireEvent.click(actions);
    expect(remove()).toBeDisabled();
    fireEvent.keyDown(actions, { key: 'Escape' });
    expect(screen.queryByRole('menu', { hidden: true })).not.toBeInTheDocument();
    expect(actions).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^testing/ }));
    await waitFor(() => expect(panel.readModuleProfile).toHaveBeenCalledWith(moduleName, 'testing'));
    await screen.findByRole('textbox', { name: t('workspace.fileContent', { file: 'settings.ini' }) });
    fireEvent.click(actions);
    expect(menu()).toHaveAttribute('popover', 'manual');
    fireEvent.click(remove());
    expect(await screen.findByRole('status')).toHaveTextContent(t('profiles.deleted'));
    expect(panel.askConfirm).toHaveBeenCalledWith(
      t('profiles.deleteConfirm', { profile: 'testing' }),
      t('common.confirmTitle'),
    );
    expect(panel.deleteModuleProfile).toHaveBeenCalledExactlyOnceWith(moduleName, 'testing');
    expect(onClose).not.toHaveBeenCalled();
  });
});
