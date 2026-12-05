import { ChevronLeft, ChevronRight, Inbox, MailOpen, RefreshCw, Search, Trash2 } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { errorText, localeTag, useI18n } from '../../i18n';
import {
  askConfirm,
  deleteMail,
  listMail,
  type MailInbox,
  type MailMessage,
  type OsPanelProject,
  readMail,
} from '../../ospanel';
import { displayProjectDomain, normalizeProjectDomain } from '../../projectDomain';
import { Badge, Button, Input, Notice, Select } from '../ui';
import './mail.css';

type Selection = { source: string; id: string; subject: string; projectDomain?: string };
type Result<T> = { value: T } | { error: unknown };
type Filter = { query: string; projectDomain: string; page: number };
type MailDateFormatter = (date: Date) => string;

function MailNotice({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="mail-notice" role="status">
      <span className="mail-notice-icon">
        <Inbox size={23} aria-hidden="true" />
      </span>
      <h2>{title}</h2>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

function previewDocument(html: string): string {
  // Template contents are inert while parsing. Strip navigation before handing the result to the sandbox.
  const template = document.createElement('template');
  template.innerHTML = html;
  for (const element of template.content.querySelectorAll(
    'meta, base, script, link, iframe, object, embed, svg, math',
  )) {
    element.remove();
  }
  for (const link of template.content.querySelectorAll('a[href], area[href]')) {
    link.removeAttribute('href');
  }
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    </head><body>${template.innerHTML}</body></html>`;
}

function MailTime({ value, formatter }: { value: string; formatter: MailDateFormatter }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return <time dateTime={value}>{formatter(date)}</time>;
}

function MailProjectDomain({ domain }: { domain?: string }) {
  const { t } = useI18n();
  return domain ? (
    <Badge className="mail-project-domain" title={t('mail.projectDomain', { domain })}>
      {displayProjectDomain(domain)}
    </Badge>
  ) : null;
}

function MailBody({ message }: { message: MailMessage }) {
  const { t } = useI18n();
  const [mode, setMode] = useState(message.html ? 'html' : 'text');
  const document = useMemo(() => (message.html ? previewDocument(message.html) : ''), [message.html]);
  if (!message.html && !message.text) return <MailNotice title={t('mail.noBody')} />;
  return (
    <>
      {message.html && message.text && (
        <fieldset className="mail-formats" aria-label={t('mail.format')}>
          <Button
            type="button"
            variant="ghost"
            aria-pressed={mode === 'html'}
            onClick={() => setMode('html')}
          >
            {t('mail.html')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            aria-pressed={mode === 'text'}
            onClick={() => setMode('text')}
          >
            {t('mail.text')}
          </Button>
        </fieldset>
      )}
      {mode === 'html' ? (
        <div className="mail-html-surface">
          <iframe className="mail-html" title={t('mail.html')} sandbox="" srcDoc={document} />
        </div>
      ) : (
        <pre className="mail-text">{message.text}</pre>
      )}
    </>
  );
}

function MailReader({
  selection,
  formatter,
  onMessageRead,
  onMessageDeleted,
}: {
  selection: Selection;
  formatter: MailDateFormatter;
  onMessageRead: () => void;
  onMessageDeleted: (message: Selection) => void;
}) {
  const { t } = useI18n();
  const { source, id } = selection;
  const [result, setResult] = useState<Result<MailMessage> | null>(null);
  const [revision, setRevision] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Retrying the same message starts a new request.
  useEffect(() => {
    let cancelled = false;
    void readMail(source, id).then(
      (value) => {
        if (!cancelled) {
          setResult({ value });
          onMessageRead();
        }
      },
      (error: unknown) => {
        if (!cancelled) setResult({ error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [source, id, revision, onMessageRead]);

  const message = result && 'value' in result ? result.value : null;
  const subject = message?.subject || selection.subject || t('mail.noSubject');
  const remove = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      if (!(await askConfirm(t('mail.deleteConfirm', { subject }), t('common.confirmTitle')))) return;
      await deleteMail(source, id);
      onMessageDeleted(selection);
    } catch (error) {
      setDeleteError(error);
    } finally {
      setDeleting(false);
    }
  };
  const recipients = [
    ['mail.to', message?.to],
    ['mail.cc', message?.cc],
    ['mail.bcc', message?.bcc],
  ] as const;
  return (
    <>
      <header className="mail-message-header">
        <div className="mail-message-title">
          <div className="mail-message-subject">
            <h2>{subject}</h2>
            <MailProjectDomain domain={selection.projectDomain} />
          </div>
          <Button
            type="button"
            className="secondary-button"
            disabled={!result || deleting}
            onClick={() => void remove()}
          >
            <Trash2 size={14} aria-hidden="true" />
            {t('common.delete')}
          </Button>
        </div>
        {message && (
          <dl>
            <dt>{t('mail.from')}</dt>
            <dd>{message.from || t('mail.unknownSender')}</dd>
            {recipients.map(([label, values]) =>
              values?.length ? (
                <div key={label}>
                  <dt>{t(label)}</dt>
                  <dd>{values.join(', ')}</dd>
                </div>
              ) : null,
            )}
            <dt>{t('mail.received')}</dt>
            <dd>
              <MailTime value={message.receivedAt} formatter={formatter} />
            </dd>
          </dl>
        )}
        {deleteError != null && (
          <Notice className="mail-delete-error notice" role="alert">
            {errorText(t, deleteError, 'err.mailDeleteFailed')}
          </Notice>
        )}
      </header>
      {message && <MailBody message={message} />}
      {!result && <MailNotice title={t('common.loading')} />}
      {result && 'error' in result && (
        <MailNotice
          title={errorText(t, result.error, 'err.mailUnavailable')}
          action={
            <Button
              type="button"
              onClick={() => {
                setResult(null);
                setRevision((value) => value + 1);
              }}
            >
              {t('mail.refresh')}
            </Button>
          }
        />
      )}
    </>
  );
}

export function Mail({
  projects,
  onOpenModules,
  onMailChanged,
}: {
  projects: readonly Pick<OsPanelProject, 'domain'>[];
  onOpenModules: () => void;
  onMailChanged: () => void;
}) {
  const { t, lang } = useI18n();
  const [filter, setFilter] = useState<Filter>({ query: '', projectDomain: '', page: 0 });
  const [result, setResult] = useState<{ filter: Filter; data: Result<MailInbox> } | null>(null);
  const [selected, setSelected] = useState<Selection | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const domains = useMemo(() => {
    const options = new Set<string>();
    for (const project of projects) {
      const domain = normalizeProjectDomain(project.domain);
      if (domain) options.add(domain);
    }
    if (filter.projectDomain) options.add(filter.projectDomain);
    const collator = new Intl.Collator(localeTag(lang), { numeric: true });
    return [...options]
      .map((domain) => ({ domain, label: displayProjectDomain(domain) }))
      .sort((a, b) => collator.compare(a.label, b.label));
  }, [projects, lang, filter.projectDomain]);
  const formatter = useMemo(() => {
    const locale = localeTag(lang);
    const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long' });
    const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' });
    return (value: Date) => `${date.format(value)}, ${time.format(value)}`;
  }, [lang]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      setRefreshing(true);
      try {
        const value = await listMail(filter.page, filter.query.trim(), filter.projectDomain);
        if (cancelled) return;
        if (value.status === 'ready' && filter.page > 0 && filter.page * value.pageSize >= value.total) {
          setFilter({ ...filter, page: Math.max(0, Math.ceil(value.total / value.pageSize) - 1) });
          return;
        }
        setResult({ filter, data: { value } });
        setSelected((current) => {
          if (value.status !== 'ready' || value.source !== current?.source) return null;
          const message = value.messages.find(({ id }) => id === current.id);
          return message ? { ...current, projectDomain: message.projectDomain } : current;
        });
      } catch (error) {
        if (!cancelled) setResult({ filter, data: { error } });
      } finally {
        if (!cancelled) {
          setRefreshing(false);
          timer = setTimeout(() => void load(), 5000);
        }
      }
    }
    // Let typing settle before issuing a new search. Polling only runs while this page is mounted.
    timer = setTimeout(() => void load(), filter.query ? 250 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [filter]);

  const current =
    result?.filter.page === filter.page &&
    result.filter.query === filter.query &&
    result.filter.projectDomain === filter.projectDomain
      ? result.data
      : null;
  const inbox = current && 'value' in current ? current.value : null;
  const ready = inbox?.status === 'ready' ? inbox : null;
  const active = ready && selected?.source === ready.source ? selected : null;
  const filtering = Boolean(filter.query.trim() || filter.projectDomain);
  const changeFilter = (next: Filter) => {
    setSelected(null);
    setFilter(next);
  };
  const messageDeleted = ({ source, id }: Selection) => {
    setSelected((current) => (current?.source === source && current.id === id ? null : current));
    setResult(null);
    setFilter((current) => ({ ...current }));
    onMailChanged();
  };
  const refreshButton = (
    <Button
      type="button"
      className="secondary-button"
      disabled={refreshing}
      onClick={() => setFilter({ ...filter })}
    >
      <RefreshCw size={15} aria-hidden="true" />
      {t('mail.refresh')}
    </Button>
  );
  const modulesButton = (
    <Button type="button" variant="primary" className="primary-button callout-button" onClick={onOpenModules}>
      {t('mail.openModules')}
    </Button>
  );

  return (
    <section className="mail-page" aria-labelledby="mail-heading">
      <header className="mail-page-heading">
        <div>
          <h1 id="mail-heading">{t('nav.mail')}</h1>
          <p>{t('mail.description')}</p>
        </div>
        {refreshButton}
      </header>
      <div className="mail-workspace">
        {current && 'error' in current ? (
          <MailNotice title={t('mail.inboxUnavailable')} action={modulesButton}>
            {errorText(t, current.error, 'err.mailUnavailable')}
          </MailNotice>
        ) : inbox?.status === 'disabled' ? (
          <MailNotice title={t('mail.disabled')} action={modulesButton}>
            {t('mail.enableHint')}
          </MailNotice>
        ) : (
          <div className="mail-grid">
            <div className="mail-list">
              <div className="mail-list-header">
                <div className="mail-search">
                  <Search size={16} aria-hidden="true" />
                  <Input
                    embedded
                    type="search"
                    maxLength={256}
                    aria-label={t('mail.search')}
                    placeholder={t('mail.search')}
                    value={filter.query}
                    onChange={(event) => changeFilter({ ...filter, query: event.target.value, page: 0 })}
                  />
                </div>
                {domains.length > 0 && (
                  <Select
                    className="mail-domain-filter"
                    aria-label={t('mail.filterByDomain')}
                    value={filter.projectDomain}
                    onChange={(event) =>
                      changeFilter({ ...filter, projectDomain: event.target.value, page: 0 })
                    }
                  >
                    <option value="">{t('mail.allDomains')}</option>
                    {domains.map(({ domain, label }) => (
                      <option key={domain} value={domain}>
                        {label}
                      </option>
                    ))}
                  </Select>
                )}
              </div>
              {!ready ? (
                <p className="mail-list-empty" role="status">
                  {t('common.loading')}
                </p>
              ) : ready.messages.length === 0 ? (
                <p className="mail-list-empty" role="status">
                  {t(filtering ? 'mail.noMatches' : 'mail.empty')}
                </p>
              ) : (
                <ul className="mail-messages" aria-label={t('mail.inbox')}>
                  {ready.messages.map((message) => (
                    <li key={message.id}>
                      <Button
                        type="button"
                        variant="ghost"
                        className="mail-row"
                        aria-current={active?.id === message.id ? 'true' : undefined}
                        onClick={() =>
                          setSelected({
                            source: ready.source,
                            id: message.id,
                            subject: message.subject,
                            projectDomain: message.projectDomain,
                          })
                        }
                      >
                        <strong>{message.subject || t('mail.noSubject')}</strong>
                        <MailProjectDomain domain={message.projectDomain} />
                        <span>{message.from || t('mail.unknownSender')}</span>
                        <MailTime value={message.receivedAt} formatter={formatter} />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {ready && ready.total > 0 && (
                <footer className="mail-pagination">
                  <span>
                    {t('mail.range', {
                      first: filter.page * ready.pageSize + 1,
                      last: Math.min((filter.page + 1) * ready.pageSize, ready.total),
                      total: ready.total,
                    })}
                  </span>
                  <div>
                    <Button
                      type="button"
                      variant="ghost"
                      square
                      aria-label={t('mail.previous')}
                      disabled={filter.page === 0}
                      onClick={() => changeFilter({ ...filter, page: filter.page - 1 })}
                    >
                      <ChevronLeft size={17} aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      square
                      aria-label={t('mail.next')}
                      disabled={(filter.page + 1) * ready.pageSize >= ready.total}
                      onClick={() => changeFilter({ ...filter, page: filter.page + 1 })}
                    >
                      <ChevronRight size={17} aria-hidden="true" />
                    </Button>
                  </div>
                </footer>
              )}
            </div>
            <article className="mail-reader" aria-label={t('mail.reader')}>
              {active ? (
                <MailReader
                  key={`${active.source}:${active.id}`}
                  selection={active}
                  formatter={formatter}
                  onMessageRead={onMailChanged}
                  onMessageDeleted={messageDeleted}
                />
              ) : (
                <div className="mail-notice">
                  <span className="mail-notice-icon">
                    <MailOpen size={23} aria-hidden="true" />
                  </span>
                  <h2>{t(ready?.total === 0 && !filtering ? 'mail.waiting' : 'mail.selectMessage')}</h2>
                  {ready?.total === 0 && !filtering && <p>{t('mail.waitingHint')}</p>}
                </div>
              )}
            </article>
          </div>
        )}
      </div>
    </section>
  );
}
