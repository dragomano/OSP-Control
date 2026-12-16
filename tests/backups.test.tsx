import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Database } from 'lucide-react';
import { type ComponentProps, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Notify, Service } from '../src/components/shared';
import { type BackupFilter, Backups } from '../src/components/tables/Backups';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import type { BackupEntry, OsPanelProject } from '../src/ospanel';

const mocks = vi.hoisted(() => ({
  listBackups: vi.fn(),
  createAllProjectBackups: vi.fn(),
  createBackup: vi.fn(),
  createDbBackup: vi.fn(),
  createMenuBackup: vi.fn(),
  createProjectBackup: vi.fn(),
  restoreBackup: vi.fn(),
  restoreDbBackup: vi.fn(),
  restoreMenuBackup: vi.fn(),
  restoreProjectBackup: vi.fn(),
  deleteBackup: vi.fn(),
  openBackupsFolder: vi.fn(),
  askConfirm: vi.fn(),
}));

vi.mock('../src/ospanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ospanel')>();
  return { ...actual, ...mocks };
});

const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const plural = makePlural(t, 'en', embeddedDict('en'));

const configBackup: BackupEntry = {
  id: 'config-123',
  createdAt: 1_700_000_000,
  sizeBytes: 1024,
  files: 1,
  kind: 'config',
  subject: null,
};

const dbBackup: BackupEntry = {
  id: 'db-mysql',
  createdAt: 1_700_000_001,
  sizeBytes: 2048,
  files: 1,
  kind: 'db',
  subject: 'MySQL-8.0',
};

const projectBackup: BackupEntry = {
  id: 'proj-shop',
  createdAt: 1_700_000_002,
  sizeBytes: 4096,
  files: 3,
  kind: 'project',
  subject: 'my-shop.test',
};

const menuBackup: BackupEntry = {
  id: 'menu-1700000003000000000',
  createdAt: 1_700_000_003,
  sizeBytes: 512,
  files: 1,
  kind: 'menu',
  subject: null,
};

const database = (name: string): Service => ({
  name,
  version: '',
  port: '',
  status: 'running',
  detail: '',
  kind: 'database',
  icon: Database,
});

const project: OsPanelProject = {
  domain: 'my-shop.test',
  path: 'C:\\OSPanel\\domains\\my-shop',
  php: '8.3',
  type: 'Laravel',
  ssl: true,
};

function BackupsHarness({ notify, ...props }: Partial<ComponentProps<typeof Backups>> & { notify: Notify }) {
  const [filter, setFilter] = useState<BackupFilter>(props.filter ?? 'all');
  return (
    <I18nContext.Provider value={{ lang: 'en', t, plural }}>
      <Backups
        services={[]}
        projects={[]}
        {...props}
        notify={notify}
        filter={filter}
        onFilterChange={setFilter}
      />
    </I18nContext.Provider>
  );
}
const renderBackups = (notify: Notify, props: Partial<ComponentProps<typeof Backups>> = {}) =>
  render(<BackupsHarness {...props} notify={notify} />);

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.listBackups.mockResolvedValue([]);
});

afterEach(() => cleanup());

