import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Mail } from '../src/components/pages/Mail';
import { embeddedDict, I18nContext, makePlural, makeTranslator } from '../src/i18n';
import { askConfirm, deleteMail, listMail, type MailMessage, readMail } from '../src/ospanel';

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
      <Mail onOpenModules={onOpenModules} onMailChanged={onMailChanged} />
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
  await waitFor(() => expect(list).toHaveBeenLastCalledWith(1, ''));
  list.mockResolvedValue({ status: 'ready', source: 'second', total: 0, pageSize: 30, messages: [] });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } });
  expect(await screen.findByText('No messages match your search.')).toBeVisible();
  expect(list).toHaveBeenLastCalledWith(0, 'missing');
  expect(within(screen.getByRole('article')).getByText('Select a message to read it')).toBeVisible();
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
