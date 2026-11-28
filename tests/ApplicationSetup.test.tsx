import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplicationSetup } from '../src/components/pages/ApplicationSetup';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import { getProjectStarterModuleStatuses, installProjectStarter } from '../src/ospanel';
import { DEFAULT_STARTERS } from '../src/projectTemplates';

vi.mock('../src/ospanel', () => ({
  getProjectStarterModuleStatuses: vi.fn(),
  installProjectStarter: vi.fn(),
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
const setup = (dirty = false, starterId: 'laravel' | 'wordpress' | 'symfony' = 'laravel') => {
  const onInstalled = vi.fn().mockResolvedValue(undefined);
  const onBusyChange = vi.fn();
  render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
      <ApplicationSetup
        project={project}
        starterId={starterId}
        install={installConfig(starterId)}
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

describe('WordPress setup', () => {
  it('emphasizes the public directory in the installation hint', () => {
    setup(false, 'wordpress');
    expect(screen.getByText('public/').tagName).toBe('B');
  });

  it('reports download progress through the generic starter adapter', async () => {
    let finish: (value: { backupPath: string }) => void = () => {};
    vi.mocked(installProjectStarter).mockImplementation((_project, _starterId, progress) => {
      progress({ phase: 'downloading', output: '', downloaded: 50, total: 100 });
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const { onInstalled, onBusyChange } = setup(false, 'wordpress');
    await clickInstall('Install WordPress');
    expect(await screen.findByRole('status')).toHaveTextContent('Downloading WordPress');
    expect(screen.getByRole('progressbar')).toHaveAttribute('value', '50');
    expect(screen.getByRole('button', { name: 'Install WordPress' })).toBeDisabled();
    expect(onInstalled).not.toHaveBeenCalled();
    await act(async () => {
      finish({ backupPath: 'C:/OSPanel/backups/starters/wordpress-site.test' });
    });
    expect(onInstalled).toHaveBeenCalledOnce();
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
    await act(async () => {
      finish({ backupPath: 'C:/OSPanel/backups/starters/symfony-site.test' });
    });
    expect(onInstalled).toHaveBeenCalledOnce();
    expect(onBusyChange.mock.calls).toEqual([[true], [false]]);
  });
});
