import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppUpdateButton, AppUpdateSettings, AppUpdatesProvider } from '../src/appUpdates';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';

const mocks = vi.hoisted(() => ({
  checkAppUpdate: vi.fn(),
  installAppUpdate: vi.fn(),
  appUpdateStartup: vi.fn(),
  isDesktopApp: vi.fn(),
  openInBrowser: vi.fn(),
}));
vi.mock('../src/ospanel', async (original) => ({
  ...(await original<typeof import('../src/ospanel')>()),
  ...mocks,
}));
const dict = embeddedDict('en');
const t = makeTranslator(dict, dict);
const release = {
  version: '0.3.0',
  notes: '<script>unsafe</script>',
  size: 1024,
  publishedAt: '',
  url: '',
  sha256: '',
};

function setup(blocked = false) {
  return render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: makePlural(t, 'en', dict) }}>
      <AppUpdatesProvider blocked={blocked} onBusy={vi.fn()}>
        <AppUpdateButton />
        <AppUpdateSettings />
      </AppUpdatesProvider>
    </I18nContext.Provider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  mocks.isDesktopApp.mockReturnValue(true);
  mocks.appUpdateStartup.mockResolvedValue(null);
  mocks.checkAppUpdate.mockResolvedValue(release);
});

afterEach(cleanup);

it('shows local recovery immediately without waiting for the release server', async () => {
  localStorage.setItem('ospanel.checkAppUpdates', '1');
  mocks.appUpdateStartup.mockResolvedValue('rollback');
  setup();
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'The previous executable and bundled resources were restored.',
  );
  expect(mocks.checkAppUpdate).not.toHaveBeenCalled();
});

it('shows real channel progress and prevents closing during installation', async () => {
  mocks.installAppUpdate.mockImplementation((_version, progress) => {
    progress({ phase: 'download', received: 512, total: 1024 });
    return new Promise(() => {});
  });
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Update and restart' }));
  const progress = await screen.findByRole('progressbar', { name: 'Archive download progress' });
  expect(progress).toHaveAttribute('value', '512');
  expect(progress).toHaveAttribute('max', '1024');
  expect(screen.getByText('50%')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
});

it('keeps application startup checks separate from service checks', () => {
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates at startup' }));
  expect(localStorage.getItem('ospanel.checkAppUpdates')).toBe('1');
  expect(localStorage.getItem('ospanel.checkServiceUpdates')).toBeNull();
});

it('automatically announces a release and opens its details without interpreting HTML', async () => {
  localStorage.setItem('ospanel.checkAppUpdates', '1');
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'Details' }));
  expect(screen.getByRole('dialog')).toBeVisible();
  expect(screen.getByRole('dialog')).toHaveTextContent(t('appUpdates.preserve'));
  expect(await screen.findByText('<script>unsafe</script>')).toBeVisible();
  expect(document.querySelector('script')).toBeNull();
});

it('renders Markdown inside the update dialog and reports link opening failures', async () => {
  mocks.checkAppUpdate.mockResolvedValue({
    ...release,
    notes:
      "### What's new\n\n- **Application updates**\n\n[Full Changelog](https://github.com/dragomano/OSP-Control/compare/v0.2.0...v0.3.0)",
  });
  mocks.openInBrowser.mockRejectedValue(new Error('err.popupBlocked'));
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates' }));
  expect(await screen.findByRole('heading', { name: "What's new" })).toBeVisible();
  expect(screen.getByRole('listitem')).toHaveTextContent('Application updates');
  fireEvent.click(screen.getByRole('link', { name: 'Full Changelog' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The browser blocked the new window');
});

it('shows the localized fallback for blank release notes', async () => {
  mocks.checkAppUpdate.mockResolvedValue({ ...release, notes: '   \n' });
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates' }));
  expect(await screen.findByText(t('appUpdates.noNotes'))).toBeVisible();
});

it('checks manually, retries installation errors and prevents duplicate installs', async () => {
  mocks.installAppUpdate.mockRejectedValue(new Error('failure'));
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates' }));
  const button = await screen.findByRole('button', { name: 'Update and restart' });
  expect(
    within(screen.getByRole('dialog')).queryByRole('button', { name: 'Check application updates' }),
  ).not.toBeInTheDocument();
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByRole('alert');
  expect(mocks.installAppUpdate).toHaveBeenCalledTimes(1);
  fireEvent.click(button);
  await waitFor(() => expect(mocks.installAppUpdate).toHaveBeenCalledTimes(2));
});

it('allows checking again if the available release changes before installation', async () => {
  const nextRelease = { ...release, version: '0.3.1' };
  mocks.checkAppUpdate.mockResolvedValueOnce(release).mockResolvedValueOnce(nextRelease);
  mocks.installAppUpdate.mockRejectedValueOnce(new Error('err.appUpdateChanged'));
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(await dialog.findByRole('button', { name: 'Update and restart' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(t('err.appUpdateChanged'));
  expect(dialog.queryByRole('button', { name: 'Update and restart' })).not.toBeInTheDocument();
  fireEvent.click(dialog.getByRole('button', { name: 'Check application updates' }));
  expect(await dialog.findByText(`v${nextRelease.version}`)).toBeVisible();
});

it('does not install while a service operation is active', async () => {
  setup(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates' }));
  expect(await screen.findByRole('button', { name: 'Update and restart' })).toBeDisabled();
  expect(mocks.installAppUpdate).not.toHaveBeenCalled();
});

it('reports the current version and manual network failures', async () => {
  mocks.checkAppUpdate.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('network'));
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check application updates' }));
  await screen.findByText('You are using the latest version.');
  const dialog = screen.getByRole('dialog');
  expect(dialog).not.toHaveTextContent(t('appUpdates.preserve'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Check application updates' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to update the application');
});
