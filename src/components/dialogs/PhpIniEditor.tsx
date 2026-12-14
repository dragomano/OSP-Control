import { FileCode2, Gauge, Puzzle, RotateCcw, SlidersHorizontal, ToggleRight } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { useI18n } from '../../i18n';
import {
  isPhpSizeField,
  limits,
  type PhpChanges,
  type PhpField,
  type PhpIni,
  reporting,
  switches,
  switchOn,
  uploadExceedsPost,
  validatePhpField,
} from '../../phpIni';
import { Button, EmptyState, InfoNotice, Input, Select, Toolbar } from '../ui';
import { SearchField } from '../widgets/SearchField';
import { ToggleSwitch } from '../widgets/ToggleSwitch';
import './phpIni.css';

const views = [
  ['settings', SlidersHorizontal, 'nav.settings'],
  ['extensions', Puzzle, 'phpIni.extensions'],
  ['code', FileCode2, 'phpIni.code'],
] as const;
const filters = ['all', 'enabled', 'disabled', 'changed'] as const;
const sizes = ['8M', '16M', '32M', '64M', '128M', '256M', '512M', '1G', '2G'];
const labels: Record<PhpField, string> = {
  'date.timezone': 'phpIni.dateTimezone',
  display_errors: 'phpIni.displayErrors',
  display_startup_errors: 'phpIni.displayStartupErrors',
  error_reporting: 'phpIni.errorReporting',
  expose_php: 'phpIni.exposePhp',
  file_uploads: 'phpIni.fileUploads',
  log_errors: 'phpIni.logErrors',
  max_execution_time: 'phpIni.maxExecutionTime',
  max_input_time: 'phpIni.maxInputTime',
  max_input_vars: 'phpIni.maxInputVars',
  memory_limit: 'phpIni.memoryLimit',
  'opcache.enable': 'phpIni.opcacheEnable',
  post_max_size: 'phpIni.postMaxSize',
  upload_max_filesize: 'phpIni.uploadMaxFilesize',
};

