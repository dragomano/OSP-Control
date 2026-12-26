import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Globe2 } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Overview } from '../src/components/pages/Overview';
import type { Notify, Page, Service, SettingsTab } from '../src/components/shared';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import type { ModuleRamSample, OverviewMetrics, ProcessResourceUsage } from '../src/ospanel';
import * as ospanel from '../src/ospanel';

const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const plural = makePlural(t, 'en', embeddedDict('en'));

const resourceUsage = (values: Partial<ProcessResourceUsage> = {}): ProcessResourceUsage => ({
  bytes: null,
  ramByName: [],
  cpuPercent: null,
  cpuByName: [],
  ...values,
});

const resourceSample = (
  timestamp: number,
  modules?: Partial<ProcessResourceUsage>,
  addons?: Partial<ProcessResourceUsage>,
): ModuleRamSample => ({ timestamp, modules: resourceUsage(modules), addons: resourceUsage(addons) });

const metrics: OverviewMetrics = {
  servicesRunning: 2,
  servicesTotal: 3,
  projectsTotal: 3,
  ramBytes: 1_280_000_000,
  portsOpen: 4,
  portsTotal: 4,
  portProblems: 0,
  openPorts: [
    { module: 'Apache', address: '127.0.1.11:80' },
    { module: 'PHP', address: '127.0.1.12:9000' },
    { module: 'MySQL', address: '127.0.1.13:3306' },
    { module: 'Mailpit', address: '[::1]:8025' },
  ],
  unavailablePorts: [],
};

const service = (name: string, status: Service['status'] = 'running'): Service => ({
  name,
  version: '1.0',
  port: ':80',
  status,
  detail: 'svc.detail.web',
  kind: 'web',
  icon: Globe2,
});

const activityLines = [
  '[2026-10-05 12:35:02] [info] Apache/2.4.62 started successfully',
  '[2026-10-05 12:39:14] [warn] Redis persistence is disabled',
  '[2026-10-05 12:41:57] [info] Redis connection established',
  '[2026-10-05 12:42:08] [error] Virtual host my-shop.test failed to load',
];

const renderOverview = (overrides: Parameters<typeof overviewProps>[0] = {}, lang = 'en') => {
  const props = overviewProps(overrides);
  const dict = embeddedDict(lang);
  const translate = makeTranslator(dict, embeddedDict('en'));
  const view = render(
    <I18nContext.Provider value={{ lang, t: translate, plural: makePlural(translate, lang, dict) }}>
      <Overview {...props} />
    </I18nContext.Provider>,
  );
  return { props, view };
};

type OverviewProps = Parameters<typeof Overview>[0];

