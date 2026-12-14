import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Mail } from '../src/components/pages/Mail';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import { askConfirm, deleteMail, listMail, type MailInbox, type MailMessage, readMail } from '../src/ospanel';

vi.mock('../src/ospanel', () => ({
  askConfirm: vi.fn(),
  deleteMail: vi.fn(),
  listMail: vi.fn(),
  readMail: vi.fn(),
}));

const dict = embeddedDict('en');
const t = makeTranslator(dict, dict);
const message: MailMessage = {
  id: 'fixture-1',
  subject: 'Preview is ready',
  from: 'Fixture <sender@example.test>',
  to: ['reader@example.test'],
  cc: [],
  bcc: [],
  receivedAt: '2026-11-25T07:01:00Z',
  html: '<p>Hello</p><meta http-equiv="refresh" content="0;url=https://example.test"><a href="https://example.test">Link</a>',
  text: 'The plain text body',
};

function renderMail(onMailChanged = vi.fn()) {
  const onOpenModules = vi.fn();
  render(
    <I18nContext.Provider value={{ lang: 'en', t, plural: makePlural(t, 'en', dict) }}>
      <Mail
        projects={[{ domain: 'other.test' }, { domain: 'shop.test' }]}
        onOpenModules={onOpenModules}
        onMailChanged={onMailChanged}
      />
    </I18nContext.Provider>,
  );
  return onOpenModules;
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('offers module settings when mail capture is disabled', async () => {
  vi.mocked(listMail).mockResolvedValue({ status: 'disabled' });
  const openModules = renderMail();
  expect(await screen.findByText(/enable either mailpit or smtp4dev/i)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Open Modules' }));
  expect(openModules).toHaveBeenCalledOnce();
  expect(readMail).not.toHaveBeenCalled();
});

it('opens a message in a sandbox and lets the user read its plain text', async () => {
  vi.mocked(listMail).mockResolvedValue({
    status: 'ready',
    source: 'active',
    total: 1,
    pageSize: 30,
    messages: [message],
  });
  vi.mocked(readMail).mockResolvedValue(message);
  const onMessageRead = vi.fn();
  renderMail(onMessageRead);
  fireEvent.click(await screen.findByRole('button', { name: /preview is ready/i }));
  const frame = await screen.findByTitle('HTML preview');
  expect(frame).toHaveAttribute('sandbox', '');
  const doc = frame.getAttribute('srcdoc');
  expect(doc).toContain("default-src 'none'");
  expect(doc).toContain('<p>Hello</p>');
  expect(doc).not.toMatch(/http-equiv="refresh"|href=/);
  expect(readMail).toHaveBeenCalledWith('active', message.id);
  expect(onMessageRead).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Plain text' }));
  expect(screen.getByText(message.text)).toBeVisible();
});

it('shows the project under the subject in both panes until the match becomes ambiguous', async () => {
  const projectDomain = 'shop.test';
  const inbox: MailInbox = {
    status: 'ready',
    source: 'active',
    total: 1,
    pageSize: 30,
    messages: [{ ...message, projectDomain }],
  };
  const list = vi.mocked(listMail);
  list.mockResolvedValue(inbox);
  vi.mocked(readMail).mockResolvedValue(message);
  renderMail();
  const row = await screen.findByRole('button', { name: /preview is ready/i });
  const inboxList = within(screen.getByRole('list', { name: 'Inbox' }));
  expect(within(row).getByText(projectDomain)).toBeVisible();
  fireEvent.click(row);
  const reader = within(screen.getByRole('article'));
  expect(await reader.findByText(projectDomain)).toBeVisible();
  expect(await reader.findByTitle('HTML preview')).toBeVisible();

  list.mockResolvedValue({ ...inbox, messages: [message] });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => {
    expect(inboxList.queryByText(projectDomain)).not.toBeInTheDocument();
    expect(reader.queryByText(projectDomain)).not.toBeInTheDocument();
  });
  expect(reader.getByTitle('HTML preview')).toBeVisible();
});

it('clears the reader when the active module changes and searches from the first page', async () => {
  const list = vi.mocked(listMail);
  list.mockResolvedValue({ status: 'ready', source: 'first', total: 31, pageSize: 30, messages: [message] });
  vi.mocked(readMail).mockResolvedValue({ ...message, html: '' });
  renderMail();
  fireEvent.click(await screen.findByRole('button', { name: /preview is ready/i }));
  expect(await screen.findByText(message.text)).toBeVisible();
  list.mockResolvedValue({ status: 'ready', source: 'second', total: 31, pageSize: 30, messages: [message] });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(screen.queryByText(message.text)).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(1, '', ''));
  list.mockResolvedValue({ status: 'ready', source: 'second', total: 0, pageSize: 30, messages: [] });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } });
  expect(await screen.findByText('No messages match your search.')).toBeVisible();
  expect(list).toHaveBeenLastCalledWith(0, 'missing', '');
  expect(within(screen.getByRole('article')).getByText('Select a message to read it')).toBeVisible();
});

