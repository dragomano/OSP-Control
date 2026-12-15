import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App';
import type { LogSource } from '../src/ospanel';
import { projectLogSource } from '../src/projectWorkspace';

// Only the logs page reads are counted: they use maxLines = 300, whereas the
// "recent activity" tail on the overview reads the same file with maxLines = 60.
const logPageReads: string[] = [];
const phpLog = 'project-php/php.test/php.test/public/.user.ini|php-errors.log';
const logMocks = vi.hoisted(() => ({
  clearLogs: vi.fn(),
  fetchLogTail: vi.fn(),
  addSources: vi.fn(),
  waitForCatalog: vi.fn(),
}));
vi.mock('../src/ospanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/ospanel')>();
  const fixtureSources = async () => [...(await actual.listLogSources()), ...(logMocks.addSources() ?? [])];
  return {
    ...actual,
    clearLogs: logMocks.clearLogs,
    listLogSources: async () => {
      await logMocks.waitForCatalog();
      return fixtureSources();
    },
    findProjectLogSource: (async (project, target) =>
      projectLogSource(await fixtureSources(), project.path, target) ??
      null) satisfies typeof actual.findProjectLogSource,
    fetchLogTail: (source: string, maxLines = 300) => {
      if (maxLines === 300) logPageReads.push(source);
      return logMocks.fetchLogTail(source, maxLines) ?? actual.fetchLogTail(source, maxLines);
    },
  };
});