const overviewProps = (overrides: Partial<OverviewProps> = {}): OverviewProps => ({
  runningCount: 2,
  services: [service('Apache'), service('Nginx')],
  projects: [],
  installation: null,
  revision: null,
  userName: 'Demo User',
  metrics,
  ramHistory: null,
  activityLines,
  onNavigate: vi.fn<(page: Page, tab?: SettingsTab) => void>(),
  onProjectSettings: vi.fn<(domain: string) => void>(),
  notify: vi.fn<Notify>(),
  onSync: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
  onOpenDocumentation: vi.fn<() => void>(),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 9, 25, 14));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Overview header', () => {
  it('greets the user and shows today as the eyebrow', () => {
    renderOverview();
    expect(screen.getByText('Good afternoon, Demo User')).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(String(new Date().getFullYear())), { selector: '.eyebrow' }),
    ).toBeInTheDocument();
  });

  it('renders the greeting with the given name as is (App owns the fallback)', () => {
    renderOverview({ userName: '' });
    expect(screen.queryByText('Good afternoon, Demo User')).not.toBeInTheDocument();
    expect(screen.getByText('Good afternoon,')).toBeInTheDocument();
  });

  it.each([
    [0, 0, 'Good evening'],
    [4, 59, 'Good evening'],
    [5, 0, 'Good morning'],
    [11, 59, 'Good morning'],
    [12, 0, 'Good afternoon'],
    [17, 59, 'Good afternoon'],
    [18, 0, 'Good evening'],
    [23, 59, 'Good evening'],
  ])('uses local time at %i:%i for the greeting', (hour, minute, greeting) => {
    vi.setSystemTime(new Date(2026, 9, 25, hour, minute));
    renderOverview();
    expect(screen.getByRole('heading', { name: `${greeting}, Demo User` })).toBeInTheDocument();
  });

  it('updates the greeting while the overview stays open', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 25, 11, 59));
    const { view } = renderOverview();
    expect(screen.getByRole('heading', { name: 'Good morning, Demo User' })).toBeInTheDocument();

    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByRole('heading', { name: 'Good afternoon, Demo User' })).toBeInTheDocument();

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refreshes the greeting and date when the window regains focus', () => {
    vi.setSystemTime(new Date(2026, 9, 25, 23, 59));
    renderOverview();

    vi.setSystemTime(new Date(2026, 9, 26, 8));
    fireEvent.focus(window);

    expect(screen.getByRole('heading', { name: 'Good morning, Demo User' })).toBeInTheDocument();
    expect(screen.getByText('Monday, October 26, 2026', { selector: '.eyebrow' })).toBeInTheDocument();
  });

  it('shows the offline hero content when the panel is unavailable', () => {
    const { view } = renderOverview({ panelOnline: false });

    expect(screen.getByText('is available in basic mode.')).toBeInTheDocument();
    expect(view.container.querySelector('.hero-orb')).toHaveClass('offline');
    expect(view.container.querySelector('.lucide-unplug')).toBeInTheDocument();
    expect(
      screen.getByText(
        'OSPanel was not detected or is not running. Start the panel or check its path in Settings.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('runs without a hitch.')).not.toBeInTheDocument();
    expect(
      screen.queryByText('OSPanel detected and synchronized. All core modules are available.'),
    ).not.toBeInTheDocument();
  });

  it('syncs once at a time and notifies on success only', async () => {
    let resolveSync: ((value: boolean) => void) | undefined;
    const onSync = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSync = resolve;
        }),
    );
    const { props } = renderOverview({ onSync });
    const sync = screen.getByRole('button', { name: 'Sync' });

    expect(sync).toBeEnabled();
    fireEvent.click(sync);
    expect(sync).toBeDisabled();

    resolveSync?.(false);
    await waitFor(() => expect(sync).toBeEnabled());
    expect(props.notify).not.toHaveBeenCalled();

    fireEvent.click(sync);
    resolveSync?.(true);
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('OSPanel synchronization complete'));
  });
});

describe('Overview navigation', () => {
  it('routes the hero, log activity and settings tip buttons', () => {
    const { props } = renderOverview();

    fireEvent.click(screen.getByRole('button', { name: /Manage modules/ }));
    expect(props.onNavigate).toHaveBeenCalledWith('services');

    fireEvent.click(screen.getByRole('button', { name: /Open projects/ }));
    expect(props.onNavigate).toHaveBeenCalledWith('projects');

    fireEvent.click(screen.getByRole('button', { name: 'Open logs' }));
    expect(props.onNavigate).toHaveBeenCalledWith('logs');

    fireEvent.click(screen.getByRole('button', { name: /Open settings/ }));
    expect(props.onNavigate).toHaveBeenCalledWith('settings', 'general');
  });

  it('opens documentation with a topic for a documentation tip', () => {
    vi.restoreAllMocks();
    vi.spyOn(Math, 'random').mockReturnValue(0.85);
    const { props } = renderOverview();

    fireEvent.click(screen.getByRole('button', { name: 'Open documentation' }));
    expect(props.onOpenDocumentation).toHaveBeenCalledWith('xdebug');
  });

  it.each([
    [0.34, 'Open projects', 'projects'],
    [0.46, 'Open modules', 'services'],
    [0.92, 'Open logs', 'logs'],
  ])('routes an internal tip at random value %s', (random, label, page) => {
    vi.restoreAllMocks();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const { props, view } = renderOverview();

    fireEvent.click(
      view.container
        .querySelector('.tip-panel')
        ?.querySelector(`button[aria-label="${label}"], button`) as HTMLElement,
    );
    expect(props.onNavigate).toHaveBeenCalledWith(page);
  });

  it('cycles tips with the arrow buttons', () => {
    const { view } = renderOverview();
    const title = () => view.container.querySelector('.tip-panel h3')?.textContent;

    expect(title()).toBe('Speed up local development');

    fireEvent.click(screen.getByRole('button', { name: 'Next tip' }));
    expect(title()).toBe('Choose an SSD for OSPanel');

    fireEvent.click(screen.getByRole('button', { name: 'Previous tip' }));
    expect(title()).toBe('Speed up local development');

    fireEvent.click(screen.getByRole('button', { name: 'Previous tip' }));
    expect(title()).toBe('Find the cause of a failed start');
  });

  it('enables keyboard switching after an arrow button is used', () => {
    const { view } = renderOverview();
    const title = () => view.container.querySelector('.tip-panel h3')?.textContent;
    const next = () => screen.getByRole('button', { name: 'Next tip' });

    fireEvent.keyDown(screen.getByRole('button', { name: 'Open settings' }), { key: 'ArrowRight' });
    expect(title()).toBe('Speed up local development');

    fireEvent.click(next());
    expect(title()).toBe('Choose an SSD for OSPanel');

    fireEvent.keyDown(next(), { key: 'ArrowRight' });
    expect(title()).toBe('Prepare Windows once');
    expect(document.activeElement).toHaveAttribute('aria-label', 'Next tip');

    fireEvent.keyDown(next(), { key: 'ArrowLeft' });
    expect(title()).toBe('Choose an SSD for OSPanel');
    expect(document.activeElement).toHaveAttribute('aria-label', 'Previous tip');
  });

  it('keeps the selected tip stable across rerenders', () => {
    const { view } = renderOverview();
    const tipPanel = view.container.querySelector('.tip-panel');
    const title = tipPanel?.querySelector('h3')?.textContent;

    view.rerender(
      <I18nContext.Provider value={{ lang: 'en', t, plural }}>
        <Overview {...overviewProps({ userName: 'Updated User' })} />
      </I18nContext.Provider>,
    );

    expect(view.container.querySelector('.tip-panel h3')?.textContent).toBe(title);
  });
});

