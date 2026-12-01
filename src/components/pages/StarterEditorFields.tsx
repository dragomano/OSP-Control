import { Plus, Trash2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useI18n } from '../../i18n';
import { type StarterText, starterText } from '../../projectTemplates';
import { Button, FormRow, Input, Textarea } from '../ui';
import { ToggleSwitch } from '../widgets/ToggleSwitch';

export const formatList = (items: string[]) => items.join('\n');
export const parseList = (value: string) =>
  value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
export const formatMap = (map: Record<string, string>) =>
  Object.entries(map)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
export const parseMap = (value: string): Record<string, string> =>
  Object.fromEntries(
    value.split('\n').flatMap((line) => {
      const separator = line.indexOf('=');
      const key = separator < 0 ? '' : line.slice(0, separator).trim();
      return key ? [[key, line.slice(separator + 1).trim()]] : [];
    }),
  );

export function editableStarterText(text: StarterText | undefined, language: string): string {
  return (typeof text === 'object' ? text[language] : undefined) ?? starterText(text, language);
}

export const editStarterText = (
  text: StarterText | undefined,
  language: string,
  value: string,
): StarterText =>
  typeof text === 'object'
    ? { ...text, [language]: value }
    : language === 'en'
      ? value
      : { en: text ?? '', [language]: value };

export function DraftTextarea({
  label,
  value,
  disabled,
  rows = 3,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  rows?: number;
  onChange: (value: string) => string;
}) {
  const [draft, setDraft] = useState({ text: value, canonical: value });
  return (
    <FormRow className="workspace-setting">
      <b>{label}</b>
      <Textarea
        className="starter-textarea"
        aria-label={label}
        disabled={disabled}
        rows={rows}
        value={value === draft.canonical ? draft.text : value}
        onChange={(event) => {
          const text = event.target.value;
          setDraft({ text, canonical: onChange(text) });
        }}
      />
    </FormRow>
  );
}

export function StarterRows<T>({
  label,
  rows,
  disabled,
  add,
  change,
  children,
  canRemove,
}: {
  label: string;
  rows: T[];
  disabled: boolean;
  add: () => T;
  change: (rows: T[]) => void;
  children: (row: T, update: (row: T) => void) => ReactNode;
  canRemove?: (row: T) => boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="starter-rows">
      <h3>{label}</h3>
      {rows.map((row, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the editable identifiers are not stable while typing
        <div className="starter-edit-row" key={index}>
          {children(row, (next) => change(rows.map((current, i) => (i === index ? next : current))))}
          <Button
            type="button"
            className="secondary-button"
            disabled={disabled || (canRemove && !canRemove(row))}
            onClick={() => change(rows.filter((_, i) => i !== index))}
          >
            <Trash2 size={14} />
            {t('common.delete')}
          </Button>
        </div>
      ))}
      <Button
        type="button"
        className="secondary-button"
        disabled={disabled}
        onClick={() => change([...rows, add()])}
      >
        <Plus size={14} />
        {t('common.add')}
      </Button>
    </div>
  );
}

export function StarterOptionField({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <FormRow className="workspace-setting">
      <b>{label}</b>
      <Input
        className="starter-input"
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormRow>
  );
}

export function StarterOptionSwitch({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <FormRow className="workspace-setting">
      <b>{label}</b>
      <ToggleSwitch label={label} checked={checked} disabled={disabled} onChange={onChange} />
    </FormRow>
  );
}
