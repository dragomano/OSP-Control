import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logs } from '../src/components/tables/Logs';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';

const t = makeTranslator(embeddedDict('en'), embeddedDict('en'));
const plural = makePlural(t, 'en', embeddedDict('en'));
const repeatedLines = [
  '[09:41:00] [error] REPEATED_ERROR',
  '[09:41:00] [error] REPEATED_ERROR',
  '[09:41:01] [warning] REPEATED_WARNING',
  '[09:41:01] [warning] REPEATED_WARNING',
  '[09:41:02] [info] READY',
];
const logs = (lines: string[], source = 'general.log') => (
  <I18nContext.Provider value={{ lang: 'en', t, plural }}>
    <Logs
      notify={vi.fn()}
      sources={[
        { name: 'general.log', label: 'general.log', domain: false },
        { name: 'Apache.log', label: 'Apache.log', domain: false },
      ]}
      source={source}
      onSourceChange={vi.fn()}
      lines={lines}
      auto={false}
      onAutoChange={vi.fn()}
      clearing={false}
      blocked={false}
      onClear={vi.fn()}
    />
  </I18nContext.Provider>
);
const displayedLines = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('.log-line code'), (line) => line.textContent);
const selectLevel = (level: 'all' | 'error' | 'warning') =>
  fireEvent.click(
    screen.getByRole('tab', {
      name: level === 'all' ? 'All events' : level === 'error' ? /^Errors / : /^Warnings /,
    }),
  );

afterEach(() => cleanup());

describe('Log filter rendering', () => {
  it('supports arrow-key tab selection and connects each tab to the log panel', () => {
    render(logs(repeatedLines));
    const all = screen.getByRole('tab', { name: 'All events' });
    all.focus();
    fireEvent.keyDown(all, { key: 'ArrowRight' });
    const errors = screen.getByRole('tab', { name: /^Errors / });
    expect(errors).toHaveFocus();
    expect(errors).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', errors.id);
    fireEvent.keyDown(errors, { key: 'End' });
    expect(screen.getByRole('tab', { name: /^Warnings / })).toHaveFocus();
    fireEvent.keyDown(screen.getByRole('tab', { name: /^Warnings / }), { key: 'Home' });
    expect(all).toHaveFocus();
  });

  it('keeps source prefix search independent of the filter for log contents', () => {
    const { container } = render(logs(repeatedLines));
    fireEvent.change(screen.getByPlaceholderText('Filter log...'), {
      target: { value: 'REPEATED_ERROR' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'general.log' }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'A' } });
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByRole('option', { name: 'Apache.log' })).toBeInTheDocument();
    expect(displayedLines(container)).toEqual(['[error] REPEATED_ERROR', '[error] REPEATED_ERROR']);
    expect(screen.getByPlaceholderText('Filter log...')).toHaveValue('REPEATED_ERROR');
  });

  it('copies only the visible error with its timestamp and merged details', () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      render(
        logs([
          '[09:41:00] [info] Starting Apache',
          '[09:41:01] | ERROR',
          '[09:41:01] | Message: Apache failed to start',
          '[09:41:01] | Reason: Port in use',
          '[09:41:02] [error] Redis unavailable',
        ]),
      );
      selectLevel('error');
      fireEvent.change(screen.getByPlaceholderText('Filter log...'), { target: { value: 'Apache' } });
      fireEvent.click(screen.getByRole('button', { name: t('logs.copyAria') }));

      expect(writeText).toHaveBeenCalledExactlyOnceWith('[09:41:01] Apache failed to start — Port in use');
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('preserves genuine repetitions without accumulating rows across filter switches', () => {
    const { container } = render(logs(repeatedLines));
    for (let cycle = 0; cycle < 10; cycle += 1) {
      selectLevel('error');
      expect(displayedLines(container)).toEqual(['[error] REPEATED_ERROR', '[error] REPEATED_ERROR']);
      selectLevel('warning');
      expect(displayedLines(container)).toEqual(['[warning] REPEATED_WARNING', '[warning] REPEATED_WARNING']);
      selectLevel('all');
      expect(displayedLines(container)).toEqual(repeatedLines.map((line) => line.slice(11)));
    }
  });

  it('removes every row when a repeated filtered log is replaced by an empty source', () => {
    const { container, rerender } = render(logs(repeatedLines));
    selectLevel('error');
    selectLevel('warning');
    rerender(logs([], 'Apache.log'));
    for (const level of ['warning', 'error', 'all'] as const) {
      selectLevel(level);
      expect(displayedLines(container)).toEqual([]);
      expect(screen.getByText(t('logs.emptyLog'))).toBeInTheDocument();
    }
    rerender(logs(repeatedLines));
    selectLevel('error');
    expect(displayedLines(container)).toHaveLength(2);
  });

  it('keeps search results and row counts correct after tail updates', () => {
    const { container, rerender } = render(logs(repeatedLines));
    selectLevel('error');
    rerender(logs([...repeatedLines.slice(1), '[09:41:03] [error] NEW_ERROR']));
    expect(displayedLines(container)).toEqual(['[error] REPEATED_ERROR', '[error] NEW_ERROR']);
    fireEvent.change(screen.getByPlaceholderText('Filter log...'), { target: { value: 'NEW_ERROR' } });
    expect(displayedLines(container)).toEqual(['[error] NEW_ERROR']);
    selectLevel('warning');
    expect(displayedLines(container)).toEqual([]);
    fireEvent.change(screen.getByPlaceholderText('Filter log...'), { target: { value: '' } });
    expect(displayedLines(container)).toEqual(['[warning] REPEATED_WARNING', '[warning] REPEATED_WARNING']);
    rerender(logs([]));
    expect(displayedLines(container)).toEqual([]);
  });
});
