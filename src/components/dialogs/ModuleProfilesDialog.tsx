import {
  ArrowUpRight,
  Check,
  Copy,
  FileCode2,
  FolderOpen,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { highlightConfig } from '../../highlight';
import { errorText, useI18n } from '../../i18n';
import {
  type ModuleProfiles,
  type ProfileDocument,
  profileNameExists,
  validProfileName,
} from '../../moduleProfiles';
import {
  askConfirm,
  createModuleProfile,
  deleteModuleProfile,
  isDesktopApp,
  listModuleProfiles,
  openFileExternally,
  openProjectFolder,
  readModuleProfile,
  readProfileFile,
  renameModuleProfile,
  saveProfileFile,
} from '../../ospanel';
import {
  fields,
  type PhpChanges,
  phpTemplate,
  readPhpIni,
  validatePhpField,
  writePhpIni,
} from '../../phpIni';
import { type Notify, type Service, useDismiss } from '../shared';
import {
  Actions,
  Badge,
  Button,
  DialogOverlay,
  DialogPanel,
  EmptyState,
  Field,
  Input,
  NoticeText,
  Select,
  Textarea,
} from '../ui';
import { RowMenu } from '../widgets/RowMenu';
import './moduleProfiles.css';
import { PhpIniEditor } from './PhpIniEditor';

export function ModuleProfilesDialog({
  service,
  blocked,
  notify,
  onClose,
  onActivate,
  onBusyChange,
}: {
  service: Service;
  blocked: boolean;
  notify: Notify;
  onClose: () => void;
  onActivate: (profile: string) => Promise<void>;
  onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const [list, setList] = useState<ModuleProfiles | null>(null);
  const [selected, setSelected] = useState('');
  const [document, setDocument] = useState<ProfileDocument | null>(null);
  const [file, setFile] = useState('settings.ini');
  const [original, setOriginal] = useState<string | null>(null);
  const [draft, setSource] = useState('');
  const [changes, setChanges] = useState<PhpChanges>({});
  const [mode, setMode] = useState<'edit' | 'create' | 'rename'>('edit');
  const [name, setName] = useState('');
  const [base, setBase] = useState('');
  const [copyData, setCopyData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [backup, setBackup] = useState('');
  const pending = useRef(false);
  const confirming = useRef(false);
  const request = useRef(0);
  const windowRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const php = /^PHP-\d+\.\d+$/.test(service.name);
  const savedIni = useMemo(
    () =>
      php && file.toLowerCase() === phpTemplate && original !== null
        ? readPhpIni(original, service.name, document?.phpExtensions)
        : null,
    [php, file, original, service.name, document?.phpExtensions],
  );
  const ini = useMemo(
    () =>
      savedIni && draft !== original ? readPhpIni(draft, service.name, document?.phpExtensions) : savedIni,
    [savedIni, draft, original, service.name, document?.phpExtensions],
  );
  const invalid = fields.some((key) => changes[key] !== undefined && validatePhpField(key, changes[key]));
  const content = useMemo(
    () => (ini && Object.keys(changes).length ? writePhpIni(ini, changes) : draft),
    [ini, changes, draft],
  );
  const dirty = original !== null && (content !== original || invalid);
  const locked = busy || blocked || loading;
  const profile = list?.profiles.find((item) => item.name === selected);
  const selectedBase = list?.profiles.find((item) => item.name === base);
  const exists = list ? profileNameExists(list.profiles, name.trim()) : false;
  const nameValid = validProfileName(name.trim()) && !exists;
  const visual = ini && mode === 'edit';
  const externalFile =
    document && original !== null && (visual || file === 'settings.ini')
      ? `${document.path}/${file}`.replace(/\//g, '\\')
      : null;
  const openLabel = t('profiles.openExternal', { file });
  const desktop = isDesktopApp();
  const title = t(visual ? 'phpIni.title' : 'profiles.title', { name: service.name });
  const edit = (next: PhpChanges) => {
    setChanges(next);
    setMessage('');
  };
  const setDraft = (source: string) => {
    setSource(source);
    edit({});
  };

  const confirm = async (question: string) => {
    if (confirming.current) return false;
    confirming.current = true;
    const focused = window.document.activeElement;
    try {
      const accepted = await askConfirm(question, t('common.confirmTitle'));
      if (!accepted && focused instanceof HTMLElement && windowRef.current?.contains(focused)) {
        focused.focus();
      }
      return accepted;
    } finally {
      confirming.current = false;
    }
  };
  const discard = async () => !dirty || confirm(t('profiles.discard'));
  const dismiss = async () => {
    if (!pending.current && !confirming.current && !blocked && (await discard())) onClose();
  };
  useDismiss(windowRef, () => void dismiss());

  useEffect(() => {
    const previous = window.document.activeElement;
    windowRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  useEffect(() => {
    if (mode !== 'edit') nameRef.current?.focus();
  }, [mode]);

  const open = async (next: string, nextFile?: string) => {
    const id = ++request.current;
    setSelected(next);
    setOriginal(null);
    setDraft('');
    setDocument(null);
    setLoading(true);
    setError('');
    setMode('edit');
    try {
      const doc = await readModuleProfile(service.name, next);
      if (id !== request.current) return;
      setDocument(doc);
      const target =
        nextFile ??
        (php ? doc.files.find((item) => item.name.toLowerCase() === phpTemplate)?.name : undefined) ??
        'settings.ini';
      setFile(target);
      const text = await readProfileFile(service.name, next, target);
      if (id !== request.current) return;
      setOriginal(text);
      setDraft(text);
    } catch (error) {
      if (id === request.current) setError(errorText(t, error, 'err.profileFailed'));
    } finally {
      if (id === request.current) setLoading(false);
    }
  };
  const reload = async (preferred?: string) => {
    const next = await listModuleProfiles(service.name);
    setList(next);
    const choice =
      next.profiles.find((p) => p.name === preferred)?.name ??
      next.profiles.find((p) => p.name === next.active)?.name ??
      next.profiles[0]?.name;
    if (choice) await open(choice);
    else {
      setLoading(false);
      setSelected('');
      setDocument(null);
      setOriginal(null);
    }
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: load on module changes; changing translator/callback identities must not discard edits
  useEffect(() => {
    void reload().catch((error) => {
      setError(errorText(t, error, 'err.profileFailed'));
      setLoading(false);
    });
    return () => {
      request.current += 1;
    };
  }, [service.name]);

  const run = async (operation: () => Promise<void>, mutation = true) => {
    if (pending.current || blocked) return;
    pending.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    if (mutation) onBusyChange(true);
    try {
      await operation();
    } catch (error) {
      setError(errorText(t, error, 'err.profileFailed'));
    } finally {
      if (mutation) onBusyChange(false);
      pending.current = false;
      setBusy(false);
    }
  };
  const startCreate = async () => {
    if (locked || !(await discard())) return;
    setDraft(original ?? '');
    setMode('create');
    setName('');
    setBase(selected || list?.profiles[0]?.name || '$factory');
    setCopyData(Boolean(profile?.hasData && !list?.factoryData));
    setError('');
    setMessage('');
  };
  const save = () => {
    if (locked || !dirty || invalid || original === null) return;
    void run(async () => {
      const saved = await saveProfileFile(service.name, selected, file, original, content);
      setOriginal(saved.content);
      setDraft(saved.content);
      setBackup(saved.backupPath);
      setMessage(t('profiles.saved'));
    });
  };
  const createOrRename = () => {
    if (locked || !nameValid || !list) return;
    void (async () => {
      if (
        mode === 'create' &&
        copyData &&
        selectedBase?.hasData &&
        !(await confirm(t('profiles.copyDataConfirm', { name: service.name })))
      )
        return;
      await run(async () => {
        if (mode === 'rename') await renameModuleProfile(service.name, selected, name.trim());
        else await createModuleProfile(service.name, name.trim(), base, base === '$factory', copyData);
        await reload(name.trim());
        setMessage(t(mode === 'rename' ? 'profiles.renamed' : 'profiles.created'));
      });
    })();
  };
  const remove = async () => {
    if (locked || !profile || profile.builtin || selected === list?.active) return;
    // One question even with a dirty draft: deleting the profile discards the edits,
    // so the warning is part of the delete confirmation instead of a second dialog.
    const confirmed = await confirm(
      t(dirty ? 'profiles.deleteDirtyConfirm' : 'profiles.deleteConfirm', { profile: selected }),
    );
    if (!confirmed) return;
    await run(async () => {
      const path = await deleteModuleProfile(service.name, selected);
      await reload();
      setBackup(path);
      setMessage(t('profiles.deleted'));
    });
  };
  const activate = async () => {
    if (locked || dirty || !list?.online) return;
    if (!(await confirm(t('profiles.activateConfirm', { profile: selected, name: service.name })))) return;
    await run(async () => {
      await onActivate(selected);
      await reload(selected);
      setMessage(t('profiles.activated', { profile: selected }));
    }, false);
  };
  const select = async (next: string, nextFile?: string) => {
    if (!locked && (await discard())) {
      setMessage('');
      await open(next, nextFile);
    }
  };
  const rename = async () => {
    if (locked || !(await discard())) return;
    setDraft(original ?? '');
    setMode('rename');
    setName(selected);
    setError('');
    setMessage('');
  };

  const code = (
    <ProfileCode file={file} module={service.name} content={content} disabled={locked} onChange={setDraft} />
  );
  return (
    <DialogOverlay className="modal-overlay">
      <DialogPanel
        size="lg"
        className={`modal-window profiles-window${visual ? ' php-profile' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={windowRef}
        onKeyDown={(event) => {
          if (event.key !== 'Tab') return;
          const controls = windowRef.current?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)',
          );
          if (!controls?.length) return;
          const first = controls[0],
            last = controls[controls.length - 1];
          if (event.shiftKey && event.target === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && event.target === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <header className="modal-head profiles-head">
          <div>
            <h3 className="modal-title">{title}</h3>
            <p className="modal-hint">{visual ? document?.path : t('profiles.subtitle')}</p>
          </div>
          <Button
            variant="ghost"
            square
            type="button"
            className="icon-button"
            disabled={busy || blocked}
            onClick={() => void dismiss()}
            aria-label={t('common.close')}
          >
            <X size={17} />
          </Button>
        </header>
        <div className="profiles-layout">
          <aside className="profiles-sidebar" aria-label={t('profiles.list')}>
            <span className="profiles-list-label">{t('profiles.list')}</span>
            {list?.profiles.map((item) => (
              <Button
                selected={Boolean(selected === item.name && mode === 'edit')}
                variant="ghost"
                type="button"
                className={`profiles-item ${selected === item.name && mode === 'edit' ? 'selected' : ''}`}
                disabled={locked}
                key={item.name}
                onClick={() => void select(item.name)}
                aria-pressed={selected === item.name && mode === 'edit'}
              >
                <b>{item.name}</b>
                <span>
                  {t(
                    item.name === list.active
                      ? 'profiles.active'
                      : item.builtin
                        ? 'profiles.builtin'
                        : 'profiles.custom',
                  )}
                </span>
              </Button>
            ))}
            <Button
              type="button"
              className="secondary-button profiles-action"
              disabled={locked || !list || (!list.profiles.length && !list.factoryAvailable)}
              onClick={() => void startCreate()}
            >
              <Plus size={14} />
              {t('common.create')}
            </Button>
            <Button
              type="button"
              variant="primarySoft"
              className="profiles-action"
              disabled={locked}
              onClick={() => {
                void (async () => {
                  if (await discard()) await run(() => reload(selected), false);
                })();
              }}
            >
              <RefreshCw size={14} />
              {t('profiles.reload')}
            </Button>
          </aside>
          <section className="profiles-content" aria-busy={busy || loading}>
            {!list?.online && list && <p className="profiles-note">{t('profiles.offline')}</p>}
            {mode === 'edit' ? (
              <>
                {selected && (
                  <div className="profiles-editor-heading">
                    <h4>{selected}</h4>
                    {profile?.builtin && <Badge className="profiles-badge">{t('profiles.builtin')}</Badge>}
                    {selected === list?.active && (
                      <Badge className="profiles-badge active">{t('profiles.active')}</Badge>
                    )}
                    {dirty && <Badge className="profiles-badge changed">{t('profiles.changed')}</Badge>}
                    {visual && document && (
                      <Select
                        className="php-profile-file"
                        aria-label={t('profiles.files')}
                        value={file}
                        disabled={locked}
                        onChange={(event) => {
                          const target = event.currentTarget.value;
                          event.currentTarget.value = file;
                          void select(selected, target);
                        }}
                      >
                        {document.files.map((item) => (
                          <option key={item.name} value={item.name}>
                            {item.name}
                          </option>
                        ))}
                      </Select>
                    )}
                    <div className="profiles-editor-actions">
                      {externalFile && (
                        <Button
                          type="button"
                          variant="ghost"
                          className="text-button"
                          aria-label={openLabel}
                          title={desktop ? openLabel : t('err.desktopOnly')}
                          disabled={locked || !desktop}
                          onClick={() =>
                            void openFileExternally(externalFile).catch((error) =>
                              notify(errorText(t, error, 'configs.toastFileFailed')),
                            )
                          }
                        >
                          <ArrowUpRight size={15} />
                          {t('common.open')}
                        </Button>
                      )}
                      <RowMenu
                        topLayer
                        entries={[
                          {
                            label: t('profiles.copy'),
                            icon: Copy,
                            disabled: locked,
                            onSelect: () => void startCreate(),
                          },
                          {
                            label: t('profiles.rename'),
                            icon: Pencil,
                            disabled:
                              locked || profile?.builtin || selected === list?.active || !list?.online,
                            onSelect: () => void rename(),
                          },
                          {
                            label: t('profiles.delete'),
                            icon: Trash2,
                            danger: true,
                            disabled:
                              locked || profile?.builtin || selected === list?.active || !list?.online,
                            onSelect: () => void remove(),
                          },
                        ]}
                      />
                    </div>
                  </div>
                )}
                {document && !visual && (
                  <>
                    <div className="profiles-path">{document.path}</div>
                    <fieldset className="workspace-file-tabs profiles-files" aria-label={t('profiles.files')}>
                      {document.files.map((item) => (
                        <Button
                          selected={Boolean(item.name === file)}
                          variant="ghost"
                          type="button"
                          disabled={locked}
                          className={item.name === file ? 'selected' : undefined}
                          aria-pressed={item.name === file}
                          key={item.name}
                          onClick={() => void select(selected, item.name)}
                        >
                          <FileCode2 size={13} />
                          {item.name}
                        </Button>
                      ))}
                    </fieldset>
                  </>
                )}
                {loading ? (
                  <EmptyState className="empty-note">{t('common.loading')}</EmptyState>
                ) : (
                  original !== null &&
                  (ini && savedIni ? (
                    <PhpIniEditor
                      ini={ini}
                      savedValues={savedIni.values}
                      changes={changes}
                      onChange={edit}
                      disabled={locked}
                      invalid={invalid}
                    >
                      {code}
                    </PhpIniEditor>
                  ) : (
                    code
                  ))
                )}
              </>
            ) : (
              <form
                className="profiles-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  createOrRename();
                }}
              >
                <h4>{t(mode === 'rename' ? 'profiles.rename' : 'profiles.new')}</h4>
                <Field className="module-select">
                  {t('profiles.name')}
                  <Input
                    ref={nameRef}
                    value={name}
                    disabled={locked}
                    onChange={(event) => setName(event.target.value)}
                    maxLength={100}
                    autoComplete="off"
                  />
                  <span className="select-hint">{t('profiles.nameHint')}</span>
                </Field>
                {name && (!validProfileName(name.trim()) || exists) && (
                  <span className="profiles-error" role="alert">
                    {t(exists ? 'err.profileExists' : 'err.profileName')}
                  </span>
                )}
                {mode === 'create' && (
                  <>
                    <Field className="module-select">
                      {t('profiles.base')}
                      <Select
                        value={base}
                        disabled={locked}
                        onChange={(event) => {
                          const value = event.target.value;
                          setBase(value);
                          setCopyData(
                            Boolean(
                              value !== '$factory' &&
                                list?.profiles.find((p) => p.name === value)?.hasData &&
                                !list?.factoryData,
                            ),
                          );
                        }}
                      >
                        {list?.profiles.map((p) => (
                          <option value={p.name} key={p.name}>
                            {p.name}
                          </option>
                        ))}
                        {list?.factoryAvailable && <option value="$factory">{t('profiles.factory')}</option>}
                      </Select>
                    </Field>
                    {(selectedBase?.hasData || list?.factoryData) && (
                      <Field className="module-select">
                        {t('profiles.data')}
                        <Select
                          value={String(copyData)}
                          disabled={locked || base === '$factory'}
                          onChange={(event) => setCopyData(event.target.value === 'true')}
                        >
                          <option value="false" disabled={!list?.factoryData && selectedBase?.hasData}>
                            {t('profiles.cleanData')}
                          </option>
                          <option value="true" disabled={!selectedBase?.hasData || base === '$factory'}>
                            {t('profiles.copyData')}
                          </option>
                        </Select>
                        <span className="select-hint">{t('profiles.dataHint')}</span>
                      </Field>
                    )}
                    <p className="profiles-note">{t('profiles.createHint')}</p>
                  </>
                )}
                {mode === 'rename' && <p className="profiles-note">{t('profiles.renameHint')}</p>}
                <Actions className="row-actions">
                  <Button
                    variant="primary"
                    type="submit"
                    className="primary-button"
                    disabled={locked || !nameValid}
                  >
                    <Plus size={14} />
                    {t(mode === 'rename' ? 'profiles.rename' : 'common.create')}
                  </Button>
                  <Button
                    type="button"
                    className="secondary-button"
                    disabled={busy || blocked}
                    onClick={() => setMode('edit')}
                  >
                    {t('common.cancel')}
                  </Button>
                </Actions>
              </form>
            )}
            <div className="profiles-feedback">
              {mode === 'edit' && original !== null && !(visual && (message || error)) && (
                <div className="profiles-safety">
                  <ShieldCheck size={14} />
                  {t('profiles.backupHint')}
                </div>
              )}
              {error && (
                <NoticeText className="profiles-error" role="alert">
                  {error}
                </NoticeText>
              )}
              {message && (
                <p className="profiles-note" role="status">
                  {message}
                </p>
              )}
              {backup && (
                <Button
                  variant="ghost"
                  type="button"
                  className="text-button profiles-backup"
                  aria-label={t('profiles.openBackup')}
                  title={`${t('profiles.openBackup')}\n${backup}`}
                  onClick={() =>
                    void openProjectFolder(backup).catch((error) =>
                      notify(errorText(t, error, 'err.profileFailed')),
                    )
                  }
                >
                  <FolderOpen size={14} />
                  <span>{t('profiles.openBackup')}</span>
                </Button>
              )}
            </div>
          </section>
        </div>
        {mode === 'edit' && (
          <footer className="modal-foot profiles-foot">
            <span className="modal-path">{t('profiles.saveHint')}</span>
            <Actions className="row-actions">
              <Button
                type="button"
                className="secondary-button"
                disabled={locked || dirty || !selected || !list?.online}
                onClick={() => void activate()}
              >
                <Layers size={14} />
                {t(selected === list?.active ? 'profiles.apply' : 'profiles.activate')}
              </Button>
              <Button
                variant="primary"
                type="button"
                className="primary-button"
                disabled={locked || !dirty || invalid}
                onClick={save}
              >
                <Check size={14} />
                {t('common.save')}
              </Button>
            </Actions>
          </footer>
        )}
      </DialogPanel>
    </DialogOverlay>
  );
}

function ProfileCode({
  file,
  module,
  content,
  disabled,
  onChange,
}: {
  file: string;
  module: string;
  content: string;
  disabled: boolean;
  onChange: (content: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLPreElement>(null);
  const codeRef = useRef<HTMLElement>(null);
  const highlighted = useMemo(() => highlightConfig(file, content, module), [file, content, module]);
  useEffect(() => {
    const input = inputRef.current;
    const preview = previewRef.current;
    if (!input || !preview || typeof ResizeObserver === 'undefined') return;
    // Keep highlighted text out of the transparent scrollbar tracks as either scrollbar appears or disappears.
    const observer = new ResizeObserver(() => {
      preview.style.width = `${input.clientWidth}px`;
      preview.style.height = `${input.clientHeight}px`;
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="profiles-code editor-preview" dir="ltr">
      <pre ref={previewRef} aria-hidden="true">
        <code
          ref={codeRef}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: highlightConfig escapes all source text
          dangerouslySetInnerHTML={{ __html: `${highlighted}\n` }}
        />
      </pre>
      <Textarea
        ref={inputRef}
        code
        aria-label={t('workspace.fileContent', { file })}
        value={content}
        disabled={disabled}
        spellCheck={false}
        wrap="off"
        onChange={(event) => onChange(event.target.value)}
        onScroll={(event) => {
          const { scrollLeft, scrollTop } = event.currentTarget;
          if (codeRef.current) codeRef.current.style.translate = `${-scrollLeft}px ${-scrollTop}px`;
        }}
      />
    </div>
  );
}