describe('Backups loading', () => {
  it('shows a load error and clears it after a successful retry', async () => {
    mocks.listBackups
      .mockRejectedValueOnce(new Error('disk unavailable'))
      .mockResolvedValueOnce([configBackup]);
    renderBackups(vi.fn());

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load backups');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Configurations', { selector: '.backup-kind' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('Backups list', () => {
  it('shows damage in the row and keeps the file available for deletion', async () => {
    mocks.listBackups.mockResolvedValueOnce([{ ...configBackup, files: 0, damaged: true }, dbBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    renderBackups(vi.fn());

    const damaged = await screen.findByText(t('err.backupDamaged'));
    expect(damaged.parentElement).not.toHaveTextContent('0 files');
    const [restoreDamaged, restoreReady] = screen.getAllByRole('button', { name: 'Restore' });
    expect(restoreDamaged).toBeDisabled();
    expect(restoreReady).toBeEnabled();
    fireEvent.click(restoreDamaged);
    expect(mocks.askConfirm).not.toHaveBeenCalled();
    expect(mocks.restoreBackup).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    await vi.waitFor(() => expect(mocks.deleteBackup).toHaveBeenCalledWith(configBackup.id));
  });

  it('separates creation controls from the filter and saved backups', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    const { container } = renderBackups(vi.fn(), {
      services: [database('MySQL-8.0')],
      projects: [project],
    });
    const savedBackup = await screen.findByText('Configurations', { selector: '.backup-kind' });
    const cards = container.querySelectorAll('.settings-card');

    expect(cards).toHaveLength(3);
    for (const name of [
      'Create copy — Configuration backups',
      'Create copy — Menu backups',
      'Create copy — Database backups',
      'Create copy — Project backups',
    ]) {
      expect(cards[0]).toContainElement(screen.getByRole('button', { name }));
      expect(screen.getByRole('button', { name })).toHaveTextContent('Create copy');
    }
    for (const name of ['Database backups', 'Project backups']) {
      expect(cards[0]).toContainElement(screen.getByRole('combobox', { name }));
    }
    expect(cards[1]).toContainElement(screen.getByRole('heading', { name: 'Excluded folders' }));
    expect(cards[2]).toContainElement(screen.getByRole('combobox', { name: 'Backup type' }));
    expect(cards[2]).toContainElement(savedBackup);
    expect(cards[0].nextElementSibling).toBe(cards[1]);
    expect(cards[1].nextElementSibling).toBe(cards[2]);
  });

  it('renders all four kinds with their subjects, date and size', async () => {
    mocks.listBackups.mockResolvedValue([configBackup, dbBackup, projectBackup, menuBackup]);
    renderBackups(vi.fn());

    expect(await screen.findByText('Configurations', { selector: '.backup-kind' })).toBeInTheDocument();
    expect(screen.getByText('Database: MySQL-8.0')).toBeInTheDocument();
    expect(screen.getByText('Project: my-shop.test')).toBeInTheDocument();
    expect(screen.getByText('OSPanel menu', { selector: '.backup-kind' })).toBeInTheDocument();
    // The fixture timestamp remains in 2023 across time zones; its exact calendar day may vary.
    expect(screen.getAllByText(/2023/)).toHaveLength(4);
    expect(screen.getByText('1 file · 1 KB')).toBeInTheDocument();
    expect(screen.getByText('3 files · 4.1 KB')).toBeInTheDocument();
  });

  it('shows the empty note when nothing is saved yet', async () => {
    renderBackups(vi.fn());
    expect(await screen.findByText('No saved backups yet')).toBeInTheDocument();
  });

  it('opens filtered menu copies and allows switching to other types', async () => {
    mocks.listBackups.mockResolvedValue([configBackup, menuBackup]);
    renderBackups(vi.fn(), { filter: 'menu' });
    expect(await screen.findByText('OSPanel menu', { selector: '.backup-kind' })).toBeInTheDocument();
    expect(screen.queryByText('Configurations', { selector: '.backup-kind' })).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Backup type' }), { target: { value: 'db' } });
    expect(screen.getByText('No backups of this type yet')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Backup type' }), { target: { value: 'all' } });
    expect(screen.getByText('Configurations', { selector: '.backup-kind' })).toBeInTheDocument();
  });
});

describe('Backups creation', () => {
  it('creates a menu snapshot and refreshes the list', async () => {
    mocks.createMenuBackup.mockResolvedValue(menuBackup);
    const notify = vi.fn();
    renderBackups(notify);
    await screen.findByText('No saved backups yet');
    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Menu backups' }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Menu backup created'));
    expect(mocks.createMenuBackup).toHaveBeenCalledOnce();
    expect(mocks.listBackups).toHaveBeenCalledTimes(2);
  });

  it('creates a config copy and refreshes the list', async () => {
    mocks.createBackup.mockResolvedValue(configBackup);
    const notify = vi.fn();
    renderBackups(notify);
    await screen.findByText('No saved backups yet');

    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Configuration backups' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Backup created: 1 file'));
    expect(mocks.listBackups).toHaveBeenCalledTimes(2);
  });

  it('reports a failed config copy', async () => {
    mocks.createBackup.mockRejectedValue(new Error('boom'));
    const notify = vi.fn();
    renderBackups(notify);
    await screen.findByText('No saved backups yet');

    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Configuration backups' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Failed to create backup'));
  });

  it('creates a dump per module for "All" and a single dump for the chosen module', async () => {
    mocks.createDbBackup.mockImplementation(async (module: string) => ({ ...dbBackup, subject: module }));
    const notify = vi.fn();
    renderBackups(notify, { services: [database('MySQL-8.0'), database('MariaDB-11.4')] });
    await screen.findByRole('combobox', { name: 'Database backups' });

    // The select defaults to the "All" sentinel: one dump per running module.
    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Database backups' }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Created 2 database backups'));
    expect(mocks.createDbBackup).toHaveBeenNthCalledWith(1, 'MySQL-8.0');
    expect(mocks.createDbBackup).toHaveBeenNthCalledWith(2, 'MariaDB-11.4');

    fireEvent.change(screen.getByRole('combobox', { name: 'Database backups' }), {
      target: { value: 'MySQL-8.0' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Database backups' }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Database backup saved for MySQL-8.0'));
    expect(mocks.createDbBackup).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['MongoDB-8.0', 'running'],
    ['PocketBase', 'running'],
    ['MongoDB-8.0', 'stopped'],
    ['PocketBase', 'stopped'],
  ] as const)('backs up the profile of %s while %s and labels its archive', async (module, status) => {
    const backup = { ...dbBackup, subject: module, profile: 'development' };
    mocks.createDbBackup.mockResolvedValue(backup);
    mocks.listBackups.mockResolvedValueOnce([]).mockResolvedValue([backup]);
    const notify = vi.fn();
    const onDbBackupFinished = vi.fn().mockResolvedValue(true);
    renderBackups(notify, { services: [{ ...database(module), status }], onDbBackupFinished });
    expect(await screen.findByRole('option', { name: module })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Database backups' }));
    await screen.findByText(`Database: ${module} / development`);
    expect(mocks.createDbBackup).toHaveBeenCalledExactlyOnceWith(module);
    expect(onDbBackupFinished).toHaveBeenCalledOnce();
    mocks.askConfirm.mockResolvedValue(true);
    mocks.restoreDbBackup.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await vi.waitFor(() => expect(mocks.restoreDbBackup).toHaveBeenCalledExactlyOnceWith(backup.id));
    expect(mocks.askConfirm).toHaveBeenCalledWith(
      expect.stringContaining('The module must be stopped and its version must match'),
      expect.any(String),
    );
  });

  it('creates a project archive for the chosen domain', async () => {
    mocks.createProjectBackup.mockResolvedValue(projectBackup);
    const notify = vi.fn();
    renderBackups(notify, { projects: [project] });
    fireEvent.change(await screen.findByRole('combobox', { name: 'Project backups' }), {
      target: { value: project.domain },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Project backups' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Project archive saved: my-shop.test'));
    expect(mocks.createProjectBackup).toHaveBeenCalledWith('my-shop.test', project.path);
  });

  it('reports the number of archives created by the bulk project command', async () => {
    mocks.createAllProjectBackups.mockResolvedValue([projectBackup]);
    const notify = vi.fn();
    renderBackups(notify, { projects: [project, { ...project, domain: 'api.my-shop.test' }] });
    fireEvent.click(await screen.findByRole('button', { name: 'Create copy — Project backups' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Created 1 archive'));
    expect(mocks.createAllProjectBackups).toHaveBeenCalledOnce();
    expect(mocks.createProjectBackup).not.toHaveBeenCalled();
  });

  it('displays readable project names but backs up the canonical domain', async () => {
    const domain = 'xn--caf-dma.test';
    mocks.listBackups.mockResolvedValue([{ ...projectBackup, subject: domain }]);
    mocks.createProjectBackup.mockResolvedValue({ ...projectBackup, subject: domain });
    const notify = vi.fn();
    renderBackups(notify, { projects: [{ ...project, domain }] });
    expect(await screen.findByText('Project: café.test')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'café.test' })).toHaveValue(domain);
    fireEvent.change(screen.getByRole('combobox', { name: 'Project backups' }), {
      target: { value: domain },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create copy — Project backups' }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Project archive saved: café.test'));
    expect(mocks.createProjectBackup).toHaveBeenCalledWith(domain, project.path);
  });

  it('disables dumping and archiving without targets', async () => {
    renderBackups(vi.fn());

    expect(await screen.findByText('No database modules ready for backup')).toBeInTheDocument();
    expect(screen.getByText('No projects')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create copy — Database backups' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create copy — Project backups' })).toBeDisabled();
  });
});

