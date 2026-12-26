import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import type { StarterInstall, StarterManifest, StarterText } from '../../projectTemplates';
import { FormRow, Select } from '../ui';
import {
  DraftTextarea,
  editableStarterText,
  editStarterText,
  formatList,
  formatMap,
  parseList,
  parseMap,
  StarterOptionField,
  StarterOptionSwitch,
  StarterRows,
} from './StarterEditorFields';

type Setup = NonNullable<StarterInstall['setup']>;
type NodeTools = NonNullable<StarterManifest['nodeTools']>;
type EditorProps<T> = {
  value: T;
  change: (value: T) => void;
  language: string;
  disabled: boolean;
};

export function StarterSetupEditor({
  value,
  change,
  language,
  disabled,
  requestEditor,
}: EditorProps<Setup> & {
  requestEditor: ReactNode;
}) {
  const { t } = useI18n();
  const field = (key: string, text: string, update: (value: string) => void) => (
    <StarterOptionField
      key={key}
      label={t(`starter.${key}`)}
      value={text}
      disabled={disabled}
      onChange={update}
    />
  );
  const localized = (key: 'databaseHint' | 'done' | 'invalidInput', label: string) =>
    field(label, editableStarterText(value[key], language), (text) =>
      change({ ...value, [key]: editStarterText(value[key], language, text) }),
    );
  return (
    <>
      {localized('databaseHint', 'setupDatabaseHint')}
      {localized('done', 'setupDone')}
      {localized('invalidInput', 'setupInvalidInput')}
      <StarterRows<Setup['fields'][number]>
        label={t('starter.setupFields')}
        rows={value.fields}
        disabled={disabled}
        add={() => ({ id: '', label: '', kind: 'text', minLength: 1, maxLength: 255 })}
        change={(fields) => change({ ...value, fields })}
      >
        {(item, update) => (
          <>
            {field('id', item.id, (id) => update({ ...item, id }))}
            {field('fieldLabel', editableStarterText(item.label, language), (text) =>
              update({ ...item, label: editStarterText(item.label, language, text) }),
            )}
            <FormRow className="workspace-setting">
              <b>{t('starter.fieldKind')}</b>
              <Select
                aria-label={t('starter.fieldKind')}
                value={item.kind}
                disabled={disabled}
                onChange={(event) => update({ ...item, kind: event.target.value as typeof item.kind })}
              >
                {(['text', 'identifier', 'email', 'password'] as const).map((kind) => (
                  <option key={kind} value={kind}>
                    {t(`starter.fieldKind.${kind}`)}
                  </option>
                ))}
              </Select>
            </FormRow>
            {field('fieldMinLength', String(item.minLength), (text) =>
              update({ ...item, minLength: Number(text) }),
            )}
            {field('fieldMaxLength', String(item.maxLength), (text) =>
              update({ ...item, maxLength: Number(text) }),
            )}
            {field('fieldMaxBytes', item.maxBytes?.toString() ?? '', (text) =>
              update({ ...item, maxBytes: text ? Number(text) : undefined }),
            )}
          </>
        )}
      </StarterRows>
      <DraftTextarea
        label={t('starter.setupDrivers')}
        value={formatMap(value.drivers)}
        disabled={disabled}
        onChange={(text) => {
          const drivers = parseMap(text);
          change({ ...value, drivers });
          return formatMap(drivers);
        }}
      />
      <StarterOptionSwitch
        label={t('starter.setupPackageScript')}
        checked={Boolean(value.packageScript)}
        disabled={disabled}
        onChange={(packageScript) => change({ ...value, packageScript })}
      />
      <DraftTextarea
        label={t('starter.setupCommand')}
        value={formatList(value.command)}
        disabled={disabled}
        onChange={(text) => {
          const command = text.split('\n').filter((argument) => argument !== '');
          change({ ...value, command });
          return formatList(command);
        }}
      />
      {requestEditor}
      {field('setupResultFile', value.resultFile, (resultFile) => change({ ...value, resultFile }))}
    </>
  );
}

