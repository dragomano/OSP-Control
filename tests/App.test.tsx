import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App, { documentationUrlFor } from '../src/App';
import { APP_NAME } from '../src/brand';
import { EMBEDDED_LANGS, embeddedDict, langDisplayName } from '../src/i18n';
import type { OsPanelSnapshot } from '../src/ospanel';
import * as ospanel from '../src/ospanel';
import { CODE_FONT_KEY, GITHUB_STAR_DISMISSED_KEY, WINDOW_BACKDROP_KEY } from '../src/settingsStorage';
import { codeFontStack } from '../src/theme';
import { selectOption } from './selectOption';

// discoverOsPanel is mocked file-wide but delegates to the real adapter: the browser
// branch serves demo data on its own, and only the failure test overrides the result.
const ospanelMocks = vi.hoisted(() => {
  const state: { real?: () => Promise<OsPanelSnapshot> } = {};
  return {
    state,
    renameProject: vi.fn(),
    isDesktopApp: vi.fn(() => false),
    openDocumentation: vi.fn().mockResolvedValue(true),
    discoverOsPanel: vi.fn((): Promise<OsPanelSnapshot> => {
      const real = state.real;
      if (!real) return Promise.reject(new Error('ospanel adapter is not loaded yet'));
      return real();
    }),
  };
});

vi.mock('../src/ospanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ospanel')>();
  ospanelMocks.state.real = actual.discoverOsPanel;
  return {
    ...actual,
    discoverOsPanel: ospanelMocks.discoverOsPanel,
    isDesktopApp: ospanelMocks.isDesktopApp,
    openDocumentation: ospanelMocks.openDocumentation,
    renameProject: ospanelMocks.renameProject,
  };
});

describe('desktop documentation', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ospanel.lang', 'en');
    localStorage.setItem('ospanel.path', 'C:\\Example\\OSPanel');
    ospanelMocks.isDesktopApp.mockReturnValue(true);
    vi.spyOn(Math, 'random').mockReturnValue(0.85);
  });

  afterEach(() => {
    cleanup();
    ospanelMocks.isDesktopApp.mockReturnValue(false);
    vi.restoreAllMocks();
  });

  it.each([
    ['6.4.6', 'v6.4.6'],
    [null, 'Version unknown'],
  ])('formats the label for %s and passes the raw version to help', async (version, label) => {
    const discovery = await ospanelMocks.state.real?.();
    if (!discovery) throw new Error('Demo snapshot unavailable');
    ospanelMocks.discoverOsPanel.mockResolvedValueOnce({ ...discovery, version });
    render(<App />);
    expect(await screen.findByText(label, { selector: '.workspace-switcher span' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'OSPanel documentation' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open documentation' }));

    expect(ospanelMocks.openDocumentation).toHaveBeenNthCalledWith(
      1,
      'en',
      'OSPanel documentation',
      version,
      undefined,
    );
    expect(ospanelMocks.openDocumentation).toHaveBeenNthCalledWith(
      2,
      'en',
      'OSPanel documentation',
      version,
      'xdebug',
    );
  });

  it('opens module and add-on documentation using their configured URLs', async () => {
    const openInBrowser = vi.spyOn(ospanel, 'openInBrowser').mockResolvedValue(undefined);
    const addonUrl = 'https://addon.example/help/';
    vi.spyOn(ospanel, 'getAddons').mockResolvedValue({
      addons: [{ name: 'Example add-on', version: '1.0', docs: { english: addonUrl, russian: null } }],
      nvmAvailable: false,
      installed: [],
      primary: null,
    });
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: 'Modules' }));
    const php = await screen.findByRole('heading', { name: 'PHP' });
    const moduleRow = php.closest<HTMLElement>('.service-row');
    if (!moduleRow) throw new Error('Expected a PHP module row');
    fireEvent.click(within(moduleRow).getByRole('button', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Documentation' }));

    fireEvent.click(screen.getByRole('button', { name: 'Add-ons' }));
    const addonRow = (await screen.findByText('Example add-on')).closest<HTMLElement>('.addon-row');
    if (!addonRow) throw new Error('Expected an add-on row');
    fireEvent.click(within(addonRow).getByRole('button', { name: 'Documentation' }));

    expect(openInBrowser).toHaveBeenNthCalledWith(1, 'https://php.example/manual/en/');
    expect(openInBrowser).toHaveBeenNthCalledWith(2, addonUrl);
    expect(ospanelMocks.openDocumentation).not.toHaveBeenCalled();
  });
});

describe('documentation URLs', () => {
  it('adds language-specific anchors to documentation topics', () => {
    expect(documentationUrlFor('ru', 'installation')).toBe(
      'https://github.com/OSPanel/OpenServerPanel/wiki/Документация#рекомендации-по-установке',
    );
    expect(documentationUrlFor('en', 'installation')).toBe(
      'https://github.com/OSPanel/OpenServerPanel/wiki#installation-recommendations',
    );
    expect(documentationUrlFor('uk', 'xdebug')).toBe(
      'https://github.com/OSPanel/OpenServerPanel/wiki/Документация#как-включить-расширение-xdebug',
    );
  });

  it('keeps the top-level documentation URLs without an anchor', () => {
    expect(documentationUrlFor('be')).toBe('https://github.com/OSPanel/OpenServerPanel/wiki/Документация');
    expect(documentationUrlFor('es')).toBe('https://github.com/OSPanel/OpenServerPanel/wiki');
  });
});

const confirmYes = () => {
  if (!window.confirm) {
    Object.defineProperty(window, 'confirm', { value: () => false, configurable: true, writable: true });
  }
  return vi.spyOn(window, 'confirm').mockReturnValue(true);
};

const projectRow = async (domain: string) => {
  const cell = await screen.findByText(domain, { selector: '.project-settings-link' });
  const row = cell.closest<HTMLElement>('.project-row');
  if (!row) throw new Error(`project row not found: ${domain}`);
  return row;
};

