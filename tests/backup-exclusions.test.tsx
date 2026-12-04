import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BACKUP_EXCLUSIONS_KEY } from '../src/backupExclusions';
import { BackupExclusions } from '../src/components/widgets/BackupExclusions';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';

const dict = embeddedDict('en');
const t = makeTranslator(dict, dict);
function renderEditor() {
  return render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: makePlural(t, 'en', dict) }}>
      <BackupExclusions />
    </I18nContext.Provider>,
  );
}
const enter = (value: string) => {
  fireEvent.change(screen.getByRole('textbox', { name: 'Folder name' }), { target: { value } });
  const button = screen.getByRole('button', { name: 'Add' });
  button.focus();
  fireEvent.click(button);
};

afterEach(() => {
  cleanup();
  localStorage.removeItem(BACKUP_EXCLUSIONS_KEY);
});

describe('backup exclusion settings', () => {
  it('loads a saved custom list without reintroducing defaults', () => {
    localStorage.setItem(BACKUP_EXCLUSIONS_KEY, '[".git"]');
    renderEditor();
    expect(screen.getByRole('button', { name: 'Remove .git' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove vendor' })).not.toBeInTheDocument();
    enter('cache');
    expect(JSON.parse(localStorage.getItem(BACKUP_EXCLUSIONS_KEY) ?? 'null')).toEqual(['.git', 'cache']);
  });

  it('starts with removable defaults and supports an empty list across navigation', () => {
    const view = renderEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Remove node_modules' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove vendor' }));
    expect(screen.getByRole('status')).toHaveTextContent('No exclusions');
    view.unmount();
    renderEditor();
    expect(screen.getByRole('status')).toHaveTextContent('No exclusions');
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('adds trimmed folder names by button and Enter, and rejects duplicates', () => {
    renderEditor();
    const input = screen.getByRole('textbox', { name: 'Folder name' });
    enter(' .git ');
    expect(screen.getByRole('button', { name: 'Remove .git' })).toBeInTheDocument();
    expect(input).toHaveFocus();
    enter('VENDOR');
    expect(screen.getByRole('alert')).toHaveTextContent('already in the list');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'cache' } });
    const form = input.closest('form');
    if (!form) throw new Error('Missing folder form');
    fireEvent.submit(form);
    expect(screen.getByRole('button', { name: 'Remove cache' })).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['', '   '])('focuses the folder field without adding a blank name (%j)', (name) => {
    renderEditor();
    enter(name);
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();
    expect(screen.getByRole('textbox', { name: 'Folder name' })).toHaveFocus();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(localStorage.getItem(BACKUP_EXCLUSIONS_KEY)).toBeNull();
  });

  it.each(['../cache', 'C:\\cache', '..', '.', 'cache*', 'NUL', 'cache.'])(
    'rejects invalid name %s',
    (name) => {
      renderEditor();
      enter(name);
      expect(screen.getByRole('alert')).toHaveTextContent('without a path');
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    },
  );
});
