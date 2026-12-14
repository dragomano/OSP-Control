import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import { highlightConfig } from '../../highlight';
import { useI18n } from '../../i18n';
import { cx, Textarea } from '../ui';
import './configEditor.css';

export function FileContentPlaceholder({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const loading = children == null;
  return (
    <div
      className={cx('config-editor file-content-placeholder', className)}
      role={loading ? 'status' : undefined}
      aria-busy={loading}
    >
      {children ?? <span>{t('common.loading')}</span>}
    </div>
  );
}

export function ConfigEditor({
  className,
  id,
  file,
  value,
  label,
  disabled,
  rows,
  service,
  onChange,
}: {
  className?: string;
  id?: string;
  file: string;
  value: string;
  label?: string;
  disabled?: boolean;
  rows?: number;
  service?: string;
  onChange?: (value: string) => void;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLPreElement>(null);
  const codeRef = useRef<HTMLElement>(null);
  const highlighted = useMemo(() => highlightConfig(file, value, service), [file, value, service]);

  useEffect(() => {
    const input = inputRef.current;
    const preview = previewRef.current;
    if (!input || !preview || typeof ResizeObserver === 'undefined') return;
    // Clip syntax highlighting to the textarea's client area so it cannot paint under the scrollbars.
    const observer = new ResizeObserver(() => {
      preview.style.width = `${input.clientWidth}px`;
      preview.style.height = `${input.clientHeight}px`;
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, []);

  return (
    <div className={cx('config-editor', className)} dir="ltr">
      <pre ref={previewRef} aria-hidden="true">
        <code
          ref={codeRef}
          className="hljs"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: highlightConfig escapes all source text before inserting token spans
          dangerouslySetInnerHTML={{ __html: `${highlighted}\n` }}
        />
      </pre>
      <Textarea
        ref={inputRef}
        code
        id={id}
        aria-label={label}
        value={value}
        rows={rows}
        disabled={disabled}
        readOnly={!onChange}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        wrap="off"
        onChange={onChange && ((event) => onChange(event.currentTarget.value))}
        onScroll={(event) => {
          const { scrollLeft, scrollTop } = event.currentTarget;
          if (codeRef.current) codeRef.current.style.translate = `${-scrollLeft}px ${-scrollTop}px`;
        }}
      />
    </div>
  );
}
