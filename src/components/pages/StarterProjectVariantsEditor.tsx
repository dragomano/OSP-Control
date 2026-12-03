import { ExternalLink, Plus, Trash2, X } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import { openInBrowser } from '../../ospanel';
import {
  type ComposerProjectVariant,
  type ComposerProjectVariants,
  composerProjectRepository,
  composerProjectSelection,
  validComposerProjectVariant,
} from '../../projectTemplates';
import type { Notify } from '../shared';
import {
  Actions,
  Button,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Field,
  Input,
  NoticeText,
  Table,
  Textarea,
} from '../ui';
import { editableStarterText, editStarterText, StarterOptionField } from './StarterEditorFields';

function StarterProjectVariantDialog({
  item,
  language,
  selections,
  onSave,
  onDelete,
  onClose,
}: {
  item?: ComposerProjectVariant;
  language: string;
  selections: Set<string>;
  onSave: (item: ComposerProjectVariant) => void;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const modal = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const dialog = modal.current;
    dialog?.showModal();
    nameInput.current?.focus();
    return () => dialog?.close();
  }, []);

  const close = () => {
    modal.current?.close();
    onClose();
  };
  const save = (data: FormData) => {
    const field = (name: string) => String(data.get(name) ?? '').trim();
    const localized = (name: 'label' | 'hint') => {
      const previous = item?.[name];
      return String(data.get(name) ?? '') === editableStarterText(previous, language)
        ? previous
        : editStarterText(previous, language, field(name));
    };
    const next = {
      package: field('package'),
      label: localized('label'),
      repository: field('repository') || undefined,
      hint: localized('hint'),
      version: field('version') || undefined,
    };
    if (next.repository && !composerProjectRepository(next.repository)) {
      setError('starter.variantRepositoryInvalid');
      return;
    }
    if (!validComposerProjectVariant(next) || selections.has(composerProjectSelection(next))) {
      setError('starter.projectVariantsInvalid');
      return;
    }
    close();
    onSave(next);
  };

  return (
    <dialog
      className="starter-variant-modal"
      aria-labelledby={titleId}
      ref={modal}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <form
        className="modal-window"
        onInput={() => setError('')}
        onSubmit={(event) => {
          event.preventDefault();
          save(new FormData(event.currentTarget));
        }}
      >
        <DialogHeader className="modal-head">
          <h3 className="modal-title" id={titleId}>
            {t(item ? 'starter.variantEditTitle' : 'starter.variantAddTitle')}
          </h3>
          <Button
            type="button"
            className="icon-button"
            variant="ghost"
            square
            aria-label={t('common.close')}
            onClick={close}
          >
            <X size={16} />
          </Button>
        </DialogHeader>
        <DialogBody className="modal-body">
          <Field>
            <span>{t('starter.variantName')}</span>
            <Input ref={nameInput} name="label" defaultValue={editableStarterText(item?.label, language)} />
          </Field>
          <Field>
            <span>{t('starter.variantPackage')}</span>
            <Input
              name="package"
              defaultValue={item?.package}
              required
              maxLength={128}
              placeholder="vendor/package"
              spellCheck={false}
            />
          </Field>
          <Field>
            <span>{t('starter.variantRepositoryUrl')}</span>
            <Input
              name="repository"
              type="url"
              defaultValue={item?.repository}
              maxLength={512}
              placeholder="https://"
              spellCheck={false}
            />
          </Field>
          <Field>
            <span>{t('starter.variantHint')}</span>
            <Textarea name="hint" rows={3} defaultValue={editableStarterText(item?.hint, language)} />
          </Field>
          <details className="starter-variant-version" open={item?.version ? true : undefined}>
            <summary>{t('starter.variantVersion')}</summary>
            <Input
              name="version"
              defaultValue={item?.version}
              maxLength={128}
              aria-label={t('starter.variantVersion')}
              spellCheck={false}
            />
          </details>
          {error && (
            <NoticeText role="alert" className="workspace-error">
              {t(error)}
            </NoticeText>
          )}
        </DialogBody>
        <DialogFooter className="modal-foot">
          {onDelete && (
            <Button
              type="button"
              className="secondary-button"
              onClick={() => {
                close();
                onDelete();
              }}
            >
              <Trash2 size={14} />
              {t('common.delete')}
            </Button>
          )}
          <Actions className="row-actions">
            <Button type="button" className="secondary-button" onClick={close}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" className="primary-button" variant="primary">
              {t(item ? 'common.save' : 'common.add')}
            </Button>
          </Actions>
        </DialogFooter>
      </form>
    </dialog>
  );
}