describe('Log cleanup', () => {
  let contents: Map<string, string[]>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ospanel.lang', 'en');
    logMocks.addSources.mockReset();
    logMocks.waitForCatalog.mockReset();
    contents = new Map([
      ['general.log', ['[09:41:00] [error] CURRENT_ERROR', '[09:41:01] [info] CURRENT_INFO']],
      ['Apache.log', ['[09:42:00] [info] OTHER_LOG']],
      ['domains/example.test_error.log', ['[09:43:00] [error] DOMAIN_ERROR']],
      [phpLog, ['[09:44:00] PHP Warning: CUSTOM_PHP_WARNING']],
    ]);
    logMocks.fetchLogTail
      .mockReset()
      .mockImplementation((source: string) => Promise.resolve(contents.get(source) ?? []));
    logMocks.clearLogs.mockReset().mockImplementation(async (source: string | null) => {
      if (source === null) {
        for (const key of contents.keys()) contents.set(key, []);
        return contents.size;
      }
      contents.set(source, []);
      return 1;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    logMocks.fetchLogTail.mockReset();
    logMocks.clearLogs.mockReset();
  });

  const openLogs = async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Logs' }));
    await screen.findByText('[error] CURRENT_ERROR');
  };
  const confirmCleanup = () => {
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /^Clear (current log|all logs)$/ }));
  };

  it('requires confirmation and clears the whole current file even with an active filter', async () => {
    await openLogs();
    fireEvent.change(screen.getByPlaceholderText('Filter log...'), { target: { value: 'CURRENT_ERROR' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear current log' }));
    expect(within(screen.getByRole('dialog')).getByText('logs/general.log')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(logMocks.clearLogs).not.toHaveBeenCalled();
    expect(screen.getByText('[error] CURRENT_ERROR')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clear current log' }));
    confirmCleanup();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(logMocks.clearLogs).toHaveBeenCalledExactlyOnceWith('general.log');
    expect(contents.get('general.log')).toEqual([]);
    expect(contents.get('Apache.log')).toHaveLength(1);
    expect(
      screen.getByText('The log is empty. New events will appear as the module runs.'),
    ).toBeInTheDocument();
  });

  it('clears domain and PHP logs and counts a shared PHP file once', async () => {
    logMocks.addSources.mockReturnValue([
      {
        name: 'project-php/php.test/api.php.test/api/.user.ini|php-errors.log',
        label: 'api.php.test php-errors.log',
        domain: true,
        projectPath: 'home/php.test/php-errors.log',
      },
    ] satisfies LogSource[]);
    await openLogs();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all logs' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Files: 4')).toBeInTheDocument();
    expect(dialog.getByText(/including custom PHP logs from \.user\.ini/)).toBeInTheDocument();
    confirmCleanup();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(logMocks.clearLogs).toHaveBeenCalledExactlyOnceWith(null);
    expect(screen.getByText('Logs cleared (files: 4)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'general.log' }));
    fireEvent.click(screen.getByRole('option', { name: 'example.test error' }));
    await waitFor(() => expect(screen.queryByText('[error] DOMAIN_ERROR')).not.toBeInTheDocument());
    expect(contents.get('domains/example.test_error.log')).toEqual([]);
    expect(contents.get(phpLog)).toEqual([]);
    expect(
      screen.getByText('The log is empty. New events will appear as the module runs.'),
    ).toBeInTheDocument();
  });

  it('confirms the project path and clears only the selected PHP log', async () => {
    await openLogs();
    fireEvent.click(screen.getByRole('button', { name: 'general.log' }));
    const picker = screen.getByRole('dialog');
    fireEvent.change(within(picker).getByRole('combobox'), { target: { value: 'php.test' } });
    fireEvent.click(await within(picker).findByRole('option', { name: 'php.test php-errors.log' }));
    expect(await screen.findByText('PHP Warning: CUSTOM_PHP_WARNING')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clear current log' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('php.test php-errors.log')).toBeInTheDocument();
    expect(dialog.getByText('home/php.test/php-errors.log')).toBeInTheDocument();
    expect(logMocks.clearLogs).not.toHaveBeenCalled();
    confirmCleanup();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(logMocks.clearLogs).toHaveBeenCalledExactlyOnceWith(phpLog);
    expect(
      screen.getByText((_, element) => element?.textContent === 'Log php.test php-errors.log cleared', {
        selector: '.toast',
      }),
    ).toBeInTheDocument();
    expect(contents.get(phpLog)).toEqual([]);
    expect(contents.get('general.log')).toHaveLength(2);
    expect(contents.get('domains/example.test_error.log')).toHaveLength(1);

    contents.set(phpLog, ['[09:45:00] PHP Warning: NEW_PHP_WARNING']);
    fireEvent.click(screen.getByRole('button', { name: 'Clear all logs' }));
    expect(within(screen.getByRole('dialog')).getByText('Files: 4')).toBeInTheDocument();
    confirmCleanup();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(contents.get(phpLog)).toEqual([]);
    expect(screen.queryByText('PHP Warning: NEW_PHP_WARNING')).not.toBeInTheDocument();
  });

  it('opens project logs before the full catalog is ready and preserves the configuration draft', async () => {
    const phpSource = 'project-php/my-shop/my-shop.test/public/.user.ini|php-errors.log';
    const accessSource = 'domains/MY-SHOP.TEST_access.LOG';
    const errorSource = 'domains/my-shop.test_error.log';
    logMocks.addSources.mockReturnValue([
      {
        name: phpSource,
        label: 'my-shop.test php-errors.log',
        domain: true,
        projectPath: 'home/my-shop/php-errors.log',
        php: { domain: 'my-shop.test', folder: 'my-shop', files: ['public/.user.ini'] },
      },
      { name: accessSource, label: 'my-shop.test access', domain: true },
      { name: errorSource, label: 'my-shop.test error', domain: true },
    ] satisfies LogSource[]);
    contents.set(phpSource, ['[09:49:00] PHP Warning: PROJECT_PHP']);
    contents.set(accessSource, ['[09:49:00] GET / 200']);
    contents.set(errorSource, ['[09:49:00] [error] PROJECT_WEB']);
    let finishCatalog!: () => void;
    logMocks.waitForCatalog.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishCatalog = resolve;
        }),
    );
    render(<App initialPage="projects" />);

    fireEvent.click(await screen.findByRole('button', { name: 'my-shop.test' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Configurations' }));
    fireEvent.click(screen.getByRole('button', { name: 'PHP' }));
    const draft = 'memory_limit=384M\n';
    fireEvent.change(await screen.findByRole('textbox', { name: 'Contents of public/.user.ini' }), {
      target: { value: draft },
    });

    for (const [action, label, content] of [
      ['Open PHP log', 'my-shop.test php-errors.log', 'PHP Warning: PROJECT_PHP'],
      ['Open access log', 'my-shop.test access', 'GET / 200'],
      ['Open error log', 'my-shop.test error', '[error] PROJECT_WEB'],
    ]) {
      fireEvent.click(screen.getByRole('button', { name: action }));
      expect(await screen.findByRole('button', { name: label })).toBeVisible();
      expect(await screen.findByText(content)).toBeVisible();
      if (action === 'Open PHP log') {
        expect(screen.getByRole('button', { name: 'Clear all logs' })).toBeDisabled();
        await act(async () => finishCatalog());
        expect(screen.getByRole('button', { name: 'Clear all logs' })).toBeEnabled();
      }
      fireEvent.click(screen.getByRole('button', { name: 'Projects' }));
      expect(screen.getByRole('textbox', { name: 'Contents of public/.user.ini' })).toHaveValue(draft);
    }
  });

  it('retains the log on failure and keeps confirmation available for retry', async () => {
    logMocks.clearLogs.mockRejectedValue(
      Object.assign(new Error('err.logLocked'), { params: { source: 'general.log' } }),
    );
    await openLogs();
    fireEvent.click(screen.getByRole('button', { name: 'Clear current log' }));
    confirmCleanup();
    await waitFor(() =>
      expect(
        within(screen.getByRole('dialog')).getByRole('button', { name: 'Clear current log' }),
      ).toBeEnabled(),
    );
    expect(screen.getByText('[error] CURRENT_ERROR')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent(
      'Could not automatically release log general.log for clearing.',
    );
    expect(
      screen.queryByText((_, element) => element?.textContent?.includes('Log general.log cleared') ?? false, {
        selector: '.toast',
      }),
    ).not.toBeInTheDocument();
  });

  it('refreshes files already cleared when a bulk operation reports partial failure', async () => {
    logMocks.clearLogs.mockImplementation(async () => {
      contents.set('general.log', []);
      throw Object.assign(new Error('err.logClearPartial'), {
        params: { count: '1', sources: 'Apache.log' },
      });
    });
    await openLogs();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all logs' }));
    confirmCleanup();
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(
      'Files cleared: 1. Failed to clear: Apache.log',
    );
    await waitFor(() => expect(screen.queryByText('[error] CURRENT_ERROR')).not.toBeInTheDocument());
    expect(contents.get('Apache.log')).toHaveLength(1);
    expect(screen.queryByText('Logs cleared (files: 4)')).not.toBeInTheDocument();
  });

  it('blocks repeat cleanup and source changes while the operation is running', async () => {
    let finish: (count: number) => void = () => {};
    logMocks.clearLogs.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );
    await openLogs();
    fireEvent.click(screen.getByRole('button', { name: 'Clear current log' }));
    confirmCleanup();
    expect(screen.getByRole('button', { name: 'Clearing…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'general.log' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Clear all logs' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Clearing…' }));
    expect(logMocks.clearLogs).toHaveBeenCalledTimes(1);
    await act(async () => {
      contents.set('general.log', []);
      finish(1);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('discards a poll started before cleanup instead of restoring stale events', async () => {
    await openLogs();
    let finishRead: (lines: string[]) => void = () => {};
    let deferNextRead = true;
    logMocks.fetchLogTail.mockImplementation((source: string, maxLines: number) => {
      if (maxLines === 300 && deferNextRead) {
        deferNextRead = false;
        return new Promise<string[]>((resolve) => {
          finishRead = resolve;
        });
      }
      return Promise.resolve(contents.get(source) ?? []);
    });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Auto-refresh' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear current log' }));
    confirmCleanup();
    await act(async () => {});
    await act(async () => {
      finishRead(['[09:50:00] [error] STALE_EVENT']);
    });
    expect(screen.queryByText('[error] STALE_EVENT')).not.toBeInTheDocument();
    expect(
      screen.getByText('The log is empty. New events will appear as the module runs.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Auto-refresh' })).toHaveClass('on');
  });

  it('blocks service commands until automatic cleanup and restart have completed', async () => {
    let finish: (count: number) => void = () => {};
    logMocks.clearLogs.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );
    await openLogs();
    fireEvent.click(screen.getByRole('button', { name: 'Clear current log' }));
    confirmCleanup();
    fireEvent.click(screen.getByRole('button', { name: 'Modules' }));
    expect(
      screen.getByRole('button', { name: 'The panel is restarting — actions are temporarily paused' }),
    ).toBeDisabled();
    await act(async () => {
      contents.set('general.log', []);
      finish(1);
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restart all' })).toBeEnabled());
    const logBadge = screen.getByText('general.log', { selector: '.ui-path-badge' });
    expect(logBadge.closest('.toast')).toHaveTextContent('Log general.log cleared');
  });
});

describe('Log source switching', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ospanel.lang', 'en');
    logMocks.fetchLogTail
      .mockReset()
      .mockImplementation(() => Promise.resolve(['[09:41:00] [error] CURRENT_ERROR']));
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    logMocks.fetchLogTail.mockReset();
  });

  const openLogs = async () => {
    const result = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Logs' }));
    await screen.findByText('[error] CURRENT_ERROR');
    return result;
  };
  const selectSource = (current: string, next: string) => {
    fireEvent.click(screen.getByRole('button', { name: current }));
    fireEvent.click(screen.getByRole('option', { name: next }));
  };

  it.each(['empty', 'failed'] as const)(
    'hides the previous source immediately while the next read is pending and then %s',
    async (outcome) => {
      const { container } = await openLogs();
      let finishRead: (lines: string[]) => void = () => {};
      let failRead: (error: Error) => void = () => {};
      logMocks.fetchLogTail.mockImplementation(
        () =>
          new Promise<string[]>((resolve, reject) => {
            finishRead = resolve;
            failRead = reject;
          }),
      );
      selectSource('general.log', 'Apache.log');
      expect(container.querySelectorAll('.log-line')).toHaveLength(0);
      expect(screen.getByRole('tab', { name: 'Errors 0' })).toBeInTheDocument();
      await act(async () => {
        if (outcome === 'empty') finishRead([]);
        else failRead(new Error('err.ioFailed'));
      });
      expect(container.querySelectorAll('.log-line')).toHaveLength(0);
      expect(
        screen.getByText('The log is empty. New events will appear as the module runs.'),
      ).toBeInTheDocument();
    },
  );

  it('ignores a late poll from the previous source after switching to an empty log', async () => {
    const { container } = await openLogs();
    let finishPoll: (lines: string[]) => void = () => {};
    logMocks.fetchLogTail.mockImplementation((source: string, maxLines: number) => {
      if (source === 'general.log' && maxLines === 300) {
        return new Promise<string[]>((resolve) => {
          finishPoll = resolve;
        });
      }
      return Promise.resolve([]);
    });
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Auto-refresh' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    selectSource('general.log', 'Apache.log');
    await act(async () => {});
    await act(async () => {
      finishPoll(['[09:42:00] [error] STALE_EVENT']);
    });
    expect(container.querySelectorAll('.log-line')).toHaveLength(0);
    expect(screen.queryByText('[error] STALE_EVENT')).not.toBeInTheDocument();
  });
});

describe('Logs page autorefresh toggle', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ospanel.lang', 'ru');
    logPageReads.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
  });

  const openLogs = async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Журналы' }));
    return screen.findByRole('button', { name: 'Автообновление' });
  };

  it('rereads the log tail every 5 seconds while enabled', async () => {
    const toggle = await openLogs();
    // The first read happens by itself when the tab opens: autorefresh is still off.
    expect(logPageReads.length).toBeGreaterThan(0);
    expect(toggle).not.toHaveClass('on');

    vi.useFakeTimers();
    fireEvent.click(toggle);
    expect(toggle).toHaveClass('on');

    const beforeTick = logPageReads.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(logPageReads.length).toBeGreaterThan(beforeTick);
  });

  it('stops polling when the toggle is switched back off', async () => {
    const toggle = await openLogs();

    vi.useFakeTimers();
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(toggle).not.toHaveClass('on');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    const afterSwitchOff = logPageReads.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(logPageReads.length).toBe(afterSwitchOff);
  });
});
