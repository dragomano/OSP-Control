import { ChevronRight, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { highlightConfig } from '../../highlight';
import { errorText, useI18n } from '../../i18n';
import { exportProjectDocker, type OsPanelProject, previewProjectDocker } from '../../ospanel';
import type { DockerExportOptions, DockerExportPreview } from '../../projectDocker';
import { displayProjectDomain } from '../../projectDomain';
import { useDismiss } from '../shared';
import {
  Actions,
  Button,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPanel,
  Field,
  Select,
  Textarea,
} from '../ui';
import './dockerExport.css';

type FileDraft = { original: string; text: string };

function DockerExportFileEditor({
  filename,
  original,
  text,
  readOnly,
  onChange,
}: {
  filename: string;
  original: string;
  text: string;
  readOnly: boolean;
  onChange: (text: string) => void;
}) {
  const codeRef = useRef<HTMLElement>(null);
  const highlighted = useMemo(() => highlightConfig(filename, text), [filename, text]);

  return (
    <div className="docker-export-editor" dir="ltr">
      <pre className="hljs" aria-hidden="true">
        <code
          ref={codeRef}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: highlightConfig escapes all source text
          dangerouslySetInnerHTML={{ __html: highlighted }}
        />
      </pre>
      <Textarea
        code
        aria-label={filename}
        value={text}
        rows={Math.min(14, Math.max(3, original.split('\n').length))}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        readOnly={readOnly}
        onChange={(event) => onChange(event.currentTarget.value)}
        onScroll={(event) => {
          const { scrollLeft, scrollTop } = event.currentTarget;
          if (codeRef.current) codeRef.current.style.translate = `${-scrollLeft}px ${-scrollTop}px`;
        }}
      />
    </div>
  );
}

export function DockerExportDialog({ project, onClose }: { project: OsPanelProject; onClose: () => void }) {
  const { t } = useI18n();
  const titleId = useId();
  const windowRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [options, setOptions] = useState<DockerExportOptions>({ source: 'applied' });
  const [drafts, setDrafts] = useState<Record<string, Record<string, FileDraft>>>({});
  const [result, setResult] = useState<{ options: DockerExportOptions; preview: DockerExportPreview }>();
  const [failure, setFailure] = useState<{ options: DockerExportOptions; cause: unknown }>();
  const [saveError, setSaveError] = useState<unknown>();
  const [saved, setSaved] = useState('');
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const preview = result?.options === options ? result.preview : undefined;
  const previewError = failure?.options === options ? failure : undefined;
  const draftKey = JSON.stringify([project.domain, project.path, options.source, options.database]);
  const fileDrafts = drafts[draftKey];
  const files = preview ? Object.entries(preview.files) : [];
  files.sort(([left], [right]) => Number(right === 'compose.yaml') - Number(left === 'compose.yaml'));

  const dismiss = () => {
    if (!pending.current) onClose();
  };
  useDismiss(windowRef, dismiss);
  useEffect(() => closeRef.current?.focus(), []);
  useEffect(() => {
    let current = true;
    void previewProjectDocker(project, options).then(
      (preview) => {
        if (current) setResult({ options, preview });
      },
      (cause: unknown) => {
        if (current) setFailure({ options, cause });
      },
    );
    return () => {
      current = false;
    };
  }, [project, options]);

  const changeOptions = (next: DockerExportOptions) => {
    setSaved('');
    setSaveError(undefined);
    setOptions(next);
  };
  const editFile = (filename: string, original: string, text: string) => {
    setDrafts((previous) => {
      const edited = { ...previous[draftKey] };
      if (text === original) delete edited[filename];
      else edited[filename] = { original: edited[filename]?.original ?? original, text };
      return { ...previous, [draftKey]: edited };
    });
  };
  const write = async () => {
    if (pending.current || !preview || saved) return;
    pending.current = true;
    setSaving(true);
    setSaveError(undefined);
    try {
      const edits = Object.fromEntries(
        files.flatMap(([filename, original]) => {
          const draft = fileDrafts?.[filename];
          return draft && draft.text !== original ? [[filename, draft.text]] : [];
        }),
      );
      setSaved(await exportProjectDocker(project, options, preview.revision, edits));
    } catch (cause) {
      setSaveError(cause);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  return (
    <DialogOverlay className="modal-overlay">
      <DialogPanel
        ref={windowRef}
        className="modal-window docker-export-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <DialogHeader className="modal-head">
          <h3 className="modal-title" id={titleId}>
            {t('dockerExport.title')} · {displayProjectDomain(project.domain)}
          </h3>
          <Button
            ref={closeRef}
            variant="ghost"
            square
            type="button"
            className="icon-button"
            disabled={saving}
            onClick={dismiss}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </Button>
        </DialogHeader>
        <DialogBody className="modal-body docker-export-body">
          <div className="docker-export-options">
            <Field className="module-select">
              <span>{t('dockerExport.source')}</span>
              <Select
                value={options.source}
                disabled={saving || !!saved}
                onChange={(event) =>
                  changeOptions({ ...options, source: event.target.value === 'saved' ? 'saved' : 'applied' })
                }
              >
                <option value="applied">{t('dockerExport.applied')}</option>
                <option value="saved">{t('dockerExport.saved')}</option>
              </Select>
            </Field>
            {!!result?.preview.databaseChoices.length && (
              <Field className="module-select">
                <span>{t('dockerExport.database')}</span>
                <Select
                  value={options.database ?? 'auto'}
                  disabled={saving || !!saved}
                  onChange={(event) =>
                    changeOptions({
                      ...options,
                      database: event.target.value === 'auto' ? undefined : event.target.value,
                    })
                  }
                >
                  <option value="auto">{t('dockerExport.autoDatabase')}</option>
                  <option value="">{t('dockerExport.noDatabase')}</option>
                  {result.preview.databaseChoices.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
          {previewError && <p role="alert">{errorText(t, previewError.cause, 'err.dockerExportFailed')}</p>}
          {!preview && !previewError && <p role="status">{t('dockerExport.loading')}</p>}
          {preview && (
            <>
              <p className="docker-export-hint">
                {t(
                  preview.source === 'applied'
                    ? 'dockerExport.sourceAppliedHint'
                    : 'dockerExport.sourceSavedHint',
                )}
              </p>
              <section className="docker-export-warnings" aria-label={t('dockerExport.warnings')}>
                <h4>{t('dockerExport.warnings')}</h4>
                <ol className="steps steps-vertical">
                  {preview.warnings.map(({ code, params }) => (
                    <li className="step" key={code + JSON.stringify(params)}>
                      {t(code, params)}
                    </li>
                  ))}
                </ol>
              </section>
              <section className="docker-export-files" aria-label={t('dockerExport.files')}>
                <h4>{t('dockerExport.files')}</h4>
                <p className="docker-export-hint">{t('dockerExport.filesHint')}</p>
                {files.map(([filename, original]) => {
                  const draft = fileDrafts?.[filename];
                  const text = draft?.text ?? original;
                  const edited = text !== original;
                  return (
                    <details className="docker-export-file" key={filename}>
                      <summary>
                        <ChevronRight size={15} aria-hidden="true" />
                        <code>{filename}</code>
                        {edited && <span>{t('dockerExport.fileEdited')}</span>}
                      </summary>
                      <div className="docker-export-file-body">
                        {edited && draft?.original !== original && (
                          <p className="docker-export-hint" role="status">
                            {t('dockerExport.fileRefreshed')}
                          </p>
                        )}
                        <DockerExportFileEditor
                          filename={filename}
                          original={original}
                          text={text}
                          readOnly={saving || !!saved}
                          onChange={(next) => editFile(filename, original, next)}
                        />
                        {edited && (
                          <Button
                            type="button"
                            className="secondary-button"
                            disabled={saving || !!saved}
                            onClick={() => editFile(filename, original, original)}
                          >
                            {t('dockerExport.fileReset')}
                          </Button>
                        )}
                      </div>
                    </details>
                  );
                })}
              </section>
            </>
          )}
          {saveError !== undefined && <p role="alert">{errorText(t, saveError, 'err.dockerExportFailed')}</p>}
          {saved && <p role="status">{t('dockerExport.success', { path: saved })}</p>}
        </DialogBody>
        <DialogFooter className="modal-foot">
          <code className="modal-path">{preview?.output}</code>
          <Actions className="row-actions">
            {(previewError || saveError !== undefined) && (
              <Button
                type="button"
                className="secondary-button"
                disabled={saving}
                onClick={() => changeOptions({ ...options })}
              >
                {t('dockerExport.refresh')}
              </Button>
            )}
            <Button type="button" className="secondary-button" disabled={saving} onClick={dismiss}>
              {t('common.close')}
            </Button>
            <Button
              type="button"
              variant="primary"
              className="primary-button"
              disabled={!preview || saving || !!saved}
              onClick={() => void write()}
            >
              {t('dockerExport.save')}
            </Button>
          </Actions>
        </DialogFooter>
      </DialogPanel>
    </DialogOverlay>
  );
}
