import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Activity } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhpComponentsDialog } from '../src/components/dialogs/PhpComponentsDialog';
import { Services, serviceRowId } from '../src/components/pages/Services';
import type { Service } from '../src/components/shared';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import {
  checkPhpComponentUpdate,
  getConsolePhp,
  listPhpComponents,
  setConsolePhp,
  updatePhpComponent,
} from '../src/ospanel';

vi.mock('../src/ospanel', async (original) => ({
  ...(await original<typeof import('../src/ospanel')>()),
  checkPhpComponentUpdate: vi.fn(),
  getConsolePhp: vi.fn(),
  listPhpComponents: vi.fn(),
  setConsolePhp: vi.fn(),
  updatePhpComponent: vi.fn(),
}));

const service: Service = {
  name: 'Apache',
  version: '2.4',
  port: ':80',
  status: 'running',
  detail: 'svc.detail.web',
  kind: 'web',
  icon: Activity,
};
const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));

// jsdom does not implement native modal methods.
if (!HTMLDialogElement.prototype.showModal) {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
  });
}

const servicesView = (props: React.ComponentProps<typeof Services>) => (
  <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
    <Services {...props} />
  </I18nContext.Provider>
);

const renderServices = (overrides: Partial<React.ComponentProps<typeof Services>> = {}) => {
  const props: React.ComponentProps<typeof Services> = {
    services: [service],
    onToggle: vi.fn(),
    onAction: vi.fn(),
    notify: vi.fn(),
    onSync: vi.fn().mockResolvedValue(true),
    onRestartAll: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  return {
    ...render(servicesView(props)),
    props,
  };
};

afterEach(() => cleanup());

describe('Module connection', () => {
  it('copies the address and Laravel variables from the current connection snapshot', async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const current: Service = {
        ...service,
        name: 'MySQL-8.4',
        kind: 'database',
        profile: 'default',
        connection: { host: 'MySQL-8.4', port: 3307 },
      };
      const { props, rerender } = renderServices({ services: [current] });
      const name = 'Connection · MySQL-8.4';
      fireEvent.click(screen.getByRole('button', { name }));
      const panel = within(screen.getByRole('dialog', { name }));
      expect(panel.queryByText('default')).not.toBeInTheDocument();
      fireEvent.click(panel.getByRole('button', { name: 'Copy address' }));
      expect(writeText).toHaveBeenLastCalledWith('mysql://MySQL-8.4:3307');
      await waitFor(() => expect(panel.getByRole('status')).toHaveTextContent('Address copied'));

      const updated = { ...current, profile: 'custom', connection: { host: 'MySQL-8.4', port: 3310 } };
      rerender(servicesView({ ...props, services: [updated] }));
      fireEvent.click(panel.getByRole('button', { name: 'Copy .env' }));
      expect(writeText).toHaveBeenLastCalledWith(
        'DB_CONNECTION=mysql\nDB_HOST=MySQL-8.4\nDB_PORT=3310\nDB_USERNAME=root\nDB_PASSWORD=',
      );
      await waitFor(() => expect(panel.getByRole('status')).toHaveTextContent('.env copied'));
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('shows only address copying for a generic endpoint and hides the action without one', () => {
    const custom: Service = { ...service, name: 'Example', connection: { host: 'Example', port: 4040 } };
    renderServices({ services: [service, custom] });
    expect(screen.queryByRole('button', { name: 'Connection · Apache' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Connection · Example' }));
    const panel = within(screen.getByRole('dialog', { name: 'Connection · Example' }));
    expect(panel.getByText('Example:4040')).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Copy address' })).toBeVisible();
    expect(panel.queryByRole('button', { name: 'Copy .env' })).not.toBeInTheDocument();
  });
});

describe('Removed modules', () => {
  it('starts collapsed and counts the modules shown in the archive as the list changes', () => {
    const nginx = { name: 'Nginx', backupId: 'example-nginx' };
    const bind = { name: 'Bind', backupId: 'example-bind' };
    const php = { name: 'PHP-8.5', backupId: 'example-php' };
    const onRestoreModule = vi.fn().mockResolvedValue(true);
    const { props, rerender } = renderServices({
      removedModules: [nginx, bind, php],
      installablePhpModules: [php.name],
      onRestoreModule,
    });
    const toggle = screen.getByRole('button', { name: `${t('services.removedTitle')} 2`, expanded: false });
    expect(screen.queryByRole('heading', { name: nginx.name })).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const archive = within(toggle.parentElement as HTMLElement);
    expect(archive.getByRole('heading', { name: nginx.name })).toBeVisible();
    expect(archive.getByRole('heading', { name: bind.name })).toBeVisible();
    expect(archive.queryByRole('heading', { name: php.name })).not.toBeInTheDocument();

    rerender(servicesView({ ...props, removedModules: [bind, php] }));
    expect(toggle).toHaveAccessibleName(`${t('services.removedTitle')} 1`);
    expect(archive.getByRole('heading', { name: bind.name })).toBeVisible();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(archive.queryByRole('heading', { name: bind.name })).not.toBeInTheDocument();
  });
});

describe('Services async actions', () => {
  it('opens PHP settings from the profile name without duplicating the action in the menu', () => {
    const onProfiles = vi.fn();
    const php: Service = {
      ...service,
      name: 'PHP-8.4',
      kind: 'runtime',
      status: 'stopped',
      profile: 'default',
    };
    renderServices({ services: [php], onProfiles, panelOnline: false });
    fireEvent.click(
      screen.getByRole('button', { name: t('profiles.open', { name: php.name, profile: 'default' }) }),
    );
    expect(onProfiles).toHaveBeenCalledWith(php);
    fireEvent.click(screen.getByRole('button', { name: t('common.actions') }));
    expect(screen.queryByRole('menuitem', { name: /settings and extensions/i })).not.toBeInTheDocument();
  });

  it('places PHP components immediately after the restart separator', () => {
    const onComponents = vi.fn();
    renderServices({ services: [{ ...service, name: 'PHP-8.5', kind: 'runtime' }], onComponents });

    fireEvent.click(screen.getByRole('button', { name: t('common.actions') }));
    const restart = screen.getByRole('menuitem', { name: t('common.restart') });
    const components = screen.getByRole('menuitem', { name: t('phpComponents.menu') });
    expect(restart.nextElementSibling).toHaveClass('row-menu-separator');
    expect(restart.nextElementSibling?.nextElementSibling).toBe(components);
    fireEvent.click(components);
    expect(onComponents).toHaveBeenCalledWith('PHP-8.5');
  });

  it('sets and clears console PHP from its module menu with OSPanel stopped', async () => {
    const php: Service = { ...service, name: 'PHP-8.5', kind: 'runtime', status: 'stopped' };
    const clear = { configured: false, selected: null, active: null, conflict: null };
    const selected = { configured: true, selected: php.name, active: php.name, conflict: null };
    vi.mocked(getConsolePhp)
      .mockResolvedValueOnce(clear)
      .mockResolvedValueOnce(selected)
      .mockResolvedValue(clear);
    vi.mocked(setConsolePhp).mockResolvedValueOnce(selected).mockResolvedValueOnce(clear);
    renderServices({ services: [service, php], consolePhpEnabled: true, panelOnline: false });
    const rowMenu = (name: string) =>
      within(document.getElementById(serviceRowId(name)) as HTMLElement).getByRole('button', {
        name: t('common.actions'),
      });

    fireEvent.click(rowMenu(service.name));
    expect(screen.queryByRole('menuitem', { name: t('consolePhp.select') })).not.toBeInTheDocument();
    fireEvent.click(rowMenu(php.name));
    const choose = screen.getByRole('menuitem', { name: t('consolePhp.select') });
    expect(choose.previousElementSibling).toHaveClass('row-menu-separator');
    expect(choose.nextElementSibling).toHaveClass('row-menu-separator');
    expect(choose.nextElementSibling?.nextElementSibling).toBe(
      within(choose.closest('[role="menu"]') as HTMLElement).getByRole('menuitem', {
        name: t('services.open.console'),
      }),
    );
    fireEvent.click(choose);
    expect(setConsolePhp).toHaveBeenLastCalledWith(php.name);
    expect(await screen.findByText(t('consolePhp.title'))).toBeVisible();
    fireEvent.click(rowMenu(php.name));
    fireEvent.click(screen.getByRole('menuitem', { name: t('consolePhp.clear') }));
    expect(setConsolePhp).toHaveBeenLastCalledWith(null);
    await waitFor(() => expect(screen.queryByText(t('consolePhp.title'))).not.toBeInTheDocument());
  });

  it('opens profiles from the active name and refreshes the label with the module snapshot', () => {
    const onProfiles = vi.fn();
    const current = { ...service, profile: 'default' };
    const { props, rerender } = renderServices({ services: [current], onProfiles });
    const button = screen.getByRole('button', {
      name: t('profiles.open', { name: current.name, profile: current.profile }),
    });
    expect(button).toHaveTextContent('default');
    fireEvent.click(button);
    expect(onProfiles).toHaveBeenCalledWith(current);
    const updated = { ...current, profile: 'development+debug' };
    rerender(servicesView({ ...props, services: [updated] }));
    const next = screen.getByRole('button', {
      name: t('profiles.open', { name: updated.name, profile: updated.profile }),
    });
    expect(next).toHaveTextContent(updated.profile);
    expect(next).toHaveAttribute(
      'title',
      t('profiles.open', { name: updated.name, profile: updated.profile }),
    );
  });

  it('does not invent a default profile when the snapshot has no profile data', () => {
    renderServices({ onProfiles: vi.fn() });
    const button = screen.getByRole('button', {
      name: t('profiles.open', { name: service.name, profile: t('common.unknown') }),
    });
    expect(button).toHaveTextContent(t('common.unknown'));
    expect(button).not.toHaveTextContent('default');
  });

  it('waits for sync before showing the success toast', async () => {
    let resolveSync!: (success: boolean) => void;
    const onSync = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSync = resolve;
        }),
    );
    const notify = vi.fn();
    renderServices({ onSync, notify });

    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(onSync).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();

    await act(async () => resolveSync(true));
    expect(notify).toHaveBeenCalledWith('Module list refreshed');
  });

  it('runs the bulk restart callback once and disables it while pending', async () => {
    let resolveRestart!: () => void;
    const onRestartAll = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRestart = resolve;
        }),
    );
    renderServices({ onRestartAll });

    const button = screen.getByRole('button', { name: 'Restart all' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onRestartAll).toHaveBeenCalledOnce();
    expect(button).toBeDisabled();

    await act(async () => resolveRestart());
    await waitFor(() => expect(button).not.toBeDisabled());
  });
});

