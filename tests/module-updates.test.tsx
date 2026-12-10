import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Code2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Services } from '../src/components/pages/Services';
import type { Service } from '../src/components/shared';
import { ServiceCard } from '../src/components/widgets/ServiceCard';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import {
  ModuleUpdateAction,
  ModuleUpdatesProvider,
  ModuleUpdateToolbar,
  useModuleUpdates,
} from '../src/moduleUpdates';
import type { ModuleUpdate, ModuleUpdateProgress } from '../src/ospanel';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  check: vi.fn(),
  install: vi.fn(),
  recover: vi.fn(),
  desktop: vi.fn(),
}));
vi.mock('../src/ospanel', () => ({
  askConfirm: mocks.confirm,
  checkModuleUpdates: mocks.check,
  installModuleUpdate: mocks.install,
  recoverModuleUpdate: mocks.recover,
  isDesktopApp: mocks.desktop,
}));
const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const update: ModuleUpdate = {
  name: 'PHP-8.4',
  installed: '8.4.9',
  available: '8.4.10',
  expected: '8.4.10',
  error: null,
  recovery: false,
};
const otherUpdate: ModuleUpdate = {
  ...update,
  name: 'PHP-8.3',
  installed: '8.3.20',
  available: '8.3.21',
  expected: '8.3.21',
};
const pocketbaseUpdate: ModuleUpdate = {
  name: 'PocketBase',
  installed: '0.36.1',
  available: '0.42.3',
  expected: 'pocketbase-archive-hash',
  requiresConfirmation: true,
  error: null,
  recovery: false,
};
const services: Service[] = [update, otherUpdate].map(({ name, installed }) => ({
  name,
  version: installed,
  port: ':9000',
  status: 'stopped',
  detail: 'svc.detail.runtime',
  kind: 'runtime',
  icon: Code2,
}));
const refresh = vi.fn().mockResolvedValue(true);
const onBusy = vi.fn();
function serviceViews(layout: 'list' | 'cards', items = services) {
  return layout === 'list' ? (
    <Services
      services={items}
      onToggle={vi.fn()}
      onAction={vi.fn()}
      notify={vi.fn()}
      onSync={refresh}
      onRestartAll={vi.fn()}
    />
  ) : (
    <>
      <ModuleUpdateToolbar />
      {items.map((service) => (
        <ServiceCard
          key={service.name}
          service={service}
          onToggle={vi.fn()}
          onAction={vi.fn()}
          notify={vi.fn()}
        />
      ))}
    </>
  );
}
function Reset() {
  const { reset } = useModuleUpdates();
  return (
    <button type="button" onClick={reset}>
      Reset path
    </button>
  );
}
function setup(
  blocked = false,
  content: ReactNode = (
    <>
      <ModuleUpdateToolbar />
      <ModuleUpdateAction name="PHP-8.4" />
    </>
  ),
) {
  return render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: makePlural(t, 'en', embeddedDict('en')) }}>
      <ModuleUpdatesProvider refresh={refresh} blocked={blocked} onBusy={onBusy}>
        {content}
        <Reset />
      </ModuleUpdatesProvider>
    </I18nContext.Provider>,
  );
}
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  mocks.confirm.mockReset().mockResolvedValue(false);
  mocks.check.mockReset().mockResolvedValue([update]);
  mocks.install.mockReset().mockResolvedValue('8.4.10');
  mocks.recover.mockReset().mockResolvedValue('8.4.9');
  refresh.mockReset().mockResolvedValue(true);
  mocks.desktop.mockReturnValue(false);
});
afterEach(cleanup);

it('does not automatically check or install without the startup preference', () => {
  setup();
  expect(mocks.check).not.toHaveBeenCalled();
  expect(mocks.install).not.toHaveBeenCalled();
  expect(screen.queryByText('Up to date')).not.toBeInTheDocument();
});

