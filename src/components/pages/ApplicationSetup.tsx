import { Download } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import type { NodePackageManager } from '../../nodePackageManagers';
import {
  getProjectStarterModuleStatuses,
  installProjectStarter,
  type OsPanelProject,
  type ProjectModuleStatuses,
  type StarterInstalled,
  type StarterInstallProgress,
  type StarterSetupInputs,
} from '../../ospanel';
import { modulesNeedingStart } from '../../projectModuleStatus';
import type { StarterInstall } from '../../projectTemplates';
import { composerProjectSelection, customScaffoldPreset, starterText } from '../../projectTemplates';
import type { WorkspaceDatabase } from '../../projectWorkspace';
import { useWindowIdleBlock } from '../../windowIdle';
import { Button, ErrorNotice, Field, Input, OperationProgress, PathText, SectionPanel, Select } from '../ui';
import { InstallationLog } from '../widgets/InstallationLog';
import { NodePackageManagerSelect } from '../widgets/NodePackageManagerSelect';
import './applicationSetup.css';

export function ApplicationSetup({
  project,
  starterId,
  status,
  database: savedDatabase,
  install,
  nodeRuntimeHint,
  packageManagers,
  packageManager,
  defaultPackageManager,
  onPackageManagerChange,
  disabled,
  dirty,
  onBusyChange,
  onInstalled,
}: {
  project: OsPanelProject;
  starterId: string;
  status: 'pending' | 'installed' | null | undefined;
  database?: WorkspaceDatabase | null;
  install?: StarterInstall;
  nodeRuntimeHint?: string;
  packageManagers?: NodePackageManager[];
  packageManager?: NodePackageManager | null;
  defaultPackageManager?: NodePackageManager | null;
  onPackageManagerChange?: (manager: NodePackageManager | null) => void;
  disabled: boolean;
  dirty: boolean;
  onBusyChange: (busy: boolean) => void;
  onInstalled: (result: StarterInstalled, done: string) => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const formId = useId();
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<StarterInstallProgress>({ phase: 'preparing', output: '' });
  const [output, setOutput] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<StarterInstalled | null>(null);
  const [moduleStatuses, setModuleStatuses] = useState<ProjectModuleStatuses | null>(null);
  const [selection, selectVariant] = useState('');
  const [customPreset, setCustomPreset] = useState('');
  const [checkedOptions, setCheckedOptions] = useState<string[]>([]);
  const [hasInputs, setHasInputs] = useState(false);
  const pending = useRef(false);
  const { domain, path } = project;
  useEffect(() => {
    if (status !== 'pending' || dirty || running || result) return;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void getProjectStarterModuleStatuses({ domain, path }, starterId)
        .then((statuses) => {
          if (current === revision) setModuleStatuses(statuses);
        })
        .catch(() => {
          if (current === revision) setModuleStatuses({});
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      revision++;
      window.removeEventListener('focus', refresh);
    };
  }, [dirty, domain, path, result, running, starterId, status]);
  const modulesToStart = modulesNeedingStart(moduleStatuses ?? undefined, Object.keys(moduleStatuses ?? {}));
  type InstallTextKey = 'title' | 'pending' | 'button' | 'hint' | 'unsaved' | 'done' | 'backup';
  const text = (key: InstallTextKey) => starterText(install?.[key], lang);
  const scaffold = install?.nodeScaffold;
  const customTemplate = scaffold?.customTemplate;
  const usesCustomTemplate = !!customTemplate && selection === 'custom:';
  const templateInput = customPreset.trim();
  const invalidTemplate = usesCustomTemplate && !customScaffoldPreset(templateInput);
  const scaffoldOptions = scaffold?.options;
  const selectedOptions = scaffoldOptions?.items
    .filter(({ id }) => checkedOptions.includes(id))
    .map(({ id }) => id);
  const scaffoldTemplate = scaffold?.templates.find(({ id }) => id === selection) ?? scaffold?.templates[0];
  const variants = install?.projectVariants;
  const hasVariants = !!variants?.items.length;
  const showPackageManager = (!!scaffold || !!install?.nodeBuildScript) && packageManagers !== undefined;
  const automaticManager = defaultPackageManager ?? 'npm';
  const defaultManager =
    scaffold && packageManagers?.includes(automaticManager) ? automaticManager : undefined;
  const awaitingManager = !!scaffold && (!packageManagers || !(packageManager ?? defaultManager));
  const emptyManagerLabel = defaultManager
    ? t('nodeManager.defaultManager', { manager: defaultManager })
    : t(scaffold ? 'nodeManager.choose' : 'nodeManager.skipBuild');
  const selected = variants?.items.find((item) => composerProjectSelection(item) === selection);
  const variant = usesCustomTemplate
    ? `custom:${templateInput}`
    : (scaffoldTemplate?.id ?? (selected ? composerProjectSelection(selected) : undefined));
  // Setup fields are uncontrolled and may include passwords. Keep their values in the live form.
  useWindowIdleBlock(
    status === 'pending' &&
      !result &&
      (hasInputs || !!selectedOptions?.length || variant !== scaffold?.templates[0]?.id),
  );
  const hint = selected?.hint;
  const variantHint =
    (typeof hint === 'object' ? (hint[lang] ?? hint[lang.split(/[-_]/)[0]]) : undefined) ??
    starterText(hint, lang);
  const setup = savedDatabase ? install?.setup : undefined;
  const database = setup ? savedDatabase : undefined;
  const done = starterText(setup?.done, lang) || text('done') || t('workspace.applicationInstalled');
  const phaseLabel = (key: StarterInstallProgress['phase']) =>
    key === 'startingModules'
      ? t('projectModules.starting')
      : key === 'frontend'
        ? t('nodeManager.building')
        : starterText(install?.phases[key], lang) || t(`starter.phase.${key}`);
  if (status !== 'pending' && !running && !result) return null;
  const start = async (setupInputs?: StarterSetupInputs) => {
    if (disabled || pending.current || !moduleStatuses || awaitingManager || invalidTemplate) return;
    pending.current = true;
    setRunning(true);
    onBusyChange(true);
    setError('');
    setOutput('');
    setProgress({ phase: modulesToStart.length ? 'startingModules' : 'preparing', output: '' });
    try {
      const options: [StarterSetupInputs?, string?, string?, string[]?] = setupInputs
        ? [setupInputs, variant, lang]
        : selectedOptions?.length
          ? [undefined, variant, undefined, selectedOptions]
          : variant
            ? [undefined, variant]
            : [];
      const installed = await installProjectStarter(
        project,
        starterId,
        (progress) => {
          setProgress(progress);
          if (progress.output) setOutput((current) => (current + progress.output).slice(-20000));
        },
        modulesToStart,
        ...options,
      );
      setResult(installed);
      await onInstalled(installed, done);
    } catch (error) {
      const packageError =
        error instanceof Error && error.message === 'err.installSetupInput'
          ? starterText(setup?.invalidInput, lang)
          : '';
      setError(packageError || errorText(t, error, 'err.installFailed'));
    } finally {
      pending.current = false;
      setRunning(false);
      onBusyChange(false);
    }
  };
  return (
    <SectionPanel className="workspace-card application-setup" aria-label={text('title')}>
      <div className="application-setup-head">
        <div>
          <h3>{text('title')}</h3>
          <p>{result ? done : text('pending')}</p>
        </div>
        {!result && (
          <Button
            variant="primary"
            type={database ? 'submit' : 'button'}
            form={database ? formId : undefined}
            className="primary-button"
            disabled={disabled || running || !moduleStatuses || awaitingManager || invalidTemplate}
            onClick={database ? undefined : () => void start()}
          >
            <Download size={15} />
            {modulesToStart.length ? t('projectModules.startAndInstall') : text('button')}
          </Button>
        )}
      </div>
      {!result && (
        <p className="application-setup-hint">
          <PathText
            text={
              database
                ? starterText(setup?.databaseHint, lang)
                    .replace('{engine}', database.engine === 'sqlite' ? 'SQLite' : database.engine)
                    .replace('{name}', database.name)
                : text('hint')
            }
          />
        </p>
      )}
      {!result && (scaffold || hasVariants || showPackageManager) && (
        <div className="application-setup-variant">
          {scaffold && (scaffold.templates.length > 1 || customTemplate) && (
            <Field>
              <span>{starterText(scaffold.label, lang)}</span>
              <Select
                name="projectVariant"
                value={usesCustomTemplate ? 'custom:' : (scaffoldTemplate?.id ?? '')}
                disabled={disabled || running}
                onChange={(event) => selectVariant(event.target.value)}
              >
                {scaffold.templates.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {starterText(label, lang)}
                  </option>
                ))}
                {customTemplate && <option value="custom:">{starterText(customTemplate.label, lang)}</option>}
              </Select>
            </Field>
          )}
          {hasVariants && variants && (
            <Field>
              <span>{starterText(variants.label, lang) || t('starter.projectVariant')}</span>
              <Select
                value={variant ?? ''}
                name="projectVariant"
                disabled={disabled || running}
                onChange={(event) => selectVariant(event.target.value)}
              >
                <option value="">{starterText(variants.baseLabel, lang) || t('starter.baseProject')}</option>
                {variants.items.map((item) => (
                  <option key={composerProjectSelection(item)} value={composerProjectSelection(item)}>
                    {starterText(item.label, lang) || composerProjectSelection(item)}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          {showPackageManager && (
            <Field>
              <span>{t('nodeManager.label')}</span>
              <NodePackageManagerSelect
                available={packageManagers}
                value={packageManager}
                required={!!scaffold && !defaultManager}
                disabled={disabled || running}
                emptyLabel={emptyManagerLabel}
                onChange={(manager) => onPackageManagerChange?.(manager)}
              />
            </Field>
          )}
        </div>
      )}
      {!result && usesCustomTemplate && (
        <div className="application-setup-variant">
          <Field>
            <span>{starterText(customTemplate.label, lang)}</span>
            <Input
              className="application-setup-template-input"
              type="text"
              maxLength={256}
              spellCheck={false}
              autoComplete="off"
              value={customPreset}
              disabled={disabled || running}
              aria-label={starterText(customTemplate.label, lang)}
              aria-invalid={!!templateInput && invalidTemplate}
              aria-describedby={`${formId}-template`}
              onChange={(event) => setCustomPreset(event.target.value)}
            />
            <span className="application-setup-hint" id={`${formId}-template`}>
              {starterText(
                templateInput && invalidTemplate ? customTemplate.invalid : customTemplate.hint,
                lang,
              )}
            </span>
          </Field>
        </div>
      )}
      {!result && scaffoldOptions && (
        <fieldset className="application-setup-options" disabled={disabled || running}>
          <legend>{starterText(scaffoldOptions.label, lang)}</legend>
          <div className="application-setup-option-list">
            {scaffoldOptions.items.map(({ id, label }) => (
              <Field key={id}>
                <Input
                  type="checkbox"
                  checked={checkedOptions.includes(id)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setCheckedOptions((current) =>
                      checked ? [...current, id] : current.filter((value) => value !== id),
                    );
                  }}
                />
                <span>{starterText(label, lang)}</span>
              </Field>
            ))}
          </div>
        </fieldset>
      )}
      {selected && variant && !result && <code className="application-setup-package">{variant}</code>}
      {scaffold && packageManagers && packageManagers.length === 0 && !packageManager && (
        <p className="application-setup-hint">{t('nodeManager.noneSelectable')}</p>
      )}
      {!result && scaffold && !packageManagers && nodeRuntimeHint && (
        <p className="application-setup-hint">{nodeRuntimeHint}</p>
      )}
      {variantHint && <p className="application-setup-hint application-setup-variant-note">{variantHint}</p>}
      {!result && setup && database && (
        <form
          id={formId}
          className="application-setup-fields"
          onInput={(event) =>
            setHasInputs(
              Array.from(event.currentTarget.querySelectorAll('input')).some((field) => field.value),
            )
          }
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void start(Object.fromEntries(setup.fields.map(({ id }) => [id, String(data.get(id) ?? '')])));
          }}
        >
          {setup.fields.map(({ id, label, kind, minLength, maxLength }) => (
            <Field key={id}>
              <span>{starterText(label, lang)}</span>
              <Input
                name={id}
                type={kind === 'identifier' ? 'text' : kind}
                autoComplete={kind === 'password' ? 'new-password' : kind === 'email' ? 'email' : undefined}
                pattern={kind === 'identifier' ? '[a-zA-Z0-9_\\-]+' : undefined}
                required
                minLength={minLength}
                maxLength={maxLength}
                disabled={disabled || running}
              />
            </Field>
          ))}
        </form>
      )}
      {!running && dirty && <p className="application-setup-hint">{text('unsaved')}</p>}
      {!running && !result && !dirty && modulesToStart.length > 0 && (
        <p className="application-setup-hint">
          {t('projectModules.toStart', { modules: modulesToStart.join(', ') })}
        </p>
      )}
      {running && (
        <OperationProgress
          className="application-setup-progress"
          label={phaseLabel(progress.phase)}
          received={progress.downloaded}
          total={progress.total}
        />
      )}
      {error && <ErrorNotice className="application-setup-error">{error}</ErrorNotice>}
      {result && (
        <p className="application-setup-hint">
          <PathText text={text('backup').replace('{path}', result.backupPath)} />
        </p>
      )}
      {output && (
        <InstallationLog
          label={starterText(install?.log, lang).trim() || t('installation.log')}
          output={output}
          open={running || !!error}
        />
      )}
    </SectionPanel>
  );
}