describe('Overview metrics', () => {
  it('shows the project count when RAM and port metrics are unavailable', () => {
    renderOverview({ metrics: null });
    const projectsCard = screen.getByRole('button', { name: 'Projects' });
    expect(within(projectsCard).getByText('0')).toBeInTheDocument();
    expect(screen.getAllByText('—')).toHaveLength(2);
    expect(screen.getByText('No data')).toBeInTheDocument();
  });

  it('shows metric values, trends and port problems', () => {
    renderOverview({ metrics: { ...metrics, portsTotal: 6, portProblems: 2 } });
    expect(screen.getByText('2/2')).toBeInTheDocument();
    expect(screen.getByText('1,280 MB')).toBeInTheDocument();
    expect(screen.getByText('4/6')).toBeInTheDocument();
    expect(screen.getByText('All systems nominal')).toBeInTheDocument();
    expect(screen.getByText('Unreachable: 2')).toBeInTheDocument();
  });

  it('marks a partial services state', () => {
    renderOverview({ runningCount: 1, services: [service('Apache'), service('Nginx', 'stopped')] });
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(screen.getByText('Not all modules are running')).toBeInTheDocument();
  });

  it('navigates from the module and project cards', () => {
    const { props } = renderOverview();
    fireEvent.click(screen.getByRole('button', { name: 'Active modules' }));
    fireEvent.click(screen.getByRole('button', { name: 'Projects' }));
    expect(props.onNavigate).toHaveBeenNthCalledWith(1, 'services');
    expect(props.onNavigate).toHaveBeenNthCalledWith(2, 'projects');
  });

  it('discloses and hides the addresses returned by the port check', () => {
    renderOverview();
    const button = screen.getByRole('button', { name: 'Open ports' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('region', { name: 'Reachable TCP ports' })).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const ports = within(screen.getByRole('region', { name: 'Reachable TCP ports' }));
    expect(ports.getByText('127.0.1.11:80').closest('li')).toHaveTextContent('Apache');
    expect(ports.getByText('[::1]:8025').closest('li')).toHaveTextContent('Mailpit');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('region', { name: 'Reachable TCP ports' })).not.toBeInTheDocument();
  });

  it('copies just the address and port, preserving IPv6 brackets', async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      const { props } = renderOverview();
      fireEvent.click(screen.getByRole('button', { name: 'Open ports' }));
      fireEvent.click(screen.getByRole('button', { name: 'Copy [::1]:8025' }));
      expect(writeText).toHaveBeenCalledWith('[::1]:8025');
      await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Address copied to clipboard'));
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('explains why port details are unavailable when the panel is offline', () => {
    renderOverview({ panelOnline: false });
    fireEvent.click(screen.getByRole('button', { name: 'Open ports' }));
    const ports = within(screen.getByRole('region', { name: 'TCP port check' }));
    expect(ports.getByText('Checks require a running panel')).toBeInTheDocument();
    expect(ports.queryByRole('list')).not.toBeInTheDocument();
  });

  it('lists the unreachable endpoint under its own heading even when its port is also open elsewhere', () => {
    renderOverview({
      metrics: {
        ...metrics,
        portsTotal: 5,
        portProblems: 1,
        unavailablePorts: [{ module: 'Nginx', address: '127.0.1.15:80' }],
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Open ports' }));
    const failed = within(screen.getByRole('region', { name: 'Unreachable TCP ports' }));
    expect(failed.getByRole('button', { name: 'Copy 127.0.1.15:80' }).closest('li')).toHaveTextContent(
      'Nginx',
    );
    expect(failed.queryByText('Apache')).not.toBeInTheDocument();
  });

  it('focuses and scrolls to the RAM chart from the RAM card', () => {
    renderOverview();
    const chart = screen.getByRole('region', { name: 'Module RAM' });
    const scrollIntoView = vi.fn();
    Object.assign(chart, { scrollIntoView });
    fireEvent.click(screen.getByRole('button', { name: 'RAM usage' }));
    expect(chart).toHaveFocus();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  });
});

describe('Overview activity feed', () => {
  it('renders nothing while the tail is loading', () => {
    renderOverview({ activityLines: null });
    expect(screen.queryByText('No entries yet')).not.toBeInTheDocument();
  });

  it('shows the empty note for an empty tail', () => {
    renderOverview({ activityLines: [] });
    expect(screen.getByText('No entries yet')).toBeInTheDocument();
  });

  it('shows the last three events with their levels, newest on top', () => {
    renderOverview();
    const titles = screen.getAllByText(/Redis|Virtual host/).map((node) => node.textContent);
    expect(titles).toEqual([
      'Virtual host my-shop.test failed to load',
      'Redis connection established',
      'Redis persistence is disabled',
    ]);
    for (const [title, status] of [
      ['Virtual host my-shop.test failed to load', 'Error'],
      ['Redis connection established', 'Info'],
      ['Redis persistence is disabled', 'Warning'],
    ]) {
      const row = screen.getByText(title).closest('.activity-row');
      expect(row?.querySelectorAll('svg')).toHaveLength(1);
      const icon = screen.getByRole('img', { name: status });
      expect(row?.firstElementChild).toBe(icon);
      expect(icon).toHaveClass('tooltip');
      expect(icon).toHaveAttribute('data-tip', status);
    }
  });

  it('removes known localized severity tags and preserves bracketed message text', () => {
    renderOverview(
      {
        activityLines: [
          '[2026-10-05 12:35:02] [worker] Process started',
          '[2026-10-05 12:39:14] [ПРЕДУПРЕЖДЕНИЕ] [cache] Сохранение отключено',
          '[2026-10-05 12:41:57] [notice] Connection established',
        ],
      },
      'ru',
    );
    expect(screen.getByText('[worker] Process started')).toBeVisible();
    expect(screen.getByText('[cache] Сохранение отключено')).toBeVisible();
    expect(screen.getByText('Connection established')).toBeVisible();
  });
});

describe('Overview charts', () => {
  it('groups module counts by type and status without rendering the quick overview', () => {
    renderOverview({
      services: [
        service('Apache'),
        service('Nginx', 'stopped'),
        { ...service('Bind', 'unknown'), kind: 'dns' },
      ],
    });
    const chart = screen.getByRole('region', { name: 'Modules by type' });
    expect(
      within(chart).getByRole('img', { name: 'Running: 1, Stopped: 1' }).closest('li'),
    ).toHaveTextContent('Web servers');
    expect(within(chart).getByRole('img', { name: 'Unknown: 1' }).closest('li')).toHaveTextContent('DNS');
    expect(screen.queryByRole('heading', { name: 'Quick overview' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Port reachability' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Log events' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Toggle Apache/ })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Recent activity' })).toBeInTheDocument();
    expect(screen.getByText('Tip of the day')).toBeInTheDocument();
  });

  it('plots only real samples in the rolling hour and leaves a gap for missing readings', () => {
    const endTime = Date.now();
    renderOverview({
      ramHistory: {
        endTime,
        samples: [
          resourceSample(endTime - 3_615_000, { bytes: 999 * 2 ** 20 }),
          resourceSample(endTime - 60_000, { bytes: 0 }),
          resourceSample(endTime - 45_000, { bytes: 128 * 2 ** 20 }),
          resourceSample(endTime - 30_000, { bytes: null }),
          resourceSample(endTime - 15_000, { bytes: 256 * 2 ** 20 }),
        ],
      },
    });
    const chart = within(screen.getByRole('region', { name: 'Module RAM' }));
    expect(chart.getByText('268.4 MB', { selector: 'strong' })).toBeVisible();
    const segments = chart.getByRole('img', { name: 'Last hour' }).querySelector('path')?.getAttribute('d');
    expect(segments?.match(/[ML]/g)).toEqual(['M', 'L', 'M']);
    expect(chart.getByText('Last hour', { selector: 'p' })).toBeVisible();
  });

  it('shows RAM and CPU rankings for the sample selected on their respective chart', () => {
    const endTime = Date.now();
    renderOverview({
      ramHistory: {
        endTime,
        samples: [
          resourceSample(endTime - 15_000, {
            bytes: 256 * 2 ** 20,
            ramByName: [{ name: 'Apache', bytes: 256 * 2 ** 20 }],
            cpuPercent: 3.5,
            cpuByName: [{ name: 'Apache', percent: 3.5 }],
          }),
          resourceSample(endTime, {
            bytes: 128 * 2 ** 20,
            ramByName: [{ name: 'PHP', bytes: 128 * 2 ** 20 }],
            cpuPercent: 12.5,
            cpuByName: [{ name: 'PHP', percent: 12.5 }],
          }),
        ],
      },
    });
    const ranking = within(screen.getByRole('region', { name: 'RAM by module' }));
    expect(ranking.getByText('PHP')).toBeVisible();
    const ram = within(screen.getByRole('region', { name: 'Module RAM' }));
    fireEvent.change(ram.getByRole('slider', { name: 'Sample time' }), { target: { value: '0' } });
    expect(ram.getByText('268.4 MB', { selector: 'strong' })).toBeVisible();
    const metric = within(screen.getByRole('button', { name: 'RAM usage' }));
    expect(metric.getByText('134.2 MB')).toBeVisible();
    expect(ranking.getByText('Apache')).toBeVisible();
    expect(ranking.queryByText('PHP')).not.toBeInTheDocument();
    const cpu = within(screen.getByRole('region', { name: 'Module CPU' }));
    expect(cpu.getByText('Last hour · share of total CPU capacity', { selector: 'p' })).toBeVisible();
    const cpuRanking = within(screen.getByRole('region', { name: 'CPU by module' }));
    expect(cpu.getByText('12.5%', { selector: 'strong' })).toBeVisible();
    expect(cpuRanking.getByText('PHP')).toBeVisible();
    fireEvent.change(cpu.getByRole('slider', { name: 'Sample time' }), { target: { value: '0' } });
    expect(cpuRanking.getByText('Apache')).toBeVisible();
    expect(cpuRanking.getByText('3.5%')).toBeVisible();
    expect(cpuRanking.queryByText('PHP')).not.toBeInTheDocument();
  });

  it('shows add-on rankings for the selected sample after the processes exit', () => {
    const endTime = Date.now();
    const bytes = 64 * 2 ** 20;
    renderOverview({
      ramHistory: {
        endTime,
        samples: [
          resourceSample(
            endTime - 15_000,
            {},
            {
              bytes,
              ramByName: [{ name: 'Python', bytes }],
              cpuPercent: 2.5,
              cpuByName: [{ name: 'Python', percent: 2.5 }],
            },
          ),
          resourceSample(endTime, {}, { bytes: 0, cpuPercent: 0 }),
        ],
      },
    });

    for (const [chart, ranking, idle] of [
      ['Add-on RAM', 'RAM by add-on', 'No add-on processes in this sample'],
      ['Add-on CPU', 'CPU by add-on', 'No measured CPU load from add-on processes'],
    ]) {
      const results = within(screen.getByRole('region', { name: ranking }));
      expect(results.getByText(idle)).toBeVisible();
      const slider = within(screen.getByRole('region', { name: chart })).getByRole('slider');
      fireEvent.change(slider, { target: { value: '0' } });
      expect(results.getByText('Python')).toBeVisible();
    }
  });

  it('hides the add-on charts when their visible history has no running processes', () => {
    const endTime = Date.now();
    renderOverview({
      ramHistory: {
        endTime,
        samples: [
          resourceSample(endTime - 3_615_000, {}, { bytes: 1024, cpuPercent: 1 }),
          resourceSample(endTime - 15_000, { bytes: 1024 }),
          resourceSample(endTime, { bytes: 1024, cpuPercent: 1 }, { bytes: 0, cpuPercent: 0 }),
        ],
      },
    });
    expect(screen.queryByRole('region', { name: 'Add-on RAM' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Add-on CPU' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Module RAM' })).toBeVisible();
    expect(screen.getByRole('region', { name: 'Module CPU' })).toBeVisible();
  });

  it('groups actual backup sizes and project modification dates', async () => {
    const now = Math.floor(Date.now() / 1000);
    vi.spyOn(ospanel, 'listBackups').mockResolvedValue([
      { id: 'one', createdAt: now, sizeBytes: 1024, files: 1, kind: 'config', subject: null },
      { id: 'two', createdAt: now, sizeBytes: 3072, files: 2, kind: 'config', subject: null },
    ]);
    vi.spyOn(ospanel, 'getProjectActivity').mockResolvedValue([
      { domain: 'current.test', modifiedAt: now, lastFile: 'index.php', status: 'ready' },
      { domain: 'old.test', modifiedAt: now - 10 * 86400, lastFile: 'index.php', status: 'ready' },
    ]);
    renderOverview({
      installation: 'C:\\Example\\OSPanel',
      projects: ['current.test', 'old.test', 'unknown.test'].map((domain) => ({
        domain,
        path: `C:\\Example\\OSPanel\\home\\${domain}`,
        php: '8.4',
        type: 'PHP',
        ssl: false,
      })),
    });
    const backups = within(screen.getByRole('region', { name: 'Backup storage' }));
    expect((await backups.findByText('Configurations')).closest('li')).toHaveTextContent('4.1 KB');
    const projectActivity = within(screen.getByRole('region', { name: 'Project activity' }));
    const today = await projectActivity.findByText('Today');
    expect(today.closest('li')).toHaveTextContent('Today1');
    expect(projectActivity.getByText('current.test')).not.toBeVisible();
    fireEvent.click(today);
    expect(projectActivity.getByText('current.test')).toBeVisible();
    expect(projectActivity.getByText('More than a week ago').closest('li')).toHaveTextContent(
      'More than a week ago1',
    );
    expect(projectActivity.getByText('Date unknown').closest('li')).toHaveTextContent('Date unknown1');
  });

  it('formats backup sizes with localized decimal units', async () => {
    const now = Math.floor(Date.now() / 1000);
    vi.spyOn(ospanel, 'listBackups').mockResolvedValue([
      { id: 'one', createdAt: now, sizeBytes: 1250, files: 1, kind: 'config', subject: null },
      { id: 'two', createdAt: now, sizeBytes: 2_500_000, files: 1, kind: 'module', subject: null },
      { id: 'three', createdAt: now, sizeBytes: 42, files: 1, kind: 'project', subject: null },
    ]);
    const { props } = renderOverview({ installation: 'C:\\Example\\OSPanel' }, 'ru');
    const backups = within(screen.getByRole('region', { name: 'Объём резервных копий' }));
    expect(await backups.findByText('1,3 КБ')).toBeVisible();
    expect(backups.getByText('2,5 МБ')).toBeVisible();
    expect(backups.getByText('42 Б')).toBeVisible();
    fireEvent.click(backups.getByRole('button', { name: 'Объём резервных копий' }));
    expect(props.onNavigate).toHaveBeenCalledWith('backups');
  });
});