describe('PHP component updates', () => {
  it('enables updates only for a newer verified version and disables the action after installation', async () => {
    vi.mocked(listPhpComponents).mockResolvedValueOnce({
      profile: 'default',
      running: false,
      items: [
        { id: 'composer', version: '2.9.4', present: true },
        { id: 'imagick', version: '3.8.1', present: true },
      ],
    });
    let resolveComposer!: (version: string | null) => void;
    vi.mocked(checkPhpComponentUpdate).mockImplementation((_, id) =>
      id === 'composer'
        ? new Promise((resolve) => {
            resolveComposer = resolve;
          })
        : Promise.resolve(null),
    );
    vi.mocked(updatePhpComponent).mockResolvedValueOnce('2.9.5');
    render(
      <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
        <PhpComponentsDialog name="PHP-8.5" onClose={vi.fn()} />
      </I18nContext.Provider>,
    );

    const composer = await screen.findByRole('button', { name: 'Update Composer' });
    expect(composer).toBeDisabled();
    expect(screen.getByText(t('common.checking'))).toBeVisible();
    expect(screen.getByRole('button', { name: 'Update Imagick' })).toBeDisabled();
    expect(screen.getByText(t('updates.current'))).toBeVisible();

    await act(async () => resolveComposer('2.9.5'));
    expect(composer).toBeEnabled();
    expect(composer).toHaveClass('primary-button', 'btn-primary');
    fireEvent.click(composer);
    await screen.findByText('Composer updated to 2.9.5.');
    expect(updatePhpComponent).toHaveBeenCalledWith(
      'PHP-8.5',
      'composer',
      'default',
      expect.any(Function),
      false,
    );
    expect(composer).toBeDisabled();
  });

  it.each([
    ['apcu', 'APCu', '5.1.27', '5.1.28'],
    ['pcov', 'PCOV', '1.0.11', '1.0.12'],
  ] as const)('offers the %s update on a stopped PHP module', async (id, name, installed, available) => {
    vi.mocked(listPhpComponents).mockResolvedValueOnce({
      profile: 'default',
      running: false,
      items: [{ id, version: installed, present: true }],
    });
    vi.mocked(checkPhpComponentUpdate).mockResolvedValueOnce(available);
    vi.mocked(updatePhpComponent).mockResolvedValueOnce(available);
    render(
      <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
        <PhpComponentsDialog name="PHP-8.3" onClose={vi.fn()} />
      </I18nContext.Provider>,
    );

    await screen.findByText(t('updates.available', { version: available }));
    const button = screen.getByRole('button', { name: `Update ${name}` });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await screen.findByText(t('phpComponents.updated', { name, version: available }));
    expect(updatePhpComponent).toHaveBeenLastCalledWith(
      'PHP-8.3',
      id,
      'default',
      expect.any(Function),
      false,
    );
    expect(button).toBeDisabled();
  });

  it('offers an extension update on a running PHP module and displays the restart phase', async () => {
    vi.mocked(listPhpComponents).mockResolvedValueOnce({
      profile: 'default',
      running: true,
      items: [{ id: 'xdebug', version: '3.5.0', present: true }],
    });
    vi.mocked(checkPhpComponentUpdate).mockResolvedValueOnce('3.5.3');
    let finish!: (version: string) => void;
    vi.mocked(updatePhpComponent).mockImplementationOnce(
      (_, __, ___, progress) =>
        new Promise((resolve) => {
          progress({ phase: 'stopping' });
          finish = resolve;
        }),
    );
    const onUpdateFinished = vi.fn();
    render(
      <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
        <PhpComponentsDialog name="PHP-8.2" onClose={vi.fn()} onUpdateFinished={onUpdateFinished} />
      </I18nContext.Provider>,
    );

    await screen.findByText(t('updates.available', { version: '3.5.3' }));
    const button = screen.getByRole('button', { name: 'Update Xdebug' });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(screen.getByRole('status')).toHaveTextContent(t('updates.phase.stopping'));
    const progress = vi.mocked(updatePhpComponent).mock.lastCall?.[3];
    act(() => progress?.({ phase: 'starting' }));
    expect(screen.getByRole('status')).toHaveTextContent(t('phpComponents.starting'));
    await act(async () => finish('3.5.3'));
    expect(onUpdateFinished).toHaveBeenCalledOnce();
    expect(button).toBeDisabled();
  });

  it.each(['PHP-7.4', 'PHP-8.3', 'PHP-8.6'])(
    'installs missing components with compatible builds on %s',
    async (module) => {
      vi.mocked(listPhpComponents).mockResolvedValueOnce({
        profile: 'default',
        running: false,
        items: [
          { id: 'apcu', version: null, present: false },
          { id: 'xdebug', version: null, present: false },
        ],
      });
      vi.mocked(checkPhpComponentUpdate).mockImplementation(async (_, id) =>
        id === 'apcu' ? '5.1.28' : null,
      );
      vi.mocked(updatePhpComponent).mockResolvedValueOnce('5.1.28');
      render(
        <I18nContext.Provider value={{ lang: 'en', t, plural: (key) => key }}>
          <PhpComponentsDialog name={module} onClose={vi.fn()} />
        </I18nContext.Provider>,
      );

      await screen.findByText(t('phpComponents.available', { version: '5.1.28' }));
      expect(screen.getByRole('button', { name: 'Install Xdebug' })).toBeDisabled();
      expect(screen.getByText(t('phpComponents.noBuild'))).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Install APCu' }));
      await screen.findByText(t('phpComponents.installed', { name: 'APCu', version: '5.1.28' }));
      expect(updatePhpComponent).toHaveBeenLastCalledWith(
        module,
        'apcu',
        'default',
        expect.any(Function),
        true,
      );
      expect(screen.getByRole('button', { name: 'Update APCu' })).toBeDisabled();
      expect(screen.getByText(t('phpComponents.enableHint'))).toBeVisible();
    },
  );
});