export function StarterProjectVariantsEditor({
  value,
  change,
  language,
  disabled,
  notify,
}: {
  value: ComposerProjectVariants;
  change: (value: ComposerProjectVariants) => void;
  language: string;
  disabled: boolean;
  notify: Notify;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<{ index?: number } | null>(null);
  const updateItems = (items: ComposerProjectVariant[]) => change({ ...value, items });
  const editIndex = editing?.index;
  return (
    <>
      {(['label', 'baseLabel'] as const).map((key) => (
        <StarterOptionField
          key={key}
          label={t(key === 'label' ? 'starter.projectVariantLabel' : 'starter.baseProjectLabel')}
          value={editableStarterText(value[key], language)}
          disabled={disabled}
          onChange={(text) => change({ ...value, [key]: editStarterText(value[key], language, text) })}
        />
      ))}
      <section className="starter-variant-catalog" aria-label={t('starter.projectVariants')}>
        <div className="starter-variant-header">
          <h3>{t('starter.projectVariants')}</h3>
          <Button
            variant="primary"
            type="button"
            className="primary-button"
            disabled={disabled || value.items.length >= 64}
            onClick={() => setEditing({})}
          >
            <Plus size={14} />
            {t('common.add')}
          </Button>
        </div>
        {value.items.length > 0 && (
          <Table className="starter-variant-table">
            <thead>
              <tr>
                <th scope="col">{t('starter.variantName')}</th>
                <th scope="col">{t('starter.variantPackage')}</th>
                <th scope="col">{t('starter.variantRepository')}</th>
                <th scope="col" aria-label={t('common.actions')} />
              </tr>
            </thead>
            <tbody>
              {value.items.map((item, index) => {
                const name = editableStarterText(item.label, language);
                const packageName = typeof item.package === 'string' ? item.package : '';
                const displayName = typeof name === 'string' && name.trim() ? name : packageName;
                const repository = composerProjectRepository(item.repository);
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the manifest stores these editable rows in order without IDs
                  <tr key={index}>
                    <th scope="row">{displayName}</th>
                    <td>
                      <code>{packageName}</code>
                    </td>
                    <td>
                      {repository ? (
                        <a
                          className="starter-variant-link"
                          href={repository.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={t('starter.variantRepository')}
                          title={repository.href}
                          onClick={(event) => {
                            event.preventDefault();
                            void openInBrowser(repository.href).catch((error) =>
                              notify(errorText(t, error, 'starter.variantRepositoryFailed')),
                            );
                          }}
                        >
                          <ExternalLink size={16} aria-hidden="true" />
                        </a>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>
                      <Button
                        type="button"
                        className="secondary-button"
                        disabled={disabled}
                        onClick={() => setEditing({ index })}
                        aria-label={t('starter.variantEditNamed', { name: displayName })}
                      >
                        {t('starter.variantEditAction')}
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </section>
      {editing && (
        <StarterProjectVariantDialog
          item={editIndex === undefined ? undefined : value.items[editIndex]}
          language={language}
          selections={
            new Set(
              value.items
                .filter((item, index) => index !== editIndex && validComposerProjectVariant(item))
                .map(composerProjectSelection),
            )
          }
          onClose={() => setEditing(null)}
          onSave={(item) =>
            updateItems(
              editIndex === undefined
                ? [...value.items, item]
                : value.items.map((current, index) => (index === editIndex ? item : current)),
            )
          }
          onDelete={
            editIndex === undefined
              ? undefined
              : () => updateItems(value.items.filter((_, index) => index !== editIndex))
          }
        />
      )}
    </>
  );
}
