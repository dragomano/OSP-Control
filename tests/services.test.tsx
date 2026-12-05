import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Activity } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Services } from '../src/components/pages/Services';
import type { Service } from '../src/components/shared';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';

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

describe('Services async actions', () => {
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