export function StarterNodeEditor({
  value,
  change,
  language,
  disabled,
  messages,
}: EditorProps<NodeTools> & {
  messages: StarterManifest['messages'];
}) {
  const { t } = useI18n();
  const field = (key: string, text: string, update: (value: string) => void) => (
    <StarterOptionField
      key={key}
      label={t(`starter.${key}`)}
      value={text}
      disabled={disabled}
      onChange={update}
    />
  );
  const localized = (key: 'portLabel' | 'runtimeHint', label: string) =>
    field(label, editableStarterText(value[key], language), (text) =>
      change({ ...value, [key]: editStarterText(value[key], language, text) }),
    );
  return (
    <>
      {field('nodeMinMajor', String(value.minVersion[0]), (text) =>
        change({ ...value, minVersion: [Number(text), value.minVersion[1]] }),
      )}
      {field('nodeMinMinor', String(value.minVersion[1]), (text) =>
        change({ ...value, minVersion: [value.minVersion[0], Number(text)] }),
      )}
      {field('nodeMinPatch', value.minPatch?.toString() ?? '', (text) =>
        change({ ...value, minPatch: text.trim() ? Number(text) : undefined }),
      )}
      <StarterOptionSwitch
        label={t('starter.nodeEvenMajorsOnly')}
        checked={value.evenMajorsOnly ?? false}
        disabled={disabled}
        onChange={(checked) => change({ ...value, evenMajorsOnly: checked || undefined })}
      />
      {field('nodeDependency', value.dependency, (dependency) => change({ ...value, dependency }))}
      <DraftTextarea
        label={t('starter.nodeConfigFiles')}
        value={formatList(value.configFiles)}
        disabled={disabled}
        onChange={(text) => {
          const configFiles = parseList(text);
          change({ ...value, configFiles });
          return formatList(configFiles);
        }}
      />
      {localized('portLabel', 'nodePortLabel')}
      {localized('runtimeHint', 'nodeRuntimeHint')}
      <StarterRows<NodeTools['actions'][number]>
        label={t('starter.nodeActions')}
        rows={value.actions}
        disabled={disabled}
        add={() => ({ id: '', labelKey: '', script: '' })}
        change={(actions) => change({ ...value, actions })}
      >
        {(item, update) => (
          <>
            {field('id', item.id, (id) => update({ ...item, id }))}
            <FormRow className="workspace-setting">
              <b>{t('starter.nodeActionLabel')}</b>
              <Select
                aria-label={t('starter.nodeActionLabel')}
                value={item.labelKey}
                disabled={disabled}
                onChange={(event) => update({ ...item, labelKey: event.target.value })}
              >
                {!Object.keys(messages).includes(item.labelKey) && (
                  <option value={item.labelKey}>{item.labelKey}</option>
                )}
                {Object.keys(messages).map((key) => (
                  <option key={key} value={key}>
                    {key}
                  </option>
                ))}
              </Select>
            </FormRow>
            {field('nodeScript', item.script, (script) => update({ ...item, script }))}
            {field('nodeOutputDir', item.outputDir ?? '', (outputDir) =>
              update({ ...item, outputDir: outputDir || undefined }),
            )}
            <StarterOptionSwitch
              label={t('starter.nodeConsole')}
              checked={Boolean(item.console)}
              disabled={disabled}
              onChange={(console) => update({ ...item, console })}
            />
          </>
        )}
      </StarterRows>
    </>
  );
}

export function StarterMessagesEditor({
  value,
  change,
  language,
  disabled,
  referenced,
}: EditorProps<[string, StarterText][]> & {
  referenced: string[];
}) {
  const { t } = useI18n();
  return (
    <StarterRows<[string, StarterText]>
      label={t('starter.messages')}
      rows={value}
      disabled={disabled}
      add={() => {
        const used = new Set(value.map(([key]) => key));
        let index = 1;
        while (used.has(`MESSAGE_${index}`)) index++;
        return [`MESSAGE_${index}`, ''];
      }}
      canRemove={([key]) => !referenced.includes(key)}
      change={change}
    >
      {([key, text], update) => (
        <>
          <StarterOptionField
            label={t('starter.messageKey')}
            value={key}
            disabled={disabled || referenced.includes(key)}
            onChange={(next) => {
              if (!value.some(([name]) => name === next)) update([next, text]);
            }}
          />
          <DraftTextarea
            label={t('starter.messageText')}
            value={editableStarterText(text, language)}
            disabled={disabled}
            onChange={(next) => {
              const updated = editStarterText(text, language, next);
              update([key, updated]);
              return editableStarterText(updated, language);
            }}
          />
        </>
      )}
    </StarterRows>
  );
}