export function PhpIniEditor({
  ini,
  savedValues,
  changes,
  onChange,
  disabled,
  invalid,
  children,
}: {
  ini: PhpIni;
  savedValues: PhpChanges;
  changes: PhpChanges;
  onChange: (changes: PhpChanges) => void;
  disabled: boolean;
  invalid: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [view, setView] = useState<(typeof views)[number][0]>('settings');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<(typeof filters)[number]>('all');
  const id = useId();
  const values = { ...ini.values, ...changes };
  const update = (key: string, value: string) => {
    const next = { ...changes };
    if (ini.values[key] === value) delete next[key];
    else next[key] = value;
    onChange(next);
  };
  const toggle = (key: string, label: string, unavailable = false) => {
    const checked = switchOn(values[key]);
    return (
      <ToggleSwitch
        checked={checked}
        label={label}
        disabled={disabled || (unavailable && !checked)}
        onChange={(on) => update(key, switchOn(ini.values[key]) === on ? ini.values[key] : on ? 'On' : 'Off')}
      />
    );
  };
  const undo = (key: string) => {
    if (changes[key] === undefined) return null;
    const label = t('phpIni.undo', { name: key.replace(/^ext\./, '') });
    return (
      <Button
        type="button"
        variant="ghost"
        square
        className="php-undo"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => update(key, ini.values[key])}
      >
        <RotateCcw size={13} />
      </Button>
    );
  };
  const field = (key: PhpField) => {
    const label = t(labels[key]);
    const value = values[key];
    const error = changes[key] !== undefined && validatePhpField(key, value);
    const sizeField = isPhpSizeField(key);
    const props = {
      id: id + key,
      dir: 'ltr',
      disabled,
      value,
      'aria-invalid': Boolean(error),
      'aria-describedby': error ? `${id + key}-error` : undefined,
    };
    return (
      <div key={key} className="php-field" data-changed={changes[key] !== undefined}>
        <div className="php-field-label">
          <label htmlFor={id + key} title={key}>
            {label}
          </label>
          {undo(key)}
        </div>
        {key === 'error_reporting' ? (
          <Select {...props} onChange={(event) => update(key, event.target.value)}>
            {!reporting.includes(ini.values[key]) && (
              <option value={ini.values[key]}>{ini.values[key] || t('phpIni.default')}</option>
            )}
            {reporting.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </Select>
        ) : (
          <div className={sizeField ? 'php-size-control' : undefined} dir="ltr">
            <Input
              {...props}
              autoComplete="off"
              spellCheck={false}
              maxLength={80}
              placeholder={key === 'date.timezone' ? '{time_zone}' : t('phpIni.default')}
              inputMode={
                sizeField || key === 'date.timezone' || key === 'max_input_time' ? 'text' : 'numeric'
              }
              onChange={(event) => update(key, event.target.value)}
            />
            {sizeField && (
              <Select
                iconOnly
                aria-label={t('phpIni.sizePresets', { field: label })}
                disabled={disabled}
                value={value}
                onChange={(event) => update(key, event.target.value)}
              >
                {!sizes.includes(value) && (
                  <option value={value} hidden disabled>
                    {value}
                  </option>
                )}
                {sizes.map((size) => (
                  <option key={size} value={size}>
                    {size}
                  </option>
                ))}
              </Select>
            )}
          </div>
        )}
        {error && (
          <span className="php-error" id={`${id + key}-error`} role="alert">
            {t(error)}
          </span>
        )}
      </div>
    );
  };
  const counts = { all: ini.extensions.length, enabled: 0, disabled: 0, changed: 0 };
  const search = query.trim().toLowerCase();
  const extensionChanged = (key: string) => switchOn(values[key]) !== switchOn(savedValues[key] ?? 'Off');
  const visible = ini.extensions.filter((ext) => {
    const key = `ext.${ext.name}`;
    const state = switchOn(values[key]) ? 'enabled' : 'disabled';
    counts[state]++;
    const changed = extensionChanged(key);
    if (changed) counts.changed++;
    return (
      (filter === 'all' || filter === state || (filter === 'changed' && changed)) &&
      (!search ||
        [ext.name, `php_${ext.name}.dll`, ext.description, ext.zend ? 'zend_extension' : ''].some((text) =>
          text.toLowerCase().includes(search),
        ))
    );
  });

  return (
    <div className="php-editor">
      <div className="php-views">
        {views.map(([name, Icon, label]) => (
          <Button
            type="button"
            key={name}
            variant="ghost"
            aria-pressed={view === name}
            disabled={name === 'code' && invalid}
            onClick={() => setView(name)}
          >
            <Icon size={15} />
            {t(label)}
            {name === 'extensions' && (
              <span>
                {counts.enabled} / {counts.all}
              </span>
            )}
            {name === 'settings' && invalid && <span className="php-error">!</span>}
          </Button>
        ))}
      </div>
      {view === 'settings' && (
        <div className="php-scroll php-settings">
          <h4>
            <Gauge size={16} />
            {t('phpIni.limits')}
          </h4>
          <div className="php-limits">{limits.map(field)}</div>
          {uploadExceedsPost(values) && (
            <p className="php-error" role="status">
              {t('phpIni.uploadWarning')}
            </p>
          )}
          <div className="php-options">
            {field('date.timezone')}
            {field('error_reporting')}
          </div>
          <h4>
            <ToggleRight size={16} />
            {t('phpIni.behavior')}
          </h4>
          <div className="php-rows">
            {switches.map((key) => {
              const entry = ini.entries.get(key);
              const auto = changes[key] === undefined && (!entry || entry.commented);
              const label = t(labels[key]);
              return (
                <div key={key} className="php-row" data-changed={changes[key] !== undefined}>
                  <div>
                    <strong>{label}</strong>
                    <small>
                      <bdi dir="ltr">{key}</bdi>
                      {auto && <> · {t('phpIni.default')}</>}
                    </small>
                  </div>
                  {undo(key)}
                  {toggle(key, label)}
                </div>
              );
            })}
          </div>
        </div>
      )}
      {view === 'extensions' && (
        <>
          <Toolbar className="toolbar php-filters">
            <SearchField value={query} onChange={setQuery} placeholder={t('phpIni.search')} iconSize={16} />
            <div className="php-filter-options">
              {filters.map((key) => (
                <Button
                  key={key}
                  type="button"
                  className={filter === key ? 'filter-button active' : 'filter-button'}
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {t(`phpIni.${key}`)} <span>{counts[key]}</span>
                </Button>
              ))}
            </div>
          </Toolbar>
          {!ini.scanned && <InfoNotice>{t('phpIni.noScan')}</InfoNotice>}
          <div className="php-scroll" key={filter + query}>
            <div className="php-rows php-extensions">
              {visible.map((ext) => {
                const key = `ext.${ext.name}`;
                return (
                  <div key={key} className="php-row" data-changed={extensionChanged(key)}>
                    <div>
                      <strong dir="ltr">{ext.name}</strong>
                      {ext.zend && <span className="php-zend">{t('phpIni.zend')}</span>}
                      {ext.missing ? (
                        <small className="php-error">{t('phpIni.missing')}</small>
                      ) : (
                        ext.description && (
                          <small dir="auto" title={ext.description}>
                            {ext.description}
                          </small>
                        )
                      )}
                    </div>
                    {undo(key)}
                    {toggle(key, ext.name, ext.missing)}
                  </div>
                );
              })}
            </div>
            {!visible.length && <EmptyState className="empty-note">{t('common.empty')}</EmptyState>}
          </div>
        </>
      )}
      {view === 'code' && children}
    </div>
  );
}