describe('Backups restore', () => {
  it('reloads the menu after restoring and offers to restart OSPanel', async () => {
    mocks.listBackups.mockResolvedValue([menuBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    const notify = vi.fn();
    const onMenuRestored = vi.fn();
    const onBackupRestored = vi.fn();
    const onRestart = vi.fn();
    const onMenuRestoreBusyChange = vi.fn();
    renderBackups(notify, { onMenuRestored, onBackupRestored, onRestart, onMenuRestoreBusyChange });
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await vi.waitFor(() => expect(onMenuRestoreBusyChange).toHaveBeenLastCalledWith(false));
    expect(mocks.restoreMenuBackup).toHaveBeenCalledWith(menuBackup.id);
    expect(onMenuRestored).toHaveBeenCalledOnce();
    expect(onBackupRestored).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(t('settings.backupsDoneMenu'), {
      label: t('projects.restartPanel'),
      run: onRestart,
    });
    expect(mocks.askConfirm).toHaveBeenCalledOnce();
    expect(mocks.askConfirm).toHaveBeenCalledWith(expect.stringContaining('system/menu.dat'), 'Confirmation');
    expect(mocks.listBackups).toHaveBeenCalledTimes(2);
  });

  it('keeps unsaved menu edits when the merged confirmation is declined', async () => {
    mocks.listBackups.mockResolvedValue([menuBackup]);
    mocks.askConfirm.mockResolvedValue(false);
    const onMenuRestored = vi.fn();
    renderBackups(vi.fn(), { menuDirty: true, onMenuRestored });
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await vi.waitFor(() => expect(mocks.askConfirm).toHaveBeenCalledOnce());
    // The dirty-editor variant folds the discard warning into the restore question.
    expect(mocks.askConfirm).toHaveBeenCalledWith(
      expect.stringContaining('Unsaved edits in the menu editor'),
      'Confirmation',
    );
    expect(mocks.restoreMenuBackup).not.toHaveBeenCalled();
    expect(onMenuRestored).not.toHaveBeenCalled();
  });

  it('restores after one confirmation and retains the editor on failure', async () => {
    mocks.listBackups.mockResolvedValue([menuBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    mocks.restoreMenuBackup.mockRejectedValue(new Error('err.menuInvalid'));
    const notify = vi.fn();
    const onMenuRestored = vi.fn();
    renderBackups(notify, { menuDirty: true, onMenuRestored });
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(t('err.menuInvalid')));
    expect(mocks.restoreMenuBackup).toHaveBeenCalledOnce();
    expect(mocks.askConfirm).toHaveBeenCalledTimes(1);
    expect(mocks.askConfirm).toHaveBeenCalledWith(
      expect.stringContaining('Unsaved edits in the menu editor'),
      'Confirmation',
    );
    expect(onMenuRestored).not.toHaveBeenCalled();
  });

  it('restores a config copy after confirmation', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    const notify = vi.fn();
    const onBackupRestored = vi.fn();
    renderBackups(notify, { onBackupRestored });

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Configurations restored'));
    expect(mocks.restoreBackup).toHaveBeenCalledWith('config-123');
    expect(onBackupRestored).toHaveBeenCalledOnce();
    expect(mocks.askConfirm).toHaveBeenCalledWith(expect.stringContaining('2023'), 'Confirmation');
    expect(mocks.listBackups).toHaveBeenCalledTimes(2);
  });

  it('refreshes the row when restore detects damage after the list was loaded', async () => {
    mocks.listBackups
      .mockResolvedValueOnce([configBackup])
      .mockResolvedValue([{ ...configBackup, files: 0, damaged: true }]);
    mocks.askConfirm.mockResolvedValue(true);
    mocks.restoreBackup.mockRejectedValue(new Error('err.backupDamaged'));
    renderBackups(vi.fn());

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    expect(await screen.findByText(t('err.backupDamaged'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
  });

  it('keeps the recovery directory visible when some files cannot be moved back', async () => {
    const safety = { ...configBackup, id: 'backup-1700001000-auto', createdAt: 1700001000 };
    const path = 'C:\\OSPanel\\.backup-restore-example';
    mocks.listBackups.mockResolvedValueOnce([configBackup]).mockResolvedValue([safety, configBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    mocks.restoreBackup.mockRejectedValue(
      Object.assign(new Error('err.backupRestoreRollback'), { params: { path } }),
    );
    renderBackups(vi.fn());

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(path);
    expect(screen.getAllByRole('button', { name: 'Restore' })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('restores a database dump, naming the module in the confirmation', async () => {
    mocks.listBackups.mockResolvedValue([dbBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    const notify = vi.fn();
    const onBackupRestored = vi.fn();
    renderBackups(notify, { onBackupRestored });

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Database restored'));
    expect(mocks.restoreDbBackup).toHaveBeenCalledWith('db-mysql');
    expect(onBackupRestored).toHaveBeenCalledOnce();
    expect(mocks.askConfirm).toHaveBeenCalledWith(expect.stringContaining('MySQL-8.0'), 'Confirmation');
  });

  it.each([
    ['err.postgresImportPartial', 'line 42 (SQLSTATE 42P01)'],
    ['err.postgresImportInterrupted', 'PostgreSQL restore was interrupted'],
  ])('shows a persistent warning and the safety backup on %s', async (code, detail) => {
    const original = { ...dbBackup, subject: 'PostgreSQL-17', id: 'backup-1700000000-db-PostgreSQL-17' };
    const safety = { ...original, id: 'backup-1700001000-auto-db-PostgreSQL-17', createdAt: 1700001000 };
    mocks.listBackups.mockResolvedValueOnce([original]).mockResolvedValue([safety, original]);
    mocks.askConfirm.mockResolvedValue(true);
    const params = { backup: `${safety.id}.sql`, line: '42', sqlstate: '42P01' };
    mocks.restoreDbBackup.mockRejectedValue(Object.assign(new Error(code), { params }));
    const notify = vi.fn();
    const onBackupRestored = vi.fn();
    renderBackups(notify, { onBackupRestored });

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    const warning = await screen.findByRole('alert');
    expect(warning).toHaveTextContent(detail);
    expect(warning).toHaveTextContent('Some changes may already have been applied');
    expect(warning).toHaveTextContent(params.backup);
    expect(screen.getAllByRole('button', { name: 'Restore' })).toHaveLength(2);
    expect(onBackupRestored).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalledWith('Database restored');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('restores a project archive', async () => {
    mocks.listBackups.mockResolvedValue([projectBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    const notify = vi.fn();
    const onBackupRestored = vi.fn();
    renderBackups(notify, { onBackupRestored });

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Project restored'));
    expect(mocks.askConfirm).toHaveBeenCalledWith(
      expect.stringMatching(/outside the currently excluded folders.*affects the whole folder/),
      'Confirmation',
    );
    expect(mocks.restoreProjectBackup).toHaveBeenCalledWith('proj-shop');
    expect(onBackupRestored).toHaveBeenCalledOnce();
  });

  it('keeps the backup when the confirmation is declined', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    mocks.askConfirm.mockResolvedValue(false);
    const notify = vi.fn();
    const onBackupRestored = vi.fn();
    renderBackups(notify, { onBackupRestored });

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    await vi.waitFor(() => expect(mocks.askConfirm).toHaveBeenCalled());
    expect(mocks.restoreBackup).not.toHaveBeenCalled();
    expect(onBackupRestored).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('reports a failed restore', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    mocks.restoreBackup.mockRejectedValue(new Error('boom'));
    const notify = vi.fn();
    const onBackupRestored = vi.fn();
    renderBackups(notify, { onBackupRestored });

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Failed to restore backup'));
    expect(onBackupRestored).not.toHaveBeenCalled();
  });
});

describe('Backups delete and folder', () => {
  it('deletes a backup after confirmation and refreshes', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    const notify = vi.fn();
    renderBackups(notify);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Backup deleted'));
    expect(mocks.deleteBackup).toHaveBeenCalledWith('config-123');
    expect(mocks.askConfirm).toHaveBeenCalledWith(
      expect.stringContaining('cannot be undone'),
      'Confirmation',
    );
    expect(mocks.listBackups).toHaveBeenCalledTimes(2);
  });

  it('reports a failed delete', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    mocks.deleteBackup.mockRejectedValue(new Error('boom'));
    const notify = vi.fn();
    renderBackups(notify);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Failed to delete backup'));
  });

  it('deletes every listed backup after one confirmation', async () => {
    mocks.listBackups.mockResolvedValue([configBackup, dbBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    const notify = vi.fn();
    renderBackups(notify);

    fireEvent.click(await screen.findByRole('button', { name: 'Delete all' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Backups deleted: 2'));
    expect(mocks.deleteBackup).toHaveBeenCalledWith('config-123');
    expect(mocks.deleteBackup).toHaveBeenCalledWith('db-mysql');
    expect(mocks.askConfirm).toHaveBeenCalledOnce();
    expect(mocks.askConfirm).toHaveBeenCalledWith(expect.stringContaining('(2)'), 'Confirmation');
    expect(mocks.listBackups).toHaveBeenCalledTimes(2);
  });

  it('deletes only the copies of the active filter', async () => {
    mocks.listBackups.mockResolvedValue([configBackup, dbBackup]);
    mocks.askConfirm.mockResolvedValue(true);
    const notify = vi.fn();
    renderBackups(notify, { filter: 'db' });

    fireEvent.click(await screen.findByRole('button', { name: 'Delete all' }));

    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Backups deleted: 1'));
    expect(mocks.deleteBackup).toHaveBeenCalledWith('db-mysql');
    expect(mocks.deleteBackup).not.toHaveBeenCalledWith('config-123');
  });

  it('opens the backups folder silently on success', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    const notify = vi.fn();
    renderBackups(notify);

    fireEvent.click(await screen.findByRole('button', { name: 'Open folder' }));

    await vi.waitFor(() => expect(mocks.openBackupsFolder).toHaveBeenCalled());
    expect(notify).not.toHaveBeenCalled();
  });

  it('reports a failed folder open with a localized error', async () => {
    mocks.listBackups.mockResolvedValue([configBackup]);
    mocks.openBackupsFolder.mockRejectedValue(new Error('err.desktopOnly'));
    const notify = vi.fn();
    renderBackups(notify);

    fireEvent.click(await screen.findByRole('button', { name: 'Open folder' }));

    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith('This action is available in the desktop app only'),
    );
  });
});