// With no __TAURI_INTERNALS__ in jsdom, most adapter calls use browser demo data.
// Discovery and renaming are partially mocked above to exercise failure and update flows.
describe('App (browser mode: adapter serves mocks)', () => {
  beforeEach(() => {
    localStorage.clear();
    ospanelMocks.discoverOsPanel.mockClear();
    ospanelMocks.renameProject.mockReset();
    // The language is pinned explicitly: otherwise the Russian UI depends on the locale of
    // the machine running the tests (with empty localStorage the app takes it from navigator).
    localStorage.setItem('ospanel.lang', 'ru');
  });

  afterEach(() => cleanup());

  it('renders brand, navigation and status from the mock snapshot', async () => {
    const { version } = await ospanel.discoverOsPanel();
    if (!version) throw new Error('Expected a version in the demo snapshot');
    render(<App />);
    // The brand also appears in the breadcrumbs — take the sidebar element specifically (<strong>).
    expect(screen.getByText(APP_NAME, { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Модули' })).toBeInTheDocument();
    // The snapshot loads asynchronously: the version in the sidebar appears after discoverOsPanel.
    expect(screen.getByText('OSPanel', { selector: 'b' })).toBeInTheDocument();
    expect(await screen.findByText(version)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Открыть папку OSPanel' })).toBeInTheDocument();
  });

  it('shows unread mail outside the inbox and refreshes the badge when a message is opened', async () => {
    const fixture = {
      id: 'fixture',
      subject: 'Preview ready',
      from: 'sender@example.test',
      to: ['reader@example.test'],
      receivedAt: '2026-11-25T07:01:00Z',
    };
    const unread = vi.spyOn(ospanel, 'getMailUnreadCount').mockResolvedValue(1);
    const list = vi.spyOn(ospanel, 'listMail').mockResolvedValue({
      status: 'ready',
      source: 'fixture',
      messages: [fixture],
      total: 1,
      pageSize: 30,
    });
    const read = vi.spyOn(ospanel, 'readMail').mockImplementation(async () => {
      unread.mockResolvedValue(0);
      return { ...fixture, html: '', text: 'Synthetic message', cc: [], bcc: [] };
    });
    try {
      render(<App />);
      const mail = screen.getByRole('button', { name: 'Почта' });
      const badge = within(mail);
      expect(await badge.findByText('1')).toBeVisible();
      expect(mail).toHaveAccessibleDescription('Непрочитанных писем: 1');
      fireEvent.click(mail);
      fireEvent.click(await screen.findByRole('button', { name: /preview ready/i }));
      expect(await screen.findByText('Synthetic message')).toBeVisible();
      await waitFor(() => expect(badge.queryByText('1')).not.toBeInTheDocument());
    } finally {
      unread.mockRestore();
      list.mockRestore();
      read.mockRestore();
    }
  });

  it('opens updates from the brand icon and keeps only the startup toggle in settings', async () => {
    const starTitle = embeddedDict('ru')['githubStar.title'];
    localStorage.setItem('ospanel.checkAppUpdates', '1');
    render(<App />);
    const button = screen.getByRole('button', { name: 'Проверить обновления приложения' });
    expect(button.closest('.brand')).not.toBeNull();
    expect(button).toHaveClass('icon-button');
    expect(button).toHaveAttribute('title', 'Проверить обновления приложения');
    expect(button).toHaveTextContent('');
    fireEvent.click(button);
    expect(await screen.findByRole('dialog', { name: 'Обновление приложения' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
    fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Обновления' }));
    const card = document.querySelector<HTMLElement>('.settings-card');
    expect(card).not.toBeNull();
    if (!card) throw new Error('Settings card not found');
    expect(within(card).queryByText('Обновление приложения')).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Проверить обновления приложения' })).toBeNull();
    const toggle = within(card).getByRole('button', {
      name: 'Проверять обновления приложения при запуске',
    });
    expect(toggle).toHaveClass('large-toggle');
    expect(screen.queryByText(starTitle)).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(localStorage.getItem('ospanel.checkAppUpdates')).toBe('0');
    expect(screen.queryByText(starTitle)).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(localStorage.getItem('ospanel.checkAppUpdates')).toBe('1');
    expect(screen.getByText(starTitle)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Свернуть панель' }));
    expect(button).toBeVisible();
    fireEvent.click(button);
    expect(await screen.findByRole('dialog', { name: 'Обновление приложения' })).toBeVisible();
  });

  it.each([
    ['notifications are disabled', 'ospanel.notify', '0'],
    ['the invitation was dismissed', GITHUB_STAR_DISMISSED_KEY, '1'],
  ])('skips the GitHub invitation when enabling startup checks if %s', async (_reason, key, value) => {
    const t = embeddedDict('ru');
    localStorage.setItem(key, value);
    render(<App />);

    fireEvent.click(screen.getByRole('button', { name: t['nav.settings'] }));
    fireEvent.click(await screen.findByRole('tab', { name: t['settings.navUpdates'] }));
    fireEvent.click(screen.getByRole('button', { name: t['appUpdates.startup'] }));

    expect(localStorage.getItem('ospanel.checkAppUpdates')).toBe('1');
    expect(screen.queryByText(t['githubStar.title'])).not.toBeInTheDocument();
  });

  it.each(['close', 'open'] as const)(
    'remembers the GitHub invitation after the user chooses %s',
    async (action) => {
      const t = embeddedDict('en');
      localStorage.setItem('ospanel.lang', 'en');
      const openTemplates = async () => {
        fireEvent.click(
          within(screen.getByRole('navigation')).getByRole('button', { name: t['nav.projects'] }),
        );
        fireEvent.click(await screen.findByRole('button', { name: t['starter.title'] }));
      };
      const saveNewStarter = async (id: string) => {
        fireEvent.click(await screen.findByRole('button', { name: t['starter.new'] }));
        fireEvent.change(await screen.findByLabelText(t['starter.id']), { target: { value: id } });
        fireEvent.change(screen.getByLabelText(t['common.name']), { target: { value: 'Example starter' } });
        expect(screen.queryByText(t['githubStar.title'])).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: t['common.save'] }));
        const saved = await screen.findByText(t['starter.saved']);
        const toast = saved.closest<HTMLElement>('.toast');
        if (!toast) throw new Error('Template save toast not found');
        fireEvent.click(within(toast).getByRole('button', { name: t['common.close'] }));
      };

      const app = render(<App />);
      await openTemplates();
      await saveNewStarter(`example-${action}-first`);
      const title = await screen.findByText(t['githubStar.title']);
      const notice = title.closest<HTMLElement>('.corner-notice');
      if (!notice) throw new Error('GitHub notice not found');
      expect(within(notice).getByText(t['githubStar.description'])).toBeVisible();
      const link = within(notice).getByRole('link', { name: t['githubStar.action'] });
      expect(link).toHaveAttribute('href', 'https://github.com/dragomano/OSP-Control');
      fireEvent.click(
        action === 'open' ? link : within(notice).getByRole('button', { name: t['common.close'] }),
      );
      expect(title).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: t['starter.allTemplates'] }));
      await saveNewStarter(`example-${action}-second`);
      expect(screen.queryByText(t['githubStar.title'])).toBeNull();

      app.unmount();
      render(<App />);
      await openTemplates();
      await saveNewStarter(`example-${action}-after-restart`);
      expect(screen.queryByText(t['githubStar.title'])).toBeNull();
    },
  );

  it.each([
    ['ru', '/Документация'],
    ['uk', '/Документация'],
    ['be', '/Документация'],
    ['en', ''],
    ['es', ''],
  ])('links to OSPanel documentation for %s', async (lang, suffix) => {
    localStorage.setItem('ospanel.lang', lang);
    render(<App />);
    const label = embeddedDict(lang)['common.documentation'];
    const link = await screen.findByRole('link', { name: label });
    expect(link).toHaveAttribute('href', `https://github.com/OSPanel/OpenServerPanel/wiki${suffix}`);
    expect(link).toHaveAttribute('title', label);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link.closest('.top-actions')).not.toBeNull();
  });

  it('updates the documentation link after changing the language', async () => {
    render(<App />);
    expect(screen.getByRole('link', { name: 'Документация OSPanel' })).toHaveAttribute(
      'href',
      'https://github.com/OSPanel/OpenServerPanel/wiki/Документация',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));
    selectOption(
      within(screen.getByRole('tabpanel')).getByRole('combobox', { name: 'Язык интерфейса' }),
      'English',
    );
    expect(await screen.findByRole('link', { name: 'OSPanel documentation' })).toHaveAttribute(
      'href',
      'https://github.com/OSPanel/OpenServerPanel/wiki',
    );
  });

  it('switches and persists the language from the topbar without leaving the current page', async () => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Модули' }));
    const header = within(screen.getByRole('banner'));
    const control = header.getByRole('combobox', { name: 'Язык интерфейса' });
    expect(control).toHaveValue('ru');
    for (const code of EMBEDDED_LANGS) {
      expect(within(control).getByRole('option', { name: langDisplayName(code) })).toBeInTheDocument();
    }
    selectOption(control, 'English');
    expect(await screen.findByRole('heading', { name: 'Modules', level: 1 })).toBeInTheDocument();
    expect(localStorage.getItem('ospanel.lang')).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(header.getByRole('link', { name: 'OSPanel documentation' })).toHaveAttribute(
      'href',
      'https://github.com/OSPanel/OpenServerPanel/wiki',
    );
  });

  it('switches the interface to Arabic RTL and restores LTR when returning to English', async () => {
    render(<App />);
    selectOption(screen.getByRole('combobox', { name: 'Язык интерфейса' }), 'العربية');
    expect(await screen.findByRole('button', { name: 'الإعدادات' })).toBeVisible();
    expect(document.documentElement).toHaveAttribute('lang', 'ar');
    expect(document.documentElement).toHaveAttribute('dir', 'rtl');

    selectOption(screen.getByRole('combobox', { name: 'لغة الواجهة' }), 'English');
    expect(await screen.findByRole('button', { name: 'Settings' })).toBeVisible();
    expect(document.documentElement).toHaveAttribute('lang', 'en');
    expect(document.documentElement).toHaveAttribute('dir', 'ltr');
  });

  it('keeps the topbar language synchronized with interface settings in both directions', async () => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));
    const header = within(screen.getByRole('banner'));
    selectOption(header.getByRole('combobox', { name: 'Язык интерфейса' }), 'English');
    const settings = within(screen.getByRole('tabpanel'));
    const label = embeddedDict('en')['settings.languageTitle'];
    expect(await settings.findByRole('combobox', { name: label })).toHaveValue('en');
    selectOption(settings.getByRole('combobox', { name: label }), 'Русский');
    expect(await header.findByRole('combobox', { name: 'Язык интерфейса' })).toHaveValue('ru');
    expect(localStorage.getItem('ospanel.lang')).toBe('ru');
  });

  it('switches pages via navigation', async () => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
    expect(await screen.findByText('Параметры приложения и подключения к OSPanel.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Журналы' }));
    expect(
      await screen.findByText(
        'Следите за состоянием модулей и находите проблемы до того, как они помешают работе.',
      ),
    ).toBeInTheDocument();
  });

  it('opens the selected project settings from overview activity', async () => {
    render(<App />);
    const openFromActivity = async (domain: string) => {
      const activity = within(await screen.findByRole('region', { name: 'Активность проектов' }));
      const summary = (await activity.findByText(domain)).closest('details')?.querySelector('summary');
      if (!summary) throw new Error('Expected a project activity group');
      fireEvent.click(summary);
      fireEvent.click(activity.getByRole('button', { name: domain }));
      const settings = within(await screen.findByRole('region', { name: 'Настройки проекта' }));
      expect(settings.getByRole('heading', { name: domain })).toBeVisible();
    };

    await openFromActivity('landing.test');
    fireEvent.click(screen.getByRole('button', { name: 'Обзор' }));
    await openFromActivity('my-shop.test');
    fireEvent.click(screen.getByRole('button', { name: 'Все проекты' }));
    expect(await screen.findByRole('button', { name: 'landing.test' })).toBeVisible();
  });

  // <html lang> drives screen readers, spellcheck and CSS :lang(): it must track the
  // chosen language instead of the static placeholder from index.html.
  describe('html lang follows the UI language', () => {
    it('is applied on mount from the saved language', async () => {
      render(<App />);
      await screen.findByRole('button', { name: 'Модули' });
      expect(document.documentElement.lang).toBe('ru');
    });

    it('updates after a switch in the settings menu', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));
      selectOption(
        within(screen.getByRole('tabpanel')).getByRole('combobox', { name: 'Язык интерфейса' }),
        'English',
      );
      await waitFor(() => expect(document.documentElement.lang).toBe('en'));
    });
  });

  // First launch without a saved setting: the language comes from the OS, and only if
  // the app does not have it — the English base.
  describe('first launch picks the system language', () => {
    const withSystemLang = (languages: string[]) => {
      Object.defineProperty(globalThis, 'navigator', {
        value: { languages, language: languages[0] },
        configurable: true,
        writable: true,
      });
    };

    afterEach(() => {
      delete (globalThis as { navigator?: unknown }).navigator;
      localStorage.clear();
    });

    it('uses Russian on a Russian system', async () => {
      localStorage.clear();
      withSystemLang(['ru-RU', 'en-US']);
      render(<App />);
      expect(await screen.findByRole('button', { name: 'Модули' })).toBeInTheDocument();
    });

    it('falls back to English when the system language is unavailable', async () => {
      localStorage.clear();
      withSystemLang(['de-DE', 'ja-JP']);
      render(<App />);
      expect(await screen.findByRole('button', { name: 'Modules' })).toBeInTheDocument();
    });

    it('keeps the stored choice over the system language', async () => {
      localStorage.setItem('ospanel.lang', 'es');
      withSystemLang(['ru-RU']);
      render(<App />);
      expect(await screen.findByRole('button', { name: 'Módulos' })).toBeInTheDocument();
    });

    it('resets to system language when the stored language is missing', async () => {
      localStorage.setItem('ospanel.lang', 'deleted_lang');
      withSystemLang(['ru-RU']);
      render(<App />);
      expect(await screen.findByRole('button', { name: 'Модули' })).toBeInTheDocument();
      expect(localStorage.getItem('ospanel.lang')).toBe('ru');
    });

    it('falls back to English when stored language is missing and system language is unavailable', async () => {
      localStorage.setItem('ospanel.lang', 'deleted_lang');
      withSystemLang(['de-DE']);
      render(<App />);
      expect(await screen.findByRole('button', { name: 'Modules' })).toBeInTheDocument();
      expect(localStorage.getItem('ospanel.lang')).toBe('en');
    });
  });

  describe('toast lifetime', () => {
    afterEach(() => {
      vi.useRealTimers();
      cleanup();
    });

    const toggleService = async (name: string) => {
      const row = screen.getByRole('heading', { name }).closest<HTMLElement>('.service-row');
      if (!row) throw new Error(`service row not found: ${name}`);
      fireEvent.click(within(row).getByRole('button', { name: 'Остановить' }));
      // The toast appears after the (mock) action promise resolves.
      await act(async () => {});
    };

    // A timer from the previous toast used to hide the next toast early.
    it('gives the second toast its full eight seconds when toasts follow quickly', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Модули' }));
      await screen.findByText('Apache');

      vi.useFakeTimers();
      await toggleService('Apache');
      expect(screen.getByText('Apache: остановлен')).toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(6_000));
      await toggleService('PHP');
      expect(screen.getByText('PHP: остановлен')).toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(7_999));
      expect(screen.getByText('PHP: остановлен')).toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.queryByText('PHP: остановлен')).not.toBeInTheDocument();
    });

    it('keeps the toast visible during hover or keyboard focus', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Модули' }));
      await screen.findByText('Apache');

      vi.useFakeTimers();
      await toggleService('Apache');
      const message = screen.getByText('Apache: остановлен');
      const toast = message.closest<HTMLElement>('.toast');
      if (!toast) throw new Error('Service toast not found');
      const close = within(toast).getByRole('button', { name: 'Закрыть' });

      await act(() => vi.advanceTimersByTimeAsync(7_900));
      fireEvent.mouseEnter(toast);
      await act(() => vi.advanceTimersByTimeAsync(8_000));
      expect(message).toBeInTheDocument();

      act(() => close.focus());
      fireEvent.mouseLeave(toast);
      await act(() => vi.advanceTimersByTimeAsync(8_000));
      expect(message).toBeInTheDocument();

      act(() => close.blur());
      await act(() => vi.advanceTimersByTimeAsync(7_999));
      expect(message).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(message).not.toBeInTheDocument();
    });

    it('keeps the restart action after creating a project from a starter', async () => {
      const confirm = confirmYes();
      render(<App />);
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Проекты' }));
      fireEvent.click(await screen.findByRole('button', { name: /Новый проект/ }));

      fireEvent.change(await screen.findByLabelText('Имя домена'), { target: { value: 'new-site.test' } });
      selectOption(screen.getByRole('combobox', { name: 'Шаблон проекта' }), 'Приложение на PHP');
      fireEvent.click(screen.getByRole('button', { name: 'Создать проект' }));

      const message = await screen.findByText(/Заготовка для new-site\.test создана/);
      expect(await screen.findByText('new-site.test')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Модули' }));
      await screen.findByRole('heading', { name: 'Apache' });
      vi.useFakeTimers();
      await toggleService('Apache');
      expect(screen.getByText('Apache: остановлен')).toBeInTheDocument();
      expect(message).toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.queryByText('Apache: остановлен')).not.toBeInTheDocument();
      expect(message).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Перезапустить панель' }));
      await act(async () => {});
      expect(message).not.toBeInTheDocument();
      expect(screen.getByText('Действие доступно только в десктопном приложении')).toBeInTheDocument();
      expect(confirm).toHaveBeenCalledWith('Перезапустить OSPanel? Все запущенные модули будут остановлены.');
    });
  });

  describe('App flows (browser mode)', () => {
    it('rechecks open ports after stopping Apache without a manual sync', async () => {
      const before = await ospanel.fetchOverviewMetrics();
      const openPorts = before.openPorts.filter(({ module }) => module !== 'Apache');
      const after = { ...before, openPorts, portsOpen: openPorts.length, portsTotal: before.portsTotal - 1 };
      let finishCheck!: (value: typeof after) => void;
      const pendingCheck = new Promise<typeof after>((resolve) => {
        finishCheck = resolve;
      });
      const fetchMetrics = vi
        .spyOn(ospanel, 'fetchOverviewMetrics')
        .mockResolvedValueOnce(before)
        .mockReturnValueOnce(pendingCheck);

      try {
        render(<App />);
        const navigation = within(screen.getByRole('navigation'));
        const initialPortsCard = screen.getByRole('button', { name: 'Порты открыты' });
        expect(
          await within(initialPortsCard).findByText(`${before.portsOpen}/${before.portsTotal}`),
        ).toBeVisible();
        fireEvent.click(initialPortsCard);
        expect(
          within(screen.getByRole('region', { name: 'Проверка TCP-портов' })).getByText('Apache'),
        ).toBeVisible();

        fireEvent.click(navigation.getByRole('button', { name: 'Модули' }));
        const row = (await screen.findByRole('heading', { name: 'Apache' })).closest<HTMLElement>(
          '.service-row',
        );
        if (!row) throw new Error('Expected an Apache module row');
        fireEvent.click(within(row).getByRole('button', { name: 'Остановить' }));
        await screen.findByText('Apache: остановлен');

        fireEvent.click(navigation.getByRole('button', { name: 'Обзор' }));
        const portsCard = screen.getByRole('button', { name: 'Порты открыты' });
        expect(within(portsCard).getByText('Проверка…')).toBeVisible();
        fireEvent.click(portsCard);
        const portDetails = within(screen.getByRole('region', { name: 'Проверка TCP-портов' }));
        expect(portDetails.queryByText('Apache')).not.toBeInTheDocument();

        await act(async () => finishCheck(after));
        expect(within(portsCard).getByText(`${after.portsOpen}/${after.portsTotal}`)).toBeVisible();
        expect(portDetails.queryByText('Apache')).not.toBeInTheDocument();
        expect(portDetails.getByText(openPorts[0].module)).toBeVisible();
      } finally {
        fetchMetrics.mockRestore();
      }
    });

    it('updates both project counters after creating an empty project without restarting the panel', async () => {
      const { projects } = await ospanel.discoverOsPanel();
      if (!projects) throw new Error('Expected projects in the demo snapshot');
      const initialCount = projects.length;
      render(<App />);

      const navigation = within(screen.getByRole('navigation'));
      const projectsLink = navigation.getByRole('button', { name: 'Проекты' });
      expect(await within(projectsLink).findByText(String(initialCount))).toBeVisible();
      const initialCard = screen.getByRole('button', { name: 'Проекты', description: /^\d/ });
      expect(within(initialCard).getByText(String(initialCount))).toBeVisible();

      fireEvent.click(projectsLink);
      fireEvent.click(await screen.findByRole('button', { name: /Новый проект/ }));
      fireEvent.change(await screen.findByLabelText('Имя домена'), { target: { value: 'example.test' } });
      fireEvent.click(screen.getByRole('button', { name: 'Создать проект' }));
      expect(await projectRow('example.test')).toBeVisible();

      fireEvent.click(navigation.getByRole('button', { name: 'Обзор' }));
      const updatedCount = String(initialCount + 1);
      expect(within(projectsLink).getByText(updatedCount)).toBeVisible();
      const projectsCard = screen.getByRole('button', { name: 'Проекты', description: /^\d/ });
      expect(within(projectsCard).getByText(updatedCount)).toBeVisible();
    });

    it('reports a failed panel discovery with a toast', async () => {
      ospanelMocks.discoverOsPanel.mockRejectedValueOnce(new Error('down'));
      render(<App />);
      expect(await screen.findByText('Не удалось проверить OSPanel')).toBeInTheDocument();
    });

    it('restarts the panel from Services and reports the desktop-only failure', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Модули' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Перезапустить всё' }));

      expect(await screen.findByText('Действие доступно только в десктопном приложении')).toBeInTheDocument();
    });

    it('reports a failed panel folder open', async () => {
      render(<App />);
      // The button appears once the snapshot with detected=true has loaded.
      fireEvent.click(await screen.findByRole('button', { name: 'Открыть папку OSPanel' }));
      expect(await screen.findByText('Действие доступно только в десктопном приложении')).toBeInTheDocument();
    });

    it('deletes a project after confirmation and reports the failure', async () => {
      const confirm = confirmYes();
      render(<App />);
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Проекты' }));

      const row = await projectRow('my-shop.test');
      fireEvent.click(within(row).getByRole('button', { name: 'Действия' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить проект' }));

      expect(await screen.findByText('Действие доступно только в десктопном приложении')).toBeInTheDocument();
      // The browser confirm() receives the message only — the title is desktop-only.
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Удалить проект my-shop.test'));
    });

    it('confirms only the subdomain folder and section, and keeps the parent project', async () => {
      localStorage.setItem('ospanel.lang', 'en');
      const snapshot = await ospanel.discoverOsPanel();
      const parent = {
        php: '8.4',
        type: 'Nginx',
        ssl: false,
        domain: 'example.test',
        path: 'C:\\Panel\\home\\example.test',
      };
      const subdomain = { ...parent, domain: 'shop.example.test' };
      const folder = `${parent.path}\\store`;
      ospanelMocks.discoverOsPanel.mockResolvedValueOnce({ ...snapshot, projects: [parent, subdomain] });
      const preview = vi.spyOn(ospanel, 'previewProjectDeletion').mockResolvedValue({
        kind: 'subdomain',
        folder,
        revision: 'confirmed-revision',
      });
      const remove = vi.spyOn(ospanel, 'deleteProject').mockResolvedValue({});
      const confirm = confirmYes().mockReturnValueOnce(false);
      try {
        render(<App />);
        fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Projects' }));
        const row = await projectRow(subdomain.domain);
        const chooseDelete = () => {
          fireEvent.click(within(row).getByRole('button', { name: 'Actions' }));
          fireEvent.click(screen.getByRole('menuitem', { name: 'Delete subdomain' }));
        };
        chooseDelete();
        await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining(folder)));
        expect(confirm.mock.calls[0][0]).toContain(subdomain.domain);
        expect(confirm.mock.calls[0][0]).toContain('project.ini');
        expect(remove).not.toHaveBeenCalled();
        expect(row).toBeVisible();

        chooseDelete();
        await waitFor(() => expect(row).not.toBeInTheDocument());
        expect(preview).toHaveBeenCalledTimes(2);
        expect(remove).toHaveBeenCalledExactlyOnceWith(
          subdomain.domain,
          undefined,
          parent.path,
          'confirmed-revision',
        );
        expect(await projectRow(parent.domain)).toBeVisible();
        expect(screen.getByRole('button', { name: 'Restart panel' })).toBeInTheDocument();
      } finally {
        preview.mockRestore();
        remove.mockRestore();
        confirm.mockRestore();
      }
    });

    it('asks only for project confirmation when the project uses SQLite', async () => {
      const confirm = confirmYes();
      render(<App />);
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Проекты' }));
      fireEvent.click(await screen.findByRole('button', { name: /Новый проект/ }));

      fireEvent.change(await screen.findByLabelText('Имя домена'), { target: { value: 'sqlite-site.test' } });
      selectOption(screen.getByRole('combobox', { name: 'Шаблон проекта' }), 'Laravel — подготовка');
      expect(screen.getByRole('combobox', { name: 'Движок базы данных' })).toHaveTextContent('SQLite');
      fireEvent.click(screen.getByRole('button', { name: 'Создать проект' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Все проекты' }));

      const row = await projectRow('sqlite-site.test');
      fireEvent.click(within(row).getByRole('button', { name: 'Действия' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Удалить проект' }));

      await waitFor(() =>
        expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Удалить проект sqlite-site.test')),
      );
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('keeps a renamed project when a snapshot still contains the old domain', async () => {
      const openFolder = vi.spyOn(ospanel, 'openProjectFolder').mockResolvedValue(undefined);
      ospanelMocks.renameProject.mockResolvedValue({
        domain: 'renamed.test',
        path: 'C:\\OSPanel\\home\\renamed.test',
      });
      render(<App />);
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Проекты' }));
      const row = await projectRow('my-shop.test');
      fireEvent.click(within(row).getByRole('button', { name: 'Действия' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Переименовать домен' }));
      const dialog = screen.getByRole('dialog', { name: 'Переименовать домен' });
      fireEvent.change(within(dialog).getByLabelText('Новый домен'), { target: { value: 'renamed.test' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Переименовать домен' }));
      expect(await projectRow('renamed.test')).toBeVisible();
      expect(screen.queryByText('my-shop.test', { selector: 'b' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Перезапустить панель' })).toBeInTheDocument();
      const calls = ospanelMocks.discoverOsPanel.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Обзор' }));
      fireEvent.click(screen.getByRole('button', { name: 'Синхронизировать' }));
      await waitFor(() => expect(ospanelMocks.discoverOsPanel.mock.calls.length).toBe(calls + 1));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Синхронизировать' })).toBeEnabled());
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Проекты' }));
      const renamedRow = await projectRow('renamed.test');
      fireEvent.click(within(renamedRow).getByRole('button', { name: 'Действия' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Открыть папку' }));
      expect(openFolder).toHaveBeenCalledWith('C:\\OSPanel\\home\\renamed.test');
      expect(screen.queryByText('my-shop.test', { selector: 'b' })).not.toBeInTheDocument();
    });

    it('toggles project TLS optimistically and offers the restart', async () => {
      confirmYes();
      render(<App />);
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Проекты' }));

      const row = await projectRow('my-shop.test');
      fireEvent.click(within(row).getByRole('button', { name: 'TLS включён' }));

      expect(
        await screen.findByText('TLS отключён для my-shop.test — перезапустите панель, чтобы применить'),
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(within(row).getByRole('button', { name: 'TLS выключен' })).toBeInTheDocument(),
      );
    });

    it('opens quick search with Ctrl+K and navigates to a settings tab', async () => {
      render(<App />);

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const input = await screen.findByRole('textbox', { name: 'Быстрый поиск' });
      fireEvent.change(input, { target: { value: 'уведомления' } });
      fireEvent.keyDown(document, { key: 'Enter' });

      expect(await screen.findByRole('button', { name: 'Показывать уведомления' })).toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: 'Быстрый поиск' })).not.toBeInTheDocument();
    });

    it('focuses the matched setting when its tab is already open', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const input = screen.getByRole('textbox', { name: 'Быстрый поиск' });
      fireEvent.change(input, { target: { value: 'размер шрифта' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(document.activeElement).toContainElement(screen.getByRole('group', { name: 'Размер шрифта' }));
    });

    it('omits commands that only perform background maintenance or open Explorer', async () => {
      render(<App />);
      expect(await screen.findByRole('button', { name: 'Открыть папку OSPanel' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Синхронизировать' })).toBeInTheDocument();

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
      const palette = within(screen.getByRole('dialog', { name: 'Быстрый поиск' }));
      for (const query of ['Открыть папку OSPanel', 'Синхронизировать']) {
        fireEvent.change(palette.getByRole('textbox'), { target: { value: query } });
        expect(palette.getByText('Ничего не найдено')).toBeInTheDocument();
      }
    });

    it.each(['Хосты', 'hosts'])('opens the hosts editor from search for %s', async (query) => {
      render(<App />);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
        const input = screen.getByRole('textbox', { name: 'Быстрый поиск' });
        fireEvent.change(input, { target: { value: query } });
        fireEvent.keyDown(input, { key: 'Enter' });

        const editor = await screen.findByRole('dialog', { name: 'Редактор hosts' });
        expect(screen.queryByRole('dialog', { name: 'Быстрый поиск' })).not.toBeInTheDocument();
        await waitFor(() =>
          expect(within(editor).getByRole('button', { name: 'Добавить запись' })).toBeEnabled(),
        );
        fireEvent.click(within(editor).getByText('Закрыть', { selector: 'button' }));
        expect(editor).not.toBeInTheDocument();
      }
    });

    it('opens and focuses the Node.js tab from another page or from all add-ons', async () => {
      render(<App />);

      for (const query of ['Node.js', 'nvm']) {
        fireEvent.click(screen.getByRole('button', { name: 'Быстрый поиск' }));
        const input = screen.getByRole('textbox', { name: 'Быстрый поиск' });
        fireEvent.change(input, { target: { value: query } });
        fireEvent.keyDown(input, { key: 'Enter' });

        const tab = await screen.findByRole('tab', { name: 'Node.js', selected: true });
        expect(tab).toHaveFocus();
        expect(screen.getByRole('heading', { name: 'Node.js' })).toBeVisible();
        fireEvent.click(screen.getByRole('tab', { name: 'Все дополнения' }));
      }
    });

    it('jumps to an editable starter and preserves its draft when the user cancels another jump', async () => {
      const confirm = confirmYes().mockReturnValue(false);
      render(<App />);

      const findStarter = async (query: string, name: RegExp) => {
        fireEvent.click(screen.getByRole('button', { name: 'Быстрый поиск' }));
        const palette = within(screen.getByRole('dialog', { name: 'Быстрый поиск' }));
        fireEvent.change(palette.getByRole('textbox'), { target: { value: query } });
        fireEvent.click(await palette.findByRole('button', { name }));
      };
      await findStarter('laravel preparation', /Laravel — подготовка/);
      expect(await screen.findByRole('heading', { name: 'Laravel — подготовка' })).toBeVisible();
      fireEvent.change(screen.getByRole('textbox', { name: 'Название' }), {
        target: { value: 'Example draft' },
      });

      await findStarter('empty project', /Пустой проект/);
      await waitFor(() => expect(confirm).toHaveBeenCalled());
      expect(screen.getByRole('heading', { name: 'Example draft' })).toBeVisible();

      confirm.mockReturnValue(true);
      await findStarter('empty project', /Пустой проект/);
      const title = await screen.findByText('Пустой проект', { selector: 'b' });
      expect(title.closest('.starter-card')).toHaveFocus();
      expect(screen.getByRole('heading', { name: 'Шаблоны проектов' })).toBeVisible();
    });

    it('opens Docker Compose import with the file field ready', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Быстрый поиск' }));
      const input = screen.getByRole('textbox', { name: 'Быстрый поиск' });
      fireEvent.change(input, { target: { value: 'docker-compose.yml' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      const dialog = within(await screen.findByRole('dialog', { name: 'Новый проект' }));
      expect(await dialog.findByRole('textbox', { name: 'Путь к файлу Compose' })).toBeVisible();
    });

    it('opens a project by domain and reveals a module hidden by the category filter', async () => {
      render(<App />);
      await screen.findByText('my-shop.test');
      const search = (query: string) => {
        fireEvent.click(screen.getByRole('button', { name: 'Быстрый поиск' }));
        const input = screen.getByRole('textbox', { name: 'Быстрый поиск' });
        fireEvent.change(input, { target: { value: query } });
        fireEvent.keyDown(input, { key: 'Enter' });
      };
      search('my-shop.test');
      expect(await screen.findByRole('heading', { name: 'my-shop.test' })).toBeVisible();

      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Модули' }));
      fireEvent.click(await screen.findByRole('button', { name: /^Веб-серверы\s*1$/ }));
      expect(screen.queryByRole('heading', { name: 'MySQL' })).not.toBeInTheDocument();
      search('mysql');
      const heading = await screen.findByRole('heading', { name: 'MySQL' });
      await waitFor(() => expect(heading.closest('.service-row')).toHaveFocus());
    });

    it('finds the project template editor by its alternate wording and opens it on click', async () => {
      render(<App />);
      fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Проекты' }));
      fireEvent.click(await screen.findByRole('button', { name: 'my-shop.test' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Веб-сервер' }));
      const draft = await screen.findByRole('textbox', { name: 'Публичный каталог' });
      fireEvent.change(draft, { target: { value: '{base_dir}\\new-public' } });

      fireEvent.click(screen.getByRole('button', { name: 'Быстрый поиск' }));
      const palette = screen.getByRole('dialog', { name: 'Быстрый поиск' });
      fireEvent.change(within(palette).getByRole('textbox'), { target: { value: 'редактор заготовок' } });
      fireEvent.click(within(palette).getByRole('button', { name: /Шаблоны проектов/ }));

      expect(await screen.findByRole('heading', { name: 'Шаблоны проектов' })).toBeVisible();
      expect(palette).not.toBeInTheDocument();
      expect(draft).not.toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Все проекты' }));
      await waitFor(() => expect(draft).toBeVisible());
      expect(draft).toHaveValue('{base_dir}\\new-public');
    });

    it('opens project creation, prefiltered backups, and the application update dialog from search', async () => {
      render(<App />);
      const search = (query: string) => {
        fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
        const input = screen.getByRole('textbox', { name: 'Быстрый поиск' });
        fireEvent.change(input, { target: { value: query } });
        fireEvent.keyDown(input, { key: 'Enter' });
      };

      search('новый проект');
      const dialog = await screen.findByRole('dialog', { name: 'Новый проект' });
      fireEvent.click(within(dialog).getByText('Закрыть', { selector: 'button' }));

      search('резервные копии меню');
      const backupFilter = await screen.findByRole('combobox', { name: 'Тип копий' });
      expect(backupFilter).toHaveValue('menu');
      expect(backupFilter).toHaveFocus();

      search('проверить обновления приложения');
      expect(await screen.findByRole('dialog', { name: 'Обновление приложения' })).toBeVisible();
    });

    describe('theme selection', () => {
      const labels = { system: 'Системная', dark: 'Тёмная', light: 'Светлая' } as const;
      let systemChange: ((event: MediaQueryListEvent) => void) | undefined;

      beforeEach(() => {
        systemChange = undefined;
        const original = window.matchMedia.bind(window);
        vi.spyOn(window, 'matchMedia').mockImplementation((query) => {
          const media = original(query);
          if (query !== '(prefers-color-scheme: light)') return media;
          return {
            ...media,
            matches: true,
            addEventListener: (_type: string, listener: EventListenerOrEventListenerObject | null) => {
              systemChange = listener as (event: MediaQueryListEvent) => void;
            },
          };
        });
      });

      afterEach(() => vi.restoreAllMocks());

      const shell = () => document.querySelector('.app-shell');
      const chooseTheme = (mode: keyof typeof labels) => {
        const control = screen.getByRole('combobox', { name: 'Переключить тему' });
        for (const label of Object.values(labels)) {
          expect(within(control).getByRole('option', { name: label })).toBeInTheDocument();
        }
        selectOption(control, labels[mode]);
        expect(control).toHaveValue(mode);
        expect(control).toHaveAttribute('title', 'Тема интерфейса');
        expect(localStorage.getItem('ospanel.theme')).toBe(mode);
      };
      const changeSystem = (matches: boolean) => {
        expect(systemChange).toBeDefined();
        act(() => systemChange?.({ matches } as MediaQueryListEvent));
      };

      it('defaults to the system theme on first launch and follows OS changes', () => {
        render(<App />);
        expect(screen.getByRole('combobox', { name: 'Переключить тему' })).toHaveAttribute(
          'title',
          'Тема интерфейса',
        );
        expect(shell()).toHaveClass('light');
        changeSystem(false);
        expect(shell()).not.toHaveClass('light');
        changeSystem(true);
        expect(shell()).toHaveClass('light');
      });

      it.each(['system', 'dark', 'light'] as const)('restores the saved %s mode', (mode) => {
        localStorage.setItem('ospanel.theme', mode);
        render(<App />);
        expect(screen.getByRole('combobox', { name: 'Переключить тему' })).toHaveAttribute(
          'title',
          'Тема интерфейса',
        );
        expect(shell()?.classList.contains('light')).toBe(mode !== 'dark');
      });

      it('selects and persists all three modes from the topbar', () => {
        render(<App />);
        chooseTheme('dark');
        expect(shell()).not.toHaveClass('light');
        changeSystem(false);
        changeSystem(true);
        expect(shell()).not.toHaveClass('light');
        chooseTheme('light');
        changeSystem(false);
        expect(shell()).toHaveClass('light');
        chooseTheme('system');
        expect(shell()).not.toHaveClass('light');
        changeSystem(true);
        expect(shell()).toHaveClass('light');
      });

      it('keeps the topbar and appearance settings synchronized', async () => {
        render(<App />);
        fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
        fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));
        expect(screen.getByRole('button', { name: labels.system })).toHaveClass('selected');
        chooseTheme('dark');
        expect(screen.getByRole('button', { name: labels.dark })).toHaveClass('selected');
        fireEvent.click(screen.getByRole('button', { name: labels.system }));
        expect(localStorage.getItem('ospanel.theme')).toBe('system');
        expect(screen.getByRole('combobox', { name: 'Переключить тему' })).toHaveAttribute(
          'title',
          'Тема интерфейса',
        );
      });
    });

    it('collapses the sidebar and persists it', () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Свернуть панель' }));
      expect(localStorage.getItem('ospanel.sidebar')).toBe('1');
      expect(screen.getByRole('button', { name: 'Развернуть панель' })).toBeInTheDocument();
    });

    it('counts errors from the active log tail in the Logs badge', async () => {
      render(<App />);
      expect(await screen.findByTitle('Ошибок в журнале: 1')).toBeInTheDocument();
    });

    it('persists the appearance settings chosen on the Settings page', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Синяя' }));
      await waitFor(() => expect(localStorage.getItem('ospanel.accent')).toBe('blue'));

      selectOption(screen.getByRole('combobox', { name: 'Шрифт интерфейса' }), 'Consolas (моноширинный)');
      await waitFor(() => expect(localStorage.getItem('ospanel.font')).toBe('consolas'));

      fireEvent.click(screen.getByRole('button', { name: '120%' }));
      await waitFor(() => expect(localStorage.getItem('ospanel.scale')).toBe('120'));
      expect(screen.getByRole('button', { name: '120%' })).toHaveAttribute('aria-pressed', 'true');
      expect(document.body.style.zoom).toBe('1.2');
    });

    it('applies Acrylic, keeps a solid fallback on failure, and can turn the effect off', async () => {
      const applyBackdrop = vi
        .spyOn(ospanel, 'setWindowBackdrop')
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      const { container } = render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));
      const control = screen.getByRole('combobox', { name: 'Фон окна' });
      const shell = container.querySelector('.app-shell');
      expect(control).toHaveValue('solid');

      selectOption(control, 'Acrylic');
      await waitFor(() => expect(shell).toHaveAttribute('data-window-backdrop', 'acrylic'));
      expect(localStorage.getItem(WINDOW_BACKDROP_KEY)).toBe('acrylic');

      selectOption(control, 'Mica');
      expect(await screen.findByText(embeddedDict('ru')['err.windowBackdrop'])).toHaveAttribute(
        'role',
        'alert',
      );
      expect(shell).not.toHaveAttribute('data-window-backdrop');

      selectOption(control, 'Сплошной');
      await waitFor(() => expect(localStorage.getItem(WINDOW_BACKDROP_KEY)).toBe('solid'));
      expect(screen.queryByText(embeddedDict('ru')['err.windowBackdrop'])).not.toBeInTheDocument();
      expect(applyBackdrop.mock.calls.map(([mode]) => mode)).toEqual(['acrylic', 'mica', 'solid']);
    });

    it('restores Mica and keeps its native color scheme in sync with the interface theme', async () => {
      localStorage.setItem(WINDOW_BACKDROP_KEY, 'mica');
      localStorage.setItem('ospanel.theme', 'light');
      const applyBackdrop = vi.spyOn(ospanel, 'setWindowBackdrop').mockResolvedValue(true);
      const { container } = render(<App />);
      const shell = container.querySelector('.app-shell');
      await waitFor(() => expect(shell).toHaveAttribute('data-window-backdrop', 'mica'));
      expect(applyBackdrop).toHaveBeenLastCalledWith('mica', false);

      fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));
      fireEvent.click(screen.getByRole('button', { name: /^Тёмная$/ }));
      await waitFor(() => expect(applyBackdrop).toHaveBeenLastCalledWith('mica', true));
      expect(shell).toHaveAttribute('data-window-backdrop', 'mica');
    });

    it('previews installed code fonts and restores the code font independently of the interface', async () => {
      vi.spyOn(ospanel, 'listMonospaceFonts').mockResolvedValue(['Fira Code', 'Intel One Mono']);
      const rootStyle = document.documentElement.style;
      const openCodeFont = async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
        fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));
        const control = screen.getByRole('combobox', { name: 'Шрифт кода' });
        const option = await within(control).findByRole<HTMLOptionElement>('option', { name: 'Fira Code' });
        expect(option.style.fontFamily).toBe(codeFontStack('Fira Code'));
        return control;
      };

      const view = render(<App />);
      const initialFont = rootStyle.getPropertyValue('--font-ui');
      const codeFontControl = await openCodeFont();
      const sample = screen.getByLabelText('Пример кода');
      await waitFor(() => expect(sample.querySelector('.hljs-string')).toHaveTextContent('site.test'));
      selectOption(codeFontControl, 'Fira Code');
      expect(localStorage.getItem(CODE_FONT_KEY)).toBe('Fira Code');
      expect(rootStyle.getPropertyValue('--font-code')).toBe(codeFontStack('Fira Code'));
      expect(sample.querySelector('.hljs-string')).toHaveTextContent('site.test');
      expect(rootStyle.getPropertyValue('--font-ui')).toBe(initialFont);

      view.unmount();
      render(<App />);
      const control = await openCodeFont();
      expect(control).toHaveValue('Fira Code');
      const selectedLabel = control.parentElement?.querySelector<HTMLElement>('.ui-select-label');
      expect(selectedLabel?.style.fontFamily).toBe(codeFontStack('Fira Code'));
      selectOption(control, 'По умолчанию');
      expect(localStorage.getItem(CODE_FONT_KEY)).toBe('');
      expect(rootStyle.getPropertyValue('--font-code')).toBe('');
    });

    it('re-resolves the installation after the connection path is saved', async () => {
      const validate = vi.spyOn(ospanel, 'validateOsPanelPath').mockResolvedValueOnce(undefined);
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
      const input = await screen.findByRole('textbox', { name: 'Путь к OSPanel' });
      fireEvent.change(input, { target: { value: 'D:\\Custom' } });
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => expect(localStorage.getItem('ospanel.path')).toBe('D:\\Custom'));
      expect(validate).toHaveBeenCalledWith('D:\\Custom');
      const pathBadge = await screen.findByText('D:\\Custom', { selector: '.ui-path-badge' });
      expect(pathBadge.closest('.toast')).toHaveTextContent('Путь сохранён: D:\\Custom');
      // The saved path triggers a fresh snapshot resolution.
      expect(ospanelMocks.discoverOsPanel.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('switches the interface language from the Settings page', async () => {
      render(<App />);
      fireEvent.click(screen.getByRole('button', { name: 'Настройки' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Интерфейс' }));

      selectOption(
        within(screen.getByRole('tabpanel')).getByRole('combobox', { name: 'Язык интерфейса' }),
        'English',
      );

      expect(await screen.findByRole('button', { name: 'Modules' })).toBeInTheDocument();
      expect(localStorage.getItem('ospanel.lang')).toBe('en');
    });

    it('closes the toast with its close button', async () => {
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: 'Открыть папку OSPanel' }));
      expect(await screen.findByText('Действие доступно только в десктопном приложении')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));
      await waitFor(() =>
        expect(
          screen.queryByText('Действие доступно только в десктопном приложении'),
        ).not.toBeInTheDocument(),
      );
    });
  });
});