it('filters by a local project from the first page and keeps the text search', async () => {
  const projectDomain = 'shop.test';
  const tagged = { ...message, projectDomain };
  const other = { ...message, id: 'fixture-2', subject: 'Another project', projectDomain: 'other.test' };
  const inbox: MailInbox = {
    status: 'ready',
    source: 'active',
    total: 32,
    pageSize: 30,
    messages: [tagged, other],
  };
  const list = vi.mocked(listMail);
  list.mockResolvedValue(inbox);
  renderMail();
  await screen.findByRole('button', { name: /another project/i });
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(1, '', ''));

  const filter = screen.getByRole('combobox', { name: 'Filter by project domain' });
  list.mockResolvedValue({ ...inbox, messages: [tagged], total: 1 });
  fireEvent.change(filter, { target: { value: projectDomain } });
  expect(await screen.findByRole('button', { name: /preview is ready/i })).toBeVisible();
  expect(list).toHaveBeenLastCalledWith(0, '', projectDomain);
  expect(screen.queryByRole('button', { name: /another project/i })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();

  list.mockResolvedValue({ ...inbox, total: 0, messages: [] });
  const search = screen.getByRole('searchbox', { name: t('mail.search') });
  expect(search).toHaveAttribute('maxlength', '256');
  fireEvent.change(search, { target: { value: 'absent' } });
  expect(await screen.findByText('No messages match your search.')).toBeVisible();
  expect(list).toHaveBeenLastCalledWith(0, 'absent', projectDomain);
  fireEvent.click(screen.getByRole('button', { name: t('common.clearSearch') }));
  expect(search).toHaveValue('');
  expect(search).toHaveFocus();
  expect(screen.queryByRole('button', { name: t('common.clearSearch') })).toBeNull();
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(0, '', projectDomain));
  fireEvent.change(search, { target: { value: 'absent' } });
  fireEvent.change(filter, { target: { value: '' } });
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(0, 'absent', ''));
});

it('deletes only the selected message after confirmation and refreshes the inbox and badge', async () => {
  const list = vi.mocked(listMail);
  const another = { ...message, id: 'fixture-2', subject: 'Another message' };
  list.mockResolvedValue({
    status: 'ready',
    source: 'active',
    total: 2,
    pageSize: 30,
    messages: [message, another],
  });
  vi.mocked(readMail).mockResolvedValue(message);
  vi.mocked(askConfirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  vi.mocked(deleteMail).mockImplementation(async () => {
    list.mockResolvedValue({
      status: 'ready',
      source: 'active',
      total: 1,
      pageSize: 30,
      messages: [another],
    });
  });
  const onMailChanged = vi.fn();
  renderMail(onMailChanged);
  fireEvent.click(await screen.findByRole('button', { name: /preview is ready/i }));
  await screen.findByTitle('HTML preview');
  const remove = screen.getByRole('button', { name: 'Delete' });
  fireEvent.click(remove);
  await waitFor(() => expect(remove).toBeEnabled());
  expect(deleteMail).not.toHaveBeenCalled();
  expect(askConfirm).toHaveBeenCalledWith(expect.stringContaining(message.subject), 'Confirmation');

  fireEvent.click(remove);
  await waitFor(() => expect(deleteMail).toHaveBeenCalledExactlyOnceWith('active', message.id));
  expect(await screen.findByRole('button', { name: /another message/i })).toBeVisible();
  expect(screen.queryByRole('button', { name: /preview is ready/i })).not.toBeInTheDocument();
  expect(screen.getByText('Select a message to read it')).toBeVisible();
  expect(onMailChanged).toHaveBeenCalledTimes(2);
});

it('lets the user delete a message whose preview failed and shows deletion errors in place', async () => {
  vi.mocked(listMail).mockResolvedValue({
    status: 'ready',
    source: 'active',
    total: 1,
    pageSize: 30,
    messages: [message],
  });
  vi.mocked(readMail).mockRejectedValue(new Error('err.mailTooLarge'));
  vi.mocked(askConfirm).mockResolvedValue(true);
  vi.mocked(deleteMail).mockRejectedValue(new Error('err.mailDeleteFailed'));
  renderMail();
  fireEvent.click(await screen.findByRole('button', { name: /preview is ready/i }));
  expect(await screen.findByText('This message is too large to preview.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete the message.');
  expect(screen.getByRole('button', { name: /preview is ready/i })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
});
