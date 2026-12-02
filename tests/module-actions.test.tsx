import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Activity } from 'lucide-react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Services } from '../src/components/pages/Services';
import { type Service, serviceMenuEntries } from '../src/components/shared';
import { ServiceCard } from '../src/components/widgets/ServiceCard';
import { embeddedDict, I18nContext, makeTranslator } from '../src/i18n';
import { openInBrowser, openModule } from '../src/ospanel';

vi.mock('../src/ospanel', async (original) => ({
  ...(await original<typeof import('../src/ospanel')>()),
  openInBrowser: vi.fn().mockResolvedValue(undefined),
  openModule: vi.fn().mockResolvedValue(undefined),
}));

const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const i18n = { lang: 'en', t };
const english = 'https://module.example/en/';
const russian = 'https://module.example/ru/';
const service: Service = {
  name: 'Example',
  version: '1.0',
  port: ':8080',
  status: 'running',
  kind: 'module',
  detail: 'svc.detail.module',
  icon: Activity,
};
const renderWithI18n = (element: React.ReactNode) =>
  render(<I18nContext.Provider value={{ ...i18n, plural: (key) => key }}>{element}</I18nContext.Provider>);

afterEach(() => {
  cleanup();
  vi.mocked(openInBrowser).mockClear();
  vi.mocked(openModule).mockReset().mockResolvedValue(undefined);
});

describe('stock module shortcuts', () => {
  it.each(['running', 'stopped', 'unknown'] as const)(
    'always offers console and Explorer for %s modules',
    (status) => {
      const entries = serviceMenuEntries({ ...service, status }, vi.fn(), i18n, vi.fn());
      expect(entries.map((entry) => entry.label)).toEqual(
        expect.arrayContaining(['Open in console', 'Open in Explorer']),
      );
      expect(entries[0].separatorBefore).toBeFalsy();
      expect(entries.some((entry) => entry.label === t('services.documentation'))).toBe(false);
      expect(entries.some((entry) => entry.label === 'Open in browser')).toBe(false);
      expect(entries.some((entry) => entry.label === 'Launch Shell')).toBe(false);
    },
  );

  it.each([
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ])('uses API capabilities for browser=%s and shell=%s', (browser, shell) => {
    const entries = serviceMenuEntries(
      { ...service, moduleActions: { browser, shell } },
      vi.fn(),
      i18n,
      vi.fn(),
    );
    expect(entries.some((entry) => entry.label === 'Open in browser')).toBe(browser);
    expect(entries.some((entry) => entry.label === 'Launch Shell')).toBe(shell);
  });

  it('blocks shortcuts during panel restarts and updates', () => {
    const entries = serviceMenuEntries(
      { ...service, moduleActions: { browser: true, shell: true } },
      vi.fn(),
      i18n,
      vi.fn(),
      true,
    );
    for (const entry of entries.filter((entry) =>
      ['Open in browser', 'Launch Shell', 'Open in console', 'Open in Explorer'].includes(entry.label),
    )) {
      expect(entry.disabled).toBe(true);
      entry.onSelect?.();
    }
    expect(openModule).not.toHaveBeenCalled();
  });

  it('translates command errors into a notification', async () => {
    vi.mocked(openModule).mockRejectedValueOnce(new Error('err.serviceNotFound'));
    const notify = vi.fn();
    serviceMenuEntries(service, vi.fn(), i18n, notify)
      .find((entry) => entry.label === 'Open in console')
      ?.onSelect?.();
    await waitFor(() => expect(notify).toHaveBeenCalledWith(t('err.serviceNotFound')));
  });

  it.each([
    ['ru', russian, english, russian],
    ['uk', russian, english, russian],
    ['be', russian, english, russian],
    ['ru-RU', russian, english, russian],
    ['ru', null, english, english],
    ['uk', null, english, english],
    ['be', null, english, english],
    ['en', russian, english, english],
    ['es', russian, english, english],
    ['es', russian, null, null],
    ['ru', null, null, null],
  ] as const)('selects the documentation URL for %s (%s, %s)', (lang, russian, english, expected) => {
    const entries = serviceMenuEntries(
      { ...service, status: 'unknown', moduleDocs: { english, russian } },
      vi.fn(),
      { lang, t },
      vi.fn(),
      true,
    );
    if (expected === null) {
      expect(entries[0]).toMatchObject({ label: 'Open in console', separatorBefore: false });
      expect(openInBrowser).not.toHaveBeenCalled();
      return;
    }

    expect(entries[0].label).toBe(t('services.documentation'));
    expect(entries[0].disabled).toBeFalsy();
    expect(entries[1]).toMatchObject({ label: 'Open in console', separatorBefore: true });
    entries[0].onSelect?.();
    expect(openInBrowser).toHaveBeenCalledWith(expected);
  });

  it('opens the console from an overview card', async () => {
    renderWithI18n(<ServiceCard service={service} onToggle={vi.fn()} onAction={vi.fn()} notify={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: t('common.actions') }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open in console' }));
    await waitFor(() => expect(openModule).toHaveBeenCalledWith('Example', 'console'));
  });

  it('opens the in-app inbox from either capture module heading', () => {
    const openMail = vi.fn();
    renderWithI18n(
      <Services
        services={['Mailpit', 'smtp4dev', 'Example'].map((name) => ({ ...service, name, kind: 'mail' }))}
        onOpenMail={openMail}
        onToggle={vi.fn()}
        onAction={vi.fn()}
        notify={vi.fn()}
        onSync={vi.fn().mockResolvedValue(true)}
        onRestartAll={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Mailpit' }));
    fireEvent.click(screen.getByRole('button', { name: 'smtp4dev' }));
    expect(openMail).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Example' })).not.toBeInTheDocument();
  });

  it('opens documentation, browser, Shell and Explorer from the modules page', async () => {
    renderWithI18n(
      <Services
        services={[
          { ...service, moduleActions: { browser: true, shell: true }, moduleDocs: { english, russian } },
        ]}
        onToggle={vi.fn()}
        onAction={vi.fn()}
        notify={vi.fn()}
        onSync={vi.fn().mockResolvedValue(true)}
        onRestartAll={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: t('common.actions') }));
    const documentation = screen.getByRole('menuitem', { name: t('services.documentation') });
    expect(screen.getByRole('menu').firstElementChild).toBe(documentation);
    expect(documentation.nextElementSibling).toHaveClass('row-menu-separator');
    fireEvent.click(documentation);
    expect(openInBrowser).toHaveBeenCalledWith(english);

    for (const [label, action] of [
      ['Open in browser', 'browser'],
      ['Launch Shell', 'shell'],
      ['Open in Explorer', 'explorer'],
    ]) {
      fireEvent.click(screen.getByRole('button', { name: t('common.actions') }));
      fireEvent.click(screen.getByRole('menuitem', { name: label }));
      await waitFor(() => expect(openModule).toHaveBeenLastCalledWith('Example', action));
    }
  });
});