it.each([false, true])('installs a new PocketBase series only after confirmation (%s)', async (accepted) => {
  let answer!: (confirmed: boolean) => void;
  mocks.confirm.mockReturnValue(
    new Promise<boolean>((resolve) => {
      answer = resolve;
    }),
  );
  mocks.check.mockResolvedValue([pocketbaseUpdate]);
  mocks.install.mockResolvedValue('0.42.3');
  setup(
    false,
    <>
      <ModuleUpdateToolbar />
      <ModuleUpdateAction name="PocketBase" />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  const button = await screen.findByRole('button', { name: 'Update' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(mocks.confirm).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/0\.36\.1 to 0\.42\.3.*backup of the profiles/),
    'Switch PocketBase release series?',
  );
  expect(mocks.install).not.toHaveBeenCalled();
  expect(onBusy).not.toHaveBeenCalled();

  await act(async () => answer(accepted));
  if (accepted) {
    expect(mocks.install).toHaveBeenCalledExactlyOnceWith(
      'PocketBase',
      'pocketbase-archive-hash',
      null,
      expect.any(Function),
      '0.36.1',
    );
  } else {
    expect(mocks.install).not.toHaveBeenCalled();
    expect(onBusy).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
  }
});

it.each([null, 'err.phpUnsupported'])(
  'does not render an update strip without an available version (error: %s)',
  async (error) => {
    mocks.check.mockResolvedValue([{ ...update, available: null, error }]);
    const { container } = setup();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    });
    expect(mocks.check).toHaveBeenCalledOnce();
    expect(container.querySelector('.module-update-action')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
  },
);

it.each(['list', 'cards'] as const)(
  'displays the version verified during a check even when there is no update in %s',
  async (layout) => {
    mocks.check.mockResolvedValue([
      { ...pocketbaseUpdate, installed: '0.42.3', available: null, expected: null },
    ]);
    const pocketbase: Service = {
      ...services[0],
      name: 'PocketBase',
      version: '0.36.1',
      kind: 'database',
      detail: 'svc.detail.database',
    };
    setup(false, serviceViews(layout, [pocketbase]));
    expect(screen.getByText(/0\.36\.1/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText(/0\.42\.3/)).toBeInTheDocument();
    expect(screen.queryByText(/0\.36\.1/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
  },
);

it.each(['list', 'cards'] as const)(
  'shows the update strip below only the matching service in %s',
  async (layout) => {
    let finish!: (version: string) => void;
    mocks.install.mockReturnValue(
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
    );
    mocks.check.mockResolvedValue([update, { ...otherUpdate, available: null }]);
    const { container } = setup(false, serviceViews(layout));
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    const message = await screen.findByText('Update available: 8.4.10');
    const strip = message.closest('.module-update-action');
    const service = screen.getByText('PHP-8.4').closest(layout === 'list' ? '.service-row' : '.service-card');
    expect(strip?.parentElement).toBe(service);
    expect(service?.lastElementChild).toBe(strip);
    expect(container.querySelectorAll('.module-update-action')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    expect(within(strip as HTMLElement).getByRole('status')).toHaveTextContent('Preparing update…');
    expect(service).toHaveAttribute('aria-busy', 'true');
    if (layout === 'list') {
      const row = within(service as HTMLElement);
      expect(row.getByRole('button', { name: 'Start' })).toBeDisabled();
      expect(row.queryByText('Action in progress')).not.toBeInTheDocument();
    }
    const other = screen.getByText('PHP-8.3').closest(layout === 'list' ? '.service-row' : '.service-card');
    expect(other).toHaveAttribute('aria-busy', 'false');
    expect(other).not.toHaveClass('busy');
    expect(other?.querySelector('.spin')).toBeNull();
    expect(within(other as HTMLElement).queryByText('Action in progress')).not.toBeInTheDocument();
    expect(
      other?.querySelector(layout === 'list' ? '.row-actions .secondary-button' : '.mini-toggle'),
    ).toBeDisabled();
    await act(async () => finish('8.4.10'));
    await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(false));
  },
);

it('replaces the update offer with the result without another catalog request', async () => {
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
  await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(false));
  expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
  expect(screen.queryByText('Update available: 8.4.10')).not.toBeInTheDocument();
  expect(screen.getByText('PHP-8.4 updated and verified')).toBeInTheDocument();
  expect(mocks.check).toHaveBeenCalledOnce();
  expect(screen.queryByText('Up to date')).not.toBeInTheDocument();
});

it('prevents duplicate installation of the same module', async () => {
  let finish!: (version: string) => void;
  mocks.install.mockReturnValue(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  const button = await screen.findByRole('button', { name: 'Update' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(mocks.install).toHaveBeenCalledExactlyOnceWith(
    'PHP-8.4',
    '8.4.10',
    null,
    expect.any(Function),
    undefined,
  );
  expect(onBusy).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled();
  await act(async () => finish('8.4.10'));
  await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(false));
  expect(refresh).toHaveBeenCalledOnce();
  expect(await screen.findByText('PHP-8.4 updated and verified')).toBeInTheDocument();
});

it('discards an old check result after the installation path is reset', async () => {
  let finish!: (value: ModuleUpdate[]) => void;
  mocks.check.mockReturnValue(
    new Promise<ModuleUpdate[]>((resolve) => {
      finish = resolve;
    }),
  );
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  fireEvent.click(screen.getByRole('button', { name: 'Reset path' }));
  await act(async () => finish([update]));
  expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
});

it('offers recovery even if catalog lookup failed', async () => {
  mocks.check.mockResolvedValue([{ ...update, available: null, error: 'err.phpCatalog', recovery: true }]);
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Recover module' }));
  await waitFor(() => expect(mocks.recover).toHaveBeenCalledExactlyOnceWith('PHP-8.4', null));
  expect(mocks.install).not.toHaveBeenCalled();
});

it('blocks installation during another service operation', async () => {
  setup(true);
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
  expect(mocks.install).not.toHaveBeenCalled();
});

it('reports check failures without claiming the module is current', async () => {
  mocks.check.mockRejectedValue(new Error('err.phpCatalog'));
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  expect(await screen.findByText('The official PHP catalog is invalid')).toBeInTheDocument();
  expect(screen.queryByText('Up to date')).not.toBeInTheDocument();
});

it('reports lookup failures beside the affected module with the original error details', async () => {
  mocks.check.mockResolvedValue(
    ['PHP-8.4', 'PHP-8.3'].map((name) => ({
      ...update,
      name,
      available: null,
      error: 'err.phpNetwork',
      errorParams: { detail: 'Connection timed out' },
    })),
  );
  const { container } = setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  const message = await screen.findByText(t('err.phpNetwork', { detail: 'Connection timed out' }));
  expect(message.closest('.module-update-action')).not.toBeNull();
  expect(screen.getAllByText(t('err.phpNetwork', { detail: 'Connection timed out' }))).toHaveLength(1);
  expect(container.querySelectorAll('.module-update-action')).toHaveLength(1);
});

it('refreshes the stopped module status and refreshes again after a failed installation', async () => {
  let rejectInstall!: (error: Error) => void;
  mocks.install.mockReturnValue(
    new Promise<void>((_resolve, reject) => {
      rejectInstall = reject;
    }),
  );
  setup();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
  await waitFor(() => expect(mocks.install).toHaveBeenCalledOnce());
  const progress = mocks.install.mock.calls[0][3];
  act(() => progress({ phase: 'backup' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(screen.getByRole('progressbar')).toBeInTheDocument();
  const params = { cause: 'err.ioFailed', detail: 'File is locked' };
  await act(async () => rejectInstall(Object.assign(new Error('err.updateFailed'), { params })));
  await waitFor(() => expect(onBusy).toHaveBeenLastCalledWith(false));
  expect(refresh).toHaveBeenCalledTimes(2);
  act(() => progress({ phase: 'install' }));
  expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  expect(screen.getByText(t('err.updateFailed', { cause: t('err.ioFailed', params) }))).toBeInTheDocument();
});

it.each(['list', 'cards'] as const)(
  'updates modules concurrently with independent progress and immediate versions in %s',
  async (layout) => {
    const finish = new Map<string, (version: string) => void>();
    const listeners = new Map<string, (progress: ModuleUpdateProgress) => void>();
    mocks.install.mockImplementation(
      (
        name: string,
        _expected: string,
        _path: string | null,
        onProgress: (progress: ModuleUpdateProgress) => void,
      ) => {
        listeners.set(name, onProgress);
        return new Promise<string>((resolve) => finish.set(name, resolve));
      },
    );
    mocks.check.mockResolvedValue([update, otherUpdate]);
    let finishRefresh!: (value: boolean) => void;
    refresh.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finishRefresh = resolve;
      }),
    );
    setup(false, serviceViews(layout));
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await screen.findAllByRole('button', { name: 'Update' });
    const rows = [update, otherUpdate].map(
      ({ name }) =>
        screen.getByText(name).closest(layout === 'list' ? '.service-row' : '.service-card') as HTMLElement,
    );
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Update' }));
    expect(within(rows[1]).getByRole('button', { name: 'Update' })).toBeEnabled();
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(mocks.install).toHaveBeenCalledTimes(2));
    const progress = (name: string, data: ModuleUpdateProgress) => act(() => listeners.get(name)?.(data));
    progress('PHP-8.4', { phase: 'download', received: 250, total: 1000 });
    progress('PHP-8.3', { phase: 'download' });
    expect(within(rows[0]).getByText('Downloading and validating archive…')).toBeInTheDocument();
    expect(within(rows[0]).getByRole('progressbar')).toHaveAttribute('value', '250');
    expect(within(rows[0]).getByRole('progressbar')).toHaveAttribute('max', '1000');
    expect(within(rows[1]).getByRole('progressbar')).not.toHaveAttribute('value');
    progress('PHP-8.3', { phase: 'stopping' });
    expect(within(rows[1]).getByText('Stopping module…')).toBeInTheDocument();
    expect(rows.every((row) => row.getAttribute('aria-busy') === 'true')).toBe(true);
    await act(async () => finish.get('PHP-8.3')?.('8.3.21'));
    expect(within(rows[1]).getByText(/8\.3\.21/)).toBeInTheDocument();
    expect(within(rows[1]).queryByText(/8\.3\.20/)).not.toBeInTheDocument();
    expect(within(rows[1]).getByText('PHP-8.3 updated and verified')).toBeInTheDocument();
    expect(rows[1]).toHaveAttribute('aria-busy', 'false');
    expect(within(rows[1]).queryByRole('progressbar')).not.toBeInTheDocument();
    expect(within(rows[0]).getByText('Downloading and validating archive…')).toBeInTheDocument();
    expect(onBusy.mock.calls).toEqual([[true]]);
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeDisabled();
    progress('PHP-8.4', { phase: 'install' });
    expect(within(rows[0]).getByRole('progressbar', { name: 'Replacing module files…' })).not.toHaveAttribute(
      'value',
    );
    await act(async () => finish.get('PHP-8.4')?.('8.4.10'));
    expect(within(rows[0]).getByText(/8\.4\.10/)).toBeInTheDocument();
    expect(within(rows[1]).getByText(/8\.3\.21/)).toBeInTheDocument();
    expect(onBusy.mock.calls).toEqual([[true], [false]]);
    expect(screen.getAllByText(/updated and verified/)).toHaveLength(2);
    expect(mocks.check).toHaveBeenCalledOnce();
    // Service props still contain the panel API's cached versions.
    mocks.check.mockResolvedValue([
      { ...update, installed: '8.4.10', available: null },
      { ...otherUpdate, installed: '8.3.21', available: null },
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    await waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(2));
    expect(within(rows[0]).getByText(/8\.4\.10/)).toBeInTheDocument();
    expect(within(rows[1]).getByText(/8\.3\.21/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
    await act(async () => finishRefresh(true));
    fireEvent.click(screen.getByRole('button', { name: 'Reset path' }));
    expect(within(rows[0]).getByText(/8\.4\.9/)).toBeInTheDocument();
  },
);

it('keeps a failed module recoverable without disturbing another update', async () => {
  let rejectFirst!: (error: Error) => void;
  let finishSecond!: (version: string) => void;
  mocks.install.mockImplementation(
    (name: string) =>
      new Promise<string>((resolve, reject) => {
        if (name === update.name) rejectFirst = reject;
        else finishSecond = resolve;
      }),
  );
  mocks.check.mockResolvedValue([update, otherUpdate]);
  setup(false, serviceViews('list'));
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  for (const button of await screen.findAllByRole('button', { name: 'Update' })) fireEvent.click(button);
  await act(async () => rejectFirst(new Error('err.updateRollback')));
  expect(screen.getByRole('button', { name: 'Recover module' })).toBeEnabled();
  expect(screen.getByText('Preparing update…')).toBeInTheDocument();
  expect(onBusy).toHaveBeenCalledExactlyOnceWith(true);
  fireEvent.click(screen.getByRole('button', { name: 'Recover module' }));
  await waitFor(() => expect(mocks.recover).toHaveBeenCalledExactlyOnceWith('PHP-8.4', null));
  expect(await screen.findByText('PHP-8.4 recovered')).toBeInTheDocument();
  expect(screen.getByText('Preparing update…')).toBeInTheDocument();
  expect(onBusy).toHaveBeenCalledExactlyOnceWith(true);
  await act(async () => finishSecond('8.3.21'));
  expect(screen.getByText('PHP-8.3 updated and verified')).toBeInTheDocument();
  expect(screen.getByText('PHP-8.4 recovered')).toBeInTheDocument();
  expect(onBusy.mock.calls).toEqual([[true], [false]]);
});

it.each(['Apache', 'Nginx', 'Caddy'])(
  'installs %s using its opaque release identity instead of the display version',
  async (name) => {
    mocks.check.mockResolvedValue([
      { ...update, name, available: '2.4.69 (261002, VS18)', expected: 'asset:sha256' },
    ]);
    mocks.install.mockResolvedValue('2.4.69');
    setup(
      false,
      <>
        <ModuleUpdateToolbar />
        <ModuleUpdateAction name={name} />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    await waitFor(() =>
      expect(mocks.install).toHaveBeenCalledExactlyOnceWith(
        name,
        'asset:sha256',
        null,
        expect.any(Function),
        undefined,
      ),
    );
    expect(
      await screen.findByText(`${name} updated and verified${name === 'Caddy' ? ' (2.4.69)' : ''}`),
    ).toBeInTheDocument();
  },
);

it('keeps web server updates serial while independent PHP updates remain available', async () => {
  let finish!: (version: string) => void;
  mocks.install.mockReturnValue(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  mocks.check.mockResolvedValue(['Apache', 'Nginx', 'PHP-8.4'].map((name) => ({ ...update, name })));
  setup(
    false,
    <>
      <ModuleUpdateToolbar />
      {['Apache', 'Nginx', 'PHP-8.4'].map((name) => (
        <div key={name} data-testid={name}>
          <ModuleUpdateAction name={name} />
        </div>
      ))}
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await screen.findAllByRole('button', { name: 'Update' });
  fireEvent.click(within(screen.getByTestId('Apache')).getByRole('button', { name: 'Update' }));
  expect(within(screen.getByTestId('Nginx')).getByRole('button', { name: 'Update' })).toBeDisabled();
  expect(within(screen.getByTestId('PHP-8.4')).getByRole('button', { name: 'Update' })).toBeEnabled();
  await act(async () => finish('2.4.69'));
  expect(within(screen.getByTestId('Nginx')).getByRole('button', { name: 'Update' })).toBeEnabled();
});

it('shows source failures independently and keeps recovery available when a source is offline', async () => {
  mocks.check.mockResolvedValue([
    {
      ...update,
      name: 'Apache',
      available: null,
      expected: null,
      error: 'err.updateNetwork',
      errorParams: { detail: 'Offline' },
      recovery: true,
    },
    { ...update, name: 'Nginx' },
  ]);
  setup(
    false,
    <>
      <ModuleUpdateToolbar />
      <ModuleUpdateAction name="Apache" />
      <ModuleUpdateAction name="Nginx" />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  expect(await screen.findByRole('button', { name: 'Recover module' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Recover module' }));
  await waitFor(() => expect(mocks.recover).toHaveBeenCalledExactlyOnceWith('Apache', null));
});

it('distinguishes startup caching from an explicit release check', async () => {
  localStorage.setItem('ospanel.checkServiceUpdates', '1');
  mocks.desktop.mockReturnValue(true);
  setup();
  await waitFor(() => expect(mocks.check).toHaveBeenCalledWith(false));
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await waitFor(() => expect(mocks.check).toHaveBeenLastCalledWith(true));
});

it('shows a verified Caddy patch correction and records the actual installed version', async () => {
  let finish!: (version: string) => void;
  mocks.check.mockResolvedValue([
    { ...update, name: 'Caddy', installed: '2.10.2', available: '2.11.1', expected: 'verified-asset-hash' },
  ]);
  mocks.install.mockReturnValue(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  setup(
    false,
    <>
      <ModuleUpdateToolbar />
      <ModuleUpdateAction name="Caddy" />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
  const progress = mocks.install.mock.calls[0][3];
  act(() => progress({ phase: 'preparing', actualVersion: '2.11.2', declaredVersion: '2.11.1' }));
  expect(screen.getByText(/Archive label: 2\.11\.1; verified binary version: 2\.11\.2/)).toBeInTheDocument();
  await act(async () => finish('2.11.2'));
  expect(await screen.findByText('Caddy updated and verified (2.11.2)')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Update' })).not.toBeInTheDocument();
});
