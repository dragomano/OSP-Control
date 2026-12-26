import {
  AlertTriangle,
  ArrowLeft,
  Copy,
  FileCode2,
  FolderOpen,
  Lock,
  Package,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorText, useI18n } from '../../i18n';
import { askConfirm } from '../../ospanel';
import {
  deleteProjectStarter,
  listProjectStarters,
  openProjectStartersFolder,
  saveProjectStarter,
} from '../../projectStarters';
import {
  BUILTIN_STARTERS,
  composerProjectSelection,
  type NodeScaffold,
  type ProjectStarterDocument,
  RUNTIME_ADDONS,
  type ScaffoldExample,
  STARTER_LANGUAGES,
  type StarterEntry,
  type StarterInstall,
  type StarterText,
  starterLanguage,
  starterText,
  validComposerProjectVariant,
} from '../../projectTemplates';
import type { Notify } from '../shared';
import {
  Actions,
  Button,
  CardButton,
  FormRow,
  InfoNotice,
  Input,
  NoticeText,
  Panel,
  PathBadge,
  SectionHeader,
  Select,
  Table,
  Tabs,
  Textarea,
  Tab as UITab,
} from '../ui';
import { ConfigEditor } from '../widgets/ConfigEditor';
import { PageHeader } from '../widgets/PageHeader';
import { ToggleSwitch } from '../widgets/ToggleSwitch';
import { StarterMessagesEditor, StarterNodeEditor, StarterSetupEditor } from './StarterCapabilitiesEditor';
import {
  DraftTextarea,
  editableStarterText,
  editStarterText,
  formatList as listText,
  formatMap as mapText,
  parseList,
  parseMap,
  StarterOptionSwitch,
  StarterRows,
} from './StarterEditorFields';
import { StarterProjectVariantsEditor } from './StarterProjectVariantsEditor';
import './projectWorkspace.css';
import './projectStarters.css';

const EDITOR_TABS = ['general', 'install', 'web', 'files', 'database', 'node', 'messages', 'json'] as const;
type Tab = (typeof EDITOR_TABS)[number];
const EDITOR_TAB_KEYS: Partial<Record<Tab, string>> = {
  web: 'workspace.tab.web',
  database: 'common.database',
};
const FIELD_KEYS: Partial<Record<string, string>> = {
  name: 'common.name',
  projectRoot: 'workspace.projectRoot',
  webRoot: 'workspace.webRoot',
};
const INSTALL_SECTIONS = [
  ['texts', 'starter.texts'],
  ['phases', 'starter.phases'],
  ['engine', 'starter.engine'],
  ['options', 'starter.installOptions'],
  ['environment', 'starter.envTitle'],
  ['files', 'starter.configTitle'],
  ['setup', 'starter.setupTitle'],
] as const;
type InstallSection = (typeof INSTALL_SECTIONS)[number][0];
const ENGINES = ['nginx', 'apache', 'caddy'] as const;
const DB_ENGINES = ['sqlite', 'mysql', 'mariadb', 'postgresql'] as const;
const STARTER_IDENTIFIER = /^[a-z0-9][a-z0-9_-]{0,47}$/;
// Placeholders the creation engine substitutes in starter files and configurations.
const TOKENS: [string, string][] = [
  ['__DOMAIN__', 'starter.token.domain'],
  ['__PHP_ENGINE__', 'starter.token.phpEngine'],
  ['__PHP_PORT__', 'starter.token.phpPort'],
  ['__PORT__', 'starter.token.port'],
  ['__LANGUAGE__', 'starter.token.language'],
];

export function ProjectStartersWorkspace({
  notify,
  shortcut,
  onClose,
  onStarterCreated,
  onStateChange,
}: {
  notify: Notify;
  shortcut?: { document: ProjectStarterDocument };
  onClose: () => void;
  onStarterCreated?: () => void;
  onStateChange?: (state: { dirty: boolean; busy: boolean }) => void;
}) {
  const { t, lang } = useI18n();
  const [entries, setEntries] = useState<StarterEntry[]>([]);
  const [draft, setDraft] = useState<ProjectStarterDocument | null>(null);
  const [builtinTarget, setBuiltinTarget] = useState<{ id: string }>();
  const builtinCard = useRef<HTMLDivElement>(null);
  const lastShortcut = useRef<typeof shortcut>(undefined);
  const [original, setOriginal] = useState('');
  const [tab, setTab] = useState<Tab>('general');
  const [installSection, setInstallSection] = useState<InstallSection>('texts');
  const [engine, setEngine] = useState<(typeof ENGINES)[number]>('nginx');
  const [file, setFile] = useState('');
  const [newFile, setNewFile] = useState('files/public/index.php');
  const [busy, setBusy] = useState(false);
  const [json, setJson] = useState('');
  const [jsonInvalid, setJsonInvalid] = useState(false);
  const [objects, setObjects] = useState<Partial<Record<string, { text: string; invalid: boolean }>>>({});
  const [language, setLanguage] = useState(() => starterLanguage(lang));
  const domainAliases = draft?.manifest.domainAliases;
  const domainAliasesInvalid = domainAliases?.some((alias) => !STARTER_IDENTIFIER.test(alias));
  const projectVariants = draft?.manifest.install?.projectVariants;
  const nodeBuildScript = draft?.manifest.install?.nodeBuildScript;
  const nodeBuildScriptInvalid = nodeBuildScript !== undefined && !STARTER_IDENTIFIER.test(nodeBuildScript);
  const variantItems = projectVariants?.items;
  const variantsInvalid =
    !!projectVariants &&
    (!Array.isArray(variantItems) ||
      variantItems.length > 64 ||
      variantItems.some((item) => !validComposerProjectVariant(item)) ||
      new Set(variantItems.map(composerProjectSelection)).size !== variantItems.length);
  const invalid =
    jsonInvalid ||
    domainAliasesInvalid ||
    variantsInvalid ||
    nodeBuildScriptInvalid ||
    Boolean(
      objects.settings?.invalid ||
        (draft?.manifest.install?.setup && objects.request?.invalid) ||
        (draft?.manifest.install?.nodeScaffold && objects.nodeScaffold?.invalid),
    );
  const dirty = draft !== null && (JSON.stringify(draft) !== original || invalid);
  useEffect(() => {
    onStateChange?.({ dirty, busy });
  }, [dirty, busy, onStateChange]);
  useEffect(() => () => onStateChange?.({ dirty: false, busy: false }), [onStateChange]);
  const refresh = async () => {
    setEntries(await listProjectStarters());
  };
  // The catalog is loaded once; explicit refresh never replaces a dirty draft.
  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only catalog load
  useEffect(() => {
    void refresh().catch((e) => notify(errorText(t, e, 'err.projectTemplateInvalid')));
  }, []);
  const discard = useCallback(
    async () => !dirty || (await askConfirm(t('starter.discard'), t('starter.title'))),
    [dirty, t],
  );
  const select = useCallback(
    async (doc: ProjectStarterDocument) => {
      if (busy || !(await discard())) return;
      if (doc.builtin) {
        setDraft(null);
        setBuiltinTarget({ id: doc.manifest.id });
        return;
      }
      const next = structuredClone(doc);
      setDraft(next);
      setOriginal(JSON.stringify(next));
      setJson(JSON.stringify(next.manifest, null, 2));
      setJsonInvalid(false);
      setObjects({});
      setTab('general');
      setInstallSection('texts');
      setFile(Object.keys(next.assets).find((p) => p.startsWith('files/')) ?? '');
    },
    [busy, discard],
  );
  useEffect(() => {
    if (!shortcut || lastShortcut.current === shortcut) return;
    lastShortcut.current = shortcut;
    void select(shortcut.document);
  }, [select, shortcut]);
  useLayoutEffect(() => {
    if (!builtinTarget) return;
    builtinCard.current?.focus({ preventScroll: true });
    builtinCard.current?.scrollIntoView?.({ block: 'center' });
  }, [builtinTarget]);
  const change = (patch: Partial<ProjectStarterDocument['manifest']>) => {
    if (!draft) return;
    const next = { ...draft, manifest: { ...draft.manifest, ...patch } };
    setDraft(next);
    setJson(JSON.stringify(next.manifest, null, 2));
    setJsonInvalid(false);
  };
  const asset = (path: string, value: string | null) => {
    if (!draft) return;
    const assets = { ...draft.assets };
    if (value === null) delete assets[path];
    else assets[path] = value;
    setDraft({ ...draft, assets });
  };
  const create = async (copy?: ProjectStarterDocument) => {
    if (busy || !(await discard())) return;
    const next: ProjectStarterDocument = copy
      ? structuredClone(copy)
      : {
          manifest: {
            schemaVersion: 1,
            id: '',
            name: '',
            description: '',
            nextStep: '',
            httpPreference: 'any',
            php: false,
            node: false,
            projectRoot: '{base_dir}',
            webRoot: null,
            readmePath: null,
            database: { enabled: false, engines: [], defaultEngine: 'none' },
            directories: [],
            settings: {},
            messages: {},
          },
          assets: {},
          revision: null,
          builtin: false,
        };
    next.manifest.id = '';
    next.manifest.name = '';
    setFile(Object.keys(next.assets).find((p) => p.startsWith('files/')) ?? '');
    next.revision = null;
    next.builtin = false;
    setDraft(next);
    setOriginal('');
    setJson(JSON.stringify(next.manifest, null, 2));
    setJsonInvalid(false);
    setObjects({});
    setTab('general');
    setInstallSection('texts');
  };
  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    try {
      await operation();
    } catch (e) {
      notify(errorText(t, e, 'err.projectTemplateInvalid'));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      if (!draft || invalid) return;
      const install = draft.manifest.install;
      const manifest =
        install?.payload?.composerName !== undefined && !install.archive
          ? {
              ...draft.manifest,
              install: { ...install, payload: { ...install.payload, composerName: undefined } },
            }
          : draft.manifest;
      const saved = await saveProjectStarter({ ...draft, manifest });
      setDraft(saved);
      setJson(JSON.stringify(saved.manifest, null, 2));
      setObjects({});
      setOriginal(JSON.stringify(saved));
      if (original === '') onStarterCreated?.();
      await refresh();
      notify(t('starter.saved'));
    });
  const m = draft?.manifest;
  const idValid = m === undefined || STARTER_IDENTIFIER.test(m.id);
  const catalog = (
    <div className="starter-catalog">
      <h3>{t('starter.builtin')}</h3>
      <div className="starter-grid">
        {BUILTIN_STARTERS.map((doc) => (
          <Panel
            layout="column"
            key={doc.manifest.id}
            className="starter-card starter-card-builtin"
            tabIndex={-1}
            ref={doc.manifest.id === builtinTarget?.id ? builtinCard : undefined}
          >
            <span className="starter-card-head">
              <Lock size={14} />
              <b>{starterText(doc.manifest.name, lang)}</b>
            </span>
            <small>{t('starter.readonly')}</small>
            <Button
              type="button"
              className="secondary-button"
              disabled={busy}
              aria-label={t('starter.duplicateNamed', { name: starterText(doc.manifest.name, lang) })}
              onClick={() => void create(doc)}
            >
              <Copy size={14} />
              {t('starter.duplicate')}
            </Button>
          </Panel>
        ))}
      </div>
      <h3>{t('starter.customizable')}</h3>
      <div className="starter-grid">
        {entries.map((entry) => (
          <CardButton
            variant="ghost"
            type="button"
            className="starter-card"
            key={entry.id}
            disabled={busy || !entry.document}
            onClick={() => {
              if (entry.document) void select(entry.document);
            }}
          >
            <span className="starter-card-head">
              {entry.error ? <AlertTriangle size={14} /> : <Package size={14} />}
              <b>{entry.document ? starterText(entry.document.manifest.name, lang) : entry.id}</b>
            </span>
            <small>{entry.error ? t('err.projectTemplateInvalid') : `starters/${entry.id}/`}</small>
            {entry.document && (
              <span className="starter-badges">
                {entry.document.manifest.php && <code className="starter-badge">PHP</code>}
                {entry.document.manifest.node && <code className="starter-badge">Node.js</code>}
                {entry.document.manifest.install && (
                  <code className="starter-badge">{t('starter.installer')}</code>
                )}
              </span>
            )}
          </CardButton>
        ))}
      </div>
    </div>
  );
  const fieldKey = (key: string) => FIELD_KEYS[key] ?? `starter.${key}`;
  const field = (key: string, value: string, onChange: (value: string) => void, disabled = false) => (
    <FormRow className="workspace-setting" key={key}>
      <b>{t(fieldKey(key))}</b>
      <Input
        className="starter-input"
        aria-label={t(fieldKey(key))}
        disabled={busy || disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormRow>
  );
  const area = (key: string, value: string, onChange: (value: string) => void) => (
    <FormRow className="workspace-setting" key={key}>
      <b>{t(`starter.${key}`)}</b>
      <Textarea
        className="starter-textarea"
        aria-label={t(`starter.${key}`)}
        rows={3}
        disabled={busy}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormRow>
  );
  // Older documents may carry an explicit null section; the editor works with the optional shape.
  const install = m?.install ?? undefined;
  const optionalText = (current: StarterText | undefined, value: string) => {
    const next = editStarterText(current, language, value);
    return (typeof next === 'string' ? next.trim() : Object.values(next).some((text) => text.trim()))
      ? next
      : undefined;
  };
  const objectEditor = (
    key: string,
    label: string,
    value: object,
    update: (value: Record<string, unknown>) => void,
  ) => (
    <div className="workspace-file-section">
      <div className="workspace-file-head">
        <div>
          <FileCode2 size={13} />
          <b>{label}</b>
        </div>
      </div>
      <ConfigEditor
        file={`${key}.json`}
        label={label}
        value={objects[key]?.text ?? JSON.stringify(value, null, 2)}
        disabled={busy}
        onChange={(text) => {
          try {
            const parsed: unknown = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
            update(parsed as Record<string, unknown>);
            setObjects((previous) => ({ ...previous, [key]: { text, invalid: false } }));
          } catch {
            setObjects((previous) => ({ ...previous, [key]: { text, invalid: true } }));
          }
        }}
      />
    </div>
  );
  const engineKind = install?.nodeScaffold ? 'node' : install?.archive ? 'archive' : 'composer';
  const changeInstall = (patch: Partial<StarterInstall>) => {
    if (!draft?.manifest.install) return;
    change({ install: { ...draft.manifest.install, ...patch } });
  };
  const toggleInstall = () => {
    if (!draft || !m) return;
    if (install) {
      change({ install: undefined });
      return;
    }
    change({
      install: {
        title: m.name,
        pending: m.name,
        button: m.name,
        hint: '',
        unsaved: '',
        done: '',
        backup: '',
        phases: {},
        createProject: '',
        archive: undefined,
        scripts: false,
        // biome-ignore lint/suspicious/noThenProperty: the Composer step list is named "then" by the starter manifest
        then: [],
        payload: { composerName: undefined, files: [] },
        env: {},
        envSqlite: {},
        envServer: {},
        sqliteDir: undefined,
        sqliteFallback: false,
        envSource: undefined,
        keep: [],
        console: [],
        consoleWithDb: [],
        randomHex: {},
        configFiles: [],
        configPatches: [],
      },
    });
    setTab('install');
  };
  const switchEngine = (kind: 'composer' | 'archive') => {
    if (!install) return;
    if (kind === 'archive' && !install.archive) {
      changeInstall({
        archive: {
          url: 'https://example.org/package-{version}.zip',
          checksumUrl: undefined,
          maxArchiveBytes: 314572800,
          extract: { fromDir: 'package', to: 'public', requiredFiles: ['index.php'] },
        },
        createProject: '',
        phpVersions: undefined,
        projectVariants: undefined,
        payload: { ...install.payload, composerName: undefined },
      });
    } else if (kind === 'composer' && install.archive) {
      changeInstall({ archive: undefined });
    }
  };
  type InstallTextKey = 'title' | 'pending' | 'button' | 'hint' | 'unsaved' | 'done' | 'backup';
  const installText = (key: InstallTextKey) => editableStarterText(install?.[key], language);
  const changeInstallText = (key: InstallTextKey, value: string) => {
    const current: StarterText | undefined = install?.[key];
    const next = editStarterText(current, language, value);
    changeInstall({ [key]: next });
  };
  const phaseValue = (key: string) => editableStarterText(install?.phases[key] ?? '', language);
  const changePhase = (key: string, value: string) => {
    const current = install?.phases[key];
    const next = editStarterText(current, language, value);
    changeInstall({ phases: { ...install?.phases, [key]: next } });
  };
  const commandText = (steps: string[][]) => steps.map((args) => args.join(' ')).join('\n');
  const parseCommands = (value: string): string[][] => parseList(value).map((line) => line.split(/\s+/));
  const installField = (
    labelKey: string,
    value: string,
    onChange: (value: string) => void,
    placeholder?: string,
  ) => (
    <FormRow className="workspace-setting" key={labelKey}>
      <b>{t(labelKey)}</b>
      <Input
        className="starter-input"
        aria-label={t(labelKey)}
        disabled={busy}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormRow>
  );
  const installArea = (labelKey: string, value: string, onChange: (value: string) => void, rows = 3) => (
    <FormRow className="workspace-setting" key={labelKey}>
      <b>{t(labelKey)}</b>
      <Textarea
        className="starter-textarea"
        aria-label={t(labelKey)}
        rows={rows}
        disabled={busy}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormRow>
  );
  const collectionArea = <T,>(
    label: string,
    value: T,
    format: (value: T) => string,
    parse: (value: string) => T,
    update: (value: T) => void,
  ) => (
    <DraftTextarea
      key={label}
      label={t(label)}
      value={format(value)}
      disabled={busy}
      onChange={(text) => {
        const next = parse(text);
        update(next);
        return format(next);
      }}
    />
  );
  const installSwitch = (key: 'scripts' | 'sqliteFallback', labelKey: string) => (
    <FormRow className="workspace-setting">
      <b>{t(labelKey)}</b>
      <ToggleSwitch
        checked={Boolean(install?.[key])}
        label={t(labelKey)}
        disabled={busy}
        onChange={(value) => changeInstall({ [key]: value } as Partial<StarterInstall>)}
      />
    </FormRow>
  );
  const installTab =
    install !== undefined && m ? (
      <>
        <FormRow className="workspace-setting">
          <b>{t('starter.oneClick')}</b>
          <ToggleSwitch
            checked
            label={t('starter.oneClick')}
            disabled={busy}
            onChange={() => change({ install: undefined })}
          />
        </FormRow>
        <Tabs
          className="workspace-tabs starter-install-tabs"
          role="tablist"
          aria-label={t('starter.tab.install')}
        >
          {INSTALL_SECTIONS.filter(
            ([section]) => engineKind !== 'node' || !['environment', 'files', 'setup'].includes(section),
          ).map(([section, label]) => (
            <UITab
              key={section}
              id={`starter-install-tab-${section}`}
              type="button"
              role="tab"
              aria-selected={installSection === section}
              aria-controls="starter-install-panel"
              className={installSection === section ? 'selected' : ''}
              onClick={() => setInstallSection(section)}
            >
              {t(label)}
            </UITab>
          ))}
        </Tabs>
        <div
          id="starter-install-panel"
          role="tabpanel"
          aria-labelledby={`starter-install-tab-${installSection}`}
          className="starter-install-section"
        >
          {installSection === 'texts' && (
            <>
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.texts')}</h2>
                <p>{t('starter.textsHint')}</p>
              </SectionHeader>
              {installField('starter.installTitle', installText('title'), (value) =>
                changeInstallText('title', value),
              )}
              {installField('starter.installButton', installText('button'), (value) =>
                changeInstallText('button', value),
              )}
              {installField('starter.installPending', installText('pending'), (value) =>
                changeInstallText('pending', value),
              )}
              {installField('starter.installDone', installText('done'), (value) =>
                changeInstallText('done', value),
              )}
              {installField(
                'starter.installLog',
                editableStarterText(install.log, language),
                (value) => changeInstall({ log: optionalText(install.log, value) }),
                t('installation.log'),
              )}
              {installField('starter.installBackup', installText('backup'), (value) =>
                changeInstallText('backup', value),
              )}
              {installArea(
                'starter.installHint',
                installText('hint'),
                (value) => changeInstallText('hint', value),
                2,
              )}
              {installArea('starter.installUnsaved', installText('unsaved'), (value) =>
                changeInstallText('unsaved', value),
              )}
            </>
          )}
          {installSection === 'phases' && (
            <>
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.phases')}</h2>
                <p>{t('starter.phasesHint')}</p>
              </SectionHeader>
              {(
                [
                  'preparing',
                  'installing',
                  'publishing',
                  'database',
                  'configuring',
                  'downloading',
                  'extracting',
                ] as const
              ).map((key) =>
                installField(`starter.phase.${key}`, phaseValue(key), (value) => changePhase(key, value)),
              )}
            </>
          )}
          {installSection === 'engine' && engineKind === 'node' && (
            <>
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.engineNode')}</h2>
              </SectionHeader>
              {collectionArea('starter.payloadFiles', install.payload.files, listText, parseList, (files) =>
                changeInstall({ payload: { ...install.payload, files } }),
              )}
            </>
          )}
          {installSection === 'engine' && engineKind !== 'node' && (
            <>
              <FormRow className="workspace-setting">
                <b>{t('starter.engine')}</b>
                <div className="starter-chips">
                  <Button
                    selected={Boolean(engineKind === 'composer')}
                    variant="ghost"
                    type="button"
                    className={`starter-chip ${engineKind === 'composer' ? 'selected' : ''}`}
                    disabled={busy}
                    onClick={() => switchEngine('composer')}
                  >
                    {t('starter.engineComposer')}
                  </Button>
                  <Button
                    selected={Boolean(engineKind === 'archive')}
                    variant="ghost"
                    type="button"
                    className={`starter-chip ${engineKind === 'archive' ? 'selected' : ''}`}
                    disabled={busy}
                    onClick={() => switchEngine('archive')}
                  >
                    {t('starter.engineArchive')}
                  </Button>
                </div>
              </FormRow>
              <InfoNotice className="workspace-hint">{t('starter.engineHint')}</InfoNotice>
              {m.php &&
                !m.inheritEngines &&
                installField('starter.phpMinVersion', install.phpMinVersion ?? '', (value) =>
                  changeInstall({ phpMinVersion: value.trim() || undefined }),
                )}
              {engineKind === 'composer' ? (
                <>
                  {installField('starter.createProject', install.createProject, (value) =>
                    changeInstall({ createProject: value }),
                  )}
                  {collectionArea(
                    'starter.phpVersions',
                    install.phpVersions ?? [],
                    listText,
                    parseList,
                    (versions) => changeInstall({ phpVersions: versions.length ? versions : undefined }),
                  )}
                  {installSwitch('scripts', 'starter.scripts')}
                  {collectionArea(
                    'starter.payloadFiles',
                    install.payload.files,
                    listText,
                    parseList,
                    (files) => changeInstall({ payload: { ...install.payload, files } }),
                  )}
                  {collectionArea('starter.then', install.then, commandText, parseCommands, (steps) => {
                    const patch: Partial<StarterInstall> = {};
                    // biome-ignore lint/suspicious/noThenProperty: the Composer step list is named "then" by the starter manifest
                    (patch as { then?: string[][] }).then = steps;
                    changeInstall(patch);
                  })}
                </>
              ) : (
                install.archive &&
                (() => {
                  const archive = install.archive;
                  return (
                    <>
                      {installField('starter.releaseUrl', archive.release?.url ?? '', (value) =>
                        changeInstall({
                          archive: {
                            ...archive,
                            release: value.trim()
                              ? { url: value.trim(), path: archive.release?.path ?? [] }
                              : undefined,
                          },
                        }),
                      )}
                      {archive.release &&
                        collectionArea(
                          'starter.releasePath',
                          archive.release.path,
                          listText,
                          parseList,
                          (path) =>
                            changeInstall({
                              archive: { ...archive, release: { url: archive.release?.url ?? '', path } },
                            }),
                        )}
                      {installField('starter.archiveUrl', archive.url, (value) =>
                        changeInstall({ archive: { ...archive, url: value } }),
                      )}
                      {installField('starter.checksumUrl', archive.checksumUrl ?? '', (value) =>
                        changeInstall({ archive: { ...archive, checksumUrl: value || undefined } }),
                      )}
                      {installField('starter.archiveSha256', archive.sha256 ?? '', (value) =>
                        changeInstall({ archive: { ...archive, sha256: value.trim() || undefined } }),
                      )}
                      {collectionArea(
                        'starter.archivePhpChecksums',
                        archive.sha256ByPhpVersion ?? {},
                        mapText,
                        parseMap,
                        (sha256ByPhpVersion) =>
                          changeInstall({ archive: { ...archive, sha256ByPhpVersion } }),
                      )}
                      {installField('starter.maxArchiveBytes', String(archive.maxArchiveBytes), (value) =>
                        changeInstall({ archive: { ...archive, maxArchiveBytes: Number(value) || 0 } }),
                      )}
                      {installField('starter.extractFromDir', archive.extract.fromDir, (value) =>
                        changeInstall({
                          archive: { ...archive, extract: { ...archive.extract, fromDir: value } },
                        }),
                      )}
                      {installField('starter.extractTo', archive.extract.to, (value) =>
                        changeInstall({
                          archive: { ...archive, extract: { ...archive.extract, to: value } },
                        }),
                      )}
                      {collectionArea(
                        'starter.requiredFiles',
                        archive.extract.requiredFiles,
                        listText,
                        parseList,
                        (requiredFiles) =>
                          changeInstall({
                            archive: { ...archive, extract: { ...archive.extract, requiredFiles } },
                          }),
                      )}
                      {installField('starter.payloadName', install.payload.composerName ?? '', (value) =>
                        changeInstall({ payload: { ...install.payload, composerName: value || undefined } }),
                      )}
                    </>
                  );
                })()
              )}
              {collectionArea('starter.console', install.console, commandText, parseCommands, (console) =>
                changeInstall({ console }),
              )}
              {collectionArea(
                'starter.consoleWithDb',
                install.consoleWithDb,
                commandText,
                parseCommands,
                (consoleWithDb) => changeInstall({ consoleWithDb }),
              )}
            </>
          )}
          {installSection === 'options' && (
            <>
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.installOptions')}</h2>
                {engineKind === 'composer' && <p>{t('starter.projectVariantsHint')}</p>}
              </SectionHeader>
              {installField('starter.nodeBuildScript', install.nodeBuildScript ?? '', (value) =>
                changeInstall({
                  nodeBuildScript: value.trim() || undefined,
                  pnpmAllowedBuilds: value.trim() ? install.pnpmAllowedBuilds : undefined,
                }),
              )}
              {nodeBuildScriptInvalid && (
                <NoticeText role="alert" className="workspace-error">
                  {t('starter.nodeBuildScriptInvalid')}
                </NoticeText>
              )}
              {install.nodeBuildScript &&
                collectionArea(
                  'starter.pnpmAllowedBuilds',
                  install.pnpmAllowedBuilds ?? [],
                  (names) => names.join('\n'),
                  (value) => [...new Set(parseList(value))],
                  (pnpmAllowedBuilds) => changeInstall({ pnpmAllowedBuilds }),
                )}
              {install.nodeScaffold &&
                objectEditor(
                  'nodeScaffold',
                  t('starter.nodeScaffoldOptions'),
                  install.nodeScaffold,
                  (value) => {
                    const options = value.options as
                      | Partial<NonNullable<NodeScaffold['options']>>
                      | null
                      | undefined;
                    if (
                      typeof value.initializer !== 'string' ||
                      typeof value.outputDir !== 'string' ||
                      !Array.isArray(value.templates) ||
                      !value.templates.length ||
                      !value.templates.every(
                        (item) => item && typeof item.id === 'string' && typeof item.preset === 'string',
                      ) ||
                      (value.initializerFlags !== undefined &&
                        (!Array.isArray(value.initializerFlags) ||
                          !value.initializerFlags.every((flag) => typeof flag === 'string'))) ||
                      (value.customTemplate !== undefined &&
                        (!value.customTemplate ||
                          typeof value.customTemplate !== 'object' ||
                          !('label' in value.customTemplate) ||
                          !('hint' in value.customTemplate) ||
                          !('invalid' in value.customTemplate))) ||
                      (options !== undefined &&
                        (!options ||
                          !Array.isArray(options.command) ||
                          !options.command.every((arg) => typeof arg === 'string') ||
                          (options.flags !== undefined &&
                            (!Array.isArray(options.flags) ||
                              !options.flags.every((flag) => typeof flag === 'string'))) ||
                          !Array.isArray(options.items) ||
                          !options.items.every((item) => item && typeof item.id === 'string')))
                    )
                      throw new Error();
                    changeInstall({ nodeScaffold: value as unknown as NodeScaffold });
                  },
                )}
              {install.nodeScaffold && objects.nodeScaffold?.invalid && (
                <NoticeText role="alert" className="workspace-error">
                  {t('err.projectTemplateInvalid')}
                </NoticeText>
              )}
              {engineKind === 'composer' &&
                (!projectVariants ||
                  (Array.isArray(variantItems) &&
                    variantItems.every((item) => item && typeof item === 'object'))) && (
                  <StarterProjectVariantsEditor
                    value={projectVariants ?? { items: [] }}
                    change={(projectVariants) => changeInstall({ projectVariants })}
                    language={language}
                    disabled={busy}
                    notify={notify}
                  />
                )}
              {variantsInvalid && (
                <NoticeText role="alert" className="workspace-error">
                  {t('starter.projectVariantsInvalid')}
                </NoticeText>
              )}
            </>
          )}
          {installSection === 'environment' && (
            <>
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.envTitle')}</h2>
                <p>{t('starter.envHint')}</p>
              </SectionHeader>
              {installField('starter.envSource', install.envSource ?? '', (value) =>
                changeInstall({ envSource: value || undefined }),
              )}
              {collectionArea('workspace.variables', install.env, mapText, parseMap, (env) =>
                changeInstall({ env }),
              )}
              {collectionArea('starter.envSqlite', install.envSqlite, mapText, parseMap, (envSqlite) =>
                changeInstall({ envSqlite }),
              )}
              {collectionArea('starter.envServer', install.envServer, mapText, parseMap, (envServer) =>
                changeInstall({ envServer }),
              )}
              {installField('starter.sqliteDir', install.sqliteDir ?? '', (value) =>
                changeInstall({ sqliteDir: value || undefined }),
              )}
              {installSwitch('sqliteFallback', 'starter.sqliteFallback')}
            </>
          )}
          {installSection === 'files' && (
            <>
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.keepTitle')}</h2>
                <p>{t('starter.keepHint')}</p>
              </SectionHeader>
              {collectionArea('starter.keep', install.keep, listText, parseList, (keep) =>
                changeInstall({ keep }),
              )}
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.randomTitle')}</h2>
                <p>{t('starter.randomHint')}</p>
              </SectionHeader>
              {collectionArea(
                'starter.randomHex',
                Object.fromEntries(
                  Object.entries(install.randomHex).map(([name, bytes]) => [name, String(bytes)]),
                ),
                mapText,
                parseMap,
                (value) =>
                  changeInstall({
                    randomHex: Object.fromEntries(
                      Object.entries(value).map(([name, bytes]) => [name, Number(bytes)]),
                    ),
                  }),
              )}
              <SectionHeader className="workspace-section-head">
                <h2>{t('starter.configTitle')}</h2>
                <p>{t('starter.configHint')}</p>
              </SectionHeader>
              {collectionArea(
                'starter.configFiles',
                install.configFiles,
                (files) => files.map(({ template, to }) => `${template}=${to}`).join('\n'),
                (text) => Object.entries(parseMap(text)).map(([template, to]) => ({ template, to })),
                (configFiles) => changeInstall({ configFiles }),
              )}
              {collectionArea(
                'starter.configPatches',
                install.configPatches,
                (patches) => patches.map(({ template, to }) => `${template}=${to}`).join('\n'),
                (text) => Object.entries(parseMap(text)).map(([template, to]) => ({ template, to })),
                (configPatches) => changeInstall({ configPatches }),
              )}
            </>
          )}
          {installSection === 'setup' && (
            <>
              <StarterOptionSwitch
                label={t('starter.setupEnabled')}
                checked={Boolean(install.setup)}
                disabled={busy}
                onChange={(enabled) => {
                  setObjects(({ settings }) => ({ settings }));
                  changeInstall({
                    setup: enabled
                      ? {
                          databaseHint: '',
                          done: '',
                          invalidInput: '',
                          fields: [],
                          drivers: Object.fromEntries(m.database.engines.map((engine) => [engine, engine])),
                          command: [],
                          request: {},
                          resultFile: '',
                        }
                      : undefined,
                  });
                }}
              />
              {install.setup && (
                <StarterSetupEditor
                  value={install.setup}
                  change={(setup) => changeInstall({ setup })}
                  language={language}
                  disabled={busy}
                  requestEditor={objectEditor(
                    'request',
                    t('starter.setupRequest'),
                    install.setup.request,
                    (request) => {
                      if (install.setup) changeInstall({ setup: { ...install.setup, request } });
                    },
                  )}
                />
              )}
            </>
          )}
        </div>
      </>
    ) : (
      <Panel className="workspace-card starter-empty-config">
        <p>{t('starter.oneClickOff')}</p>
        <Button type="button" className="secondary-button" disabled={busy} onClick={() => toggleInstall()}>
          <Plus size={14} />
          {t('starter.oneClickOn')}
        </Button>
      </Panel>
    );
  const editor = draft && m && (
    <>
      <Tabs className="workspace-tabs" role="tablist">
        {EDITOR_TABS.map((item) => (
          <UITab
            type="button"
            role="tab"
            aria-selected={tab === item}
            className={tab === item ? 'selected' : ''}
            key={item}
            onClick={() => setTab(item)}
          >
            {t(EDITOR_TAB_KEYS[item] ?? `starter.tab.${item}`)}
          </UITab>
        ))}
      </Tabs>
      <Panel layout="column" className="workspace-card starter-panel">
        {['general', 'install', 'database', 'node', 'messages'].includes(tab) && (
          <FormRow className="workspace-setting">
            <b>{t('starter.textLanguage')}</b>
            <Select
              aria-label={t('starter.textLanguage')}
              disabled={busy}
              value={language}
              onChange={(event) => setLanguage(event.target.value)}
            >
              {STARTER_LANGUAGES.map((code) => (
                <option key={code} value={code}>
                  {new Intl.DisplayNames([code], { type: 'language' }).of(code)}
                </option>
              ))}
            </Select>
          </FormRow>
        )}
        {invalid && (
          <NoticeText className="workspace-error" role="alert">
            {t(domainAliasesInvalid ? 'starter.domainAliasesInvalid' : 'starter.invalidJson')}
          </NoticeText>
        )}

        {tab === 'general' && (
          <>
            <SectionHeader className="workspace-section-head">
              <h2>{t('starter.tab.general')}</h2>
              <p>{t('starter.generalHint')}</p>
            </SectionHeader>
            {!idValid && (
              <NoticeText className="workspace-error" role="alert">
                {t('err.projectTemplateInvalid')}
              </NoticeText>
            )}
            {field('id', m.id, (id) => change({ id }), !!draft.revision)}
            {collectionArea('starter.domainAliases', domainAliases ?? [], listText, parseList, (aliases) =>
              change({ domainAliases: aliases.length ? aliases : undefined }),
            )}
            {field('name', editableStarterText(m.name, language), (value) =>
              change({ name: editStarterText(m.name, language, value) }),
            )}
            {field('order', String(m.order ?? 0), (order) => change({ order: Number(order) }))}
            {field('projectRoot', m.projectRoot, (projectRoot) => change({ projectRoot }))}
            {field('webRoot', m.webRoot ?? '', (webRoot) => change({ webRoot: webRoot || null }))}
            {area('description', editableStarterText(m.description, language), (value) =>
              change({ description: editStarterText(m.description, language, value) }),
            )}
            {area('nextStep', editableStarterText(m.nextStep, language), (value) =>
              change({ nextStep: editStarterText(m.nextStep, language, value) }),
            )}
            {area('createdMessage', editableStarterText(m.createdMessage, language), (value) =>
              change({ createdMessage: optionalText(m.createdMessage, value) }),
            )}
            <StarterOptionSwitch
              label={t('starter.inheritEngines')}
              checked={Boolean(m.inheritEngines)}
              disabled={busy}
              onChange={(inheritEngines) => change({ inheritEngines })}
            />
            <FormRow className="workspace-setting">
              <b>{t('starter.httpPreference')}</b>
              <div className="starter-chips">
                {(['any', 'apache', 'nginx', 'caddy'] as const).map((value) => (
                  <Button
                    selected={Boolean(m.httpPreference === value)}
                    variant="ghost"
                    type="button"
                    key={value}
                    className={`starter-chip ${m.httpPreference === value ? 'selected' : ''}`}
                    disabled={busy}
                    onClick={() => change({ httpPreference: value })}
                  >
                    {value === 'any' ? t('starter.any') : value}
                  </Button>
                ))}
              </div>
            </FormRow>
            <FormRow className="workspace-setting">
              <b>{t('services.group.runtime')}</b>
              <div className="starter-chips">
                {(['php', 'node'] as const).map((runtime) => (
                  <Button
                    selected={Boolean(m[runtime])}
                    variant="ghost"
                    type="button"
                    key={runtime}
                    className={`starter-chip ${m[runtime] ? 'selected' : ''}`}
                    disabled={busy}
                    onClick={() => change({ [runtime]: !m[runtime] })}
                  >
                    {runtime === 'php' ? 'PHP' : 'Node.js'}
                  </Button>
                ))}
              </div>
            </FormRow>
            <FormRow className="workspace-setting">
              <b>{t('starter.requiredAddons')}</b>
              <div className="starter-chips">
                {RUNTIME_ADDONS.map((addon) => {
                  const selected = m.requiredAddons?.includes(addon) ?? false;
                  return (
                    <Button
                      selected={selected}
                      aria-pressed={selected}
                      variant="ghost"
                      type="button"
                      key={addon}
                      className={`starter-chip ${selected ? 'selected' : ''}`}
                      disabled={busy}
                      onClick={() =>
                        change({
                          requiredAddons: RUNTIME_ADDONS.filter((item) =>
                            item === addon ? !selected : m.requiredAddons?.includes(item),
                          ),
                        })
                      }
                    >
                      {t(`addons.${addon}.title`)}
                    </Button>
                  );
                })}
              </div>
            </FormRow>
            <StarterRows<ScaffoldExample>
              label={t('starter.examples')}
              rows={m.examples ?? []}
              disabled={busy}
              add={() => ({ id: '', label: '' })}
              change={(examples) => {
                change({ examples });
                setObjects((current) =>
                  Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith('example-'))),
                );
              }}
              canRemove={(example) => m.examples?.length === 1 || example !== m.examples?.[0]}
            >
              {(example, update) => (
                <>
                  {field('exampleId', example.id, (id) => update({ ...example, id }))}
                  {field('name', editableStarterText(example.label, language), (value) =>
                    update({ ...example, label: editStarterText(example.label, language, value) }),
                  )}
                  {area('description', editableStarterText(example.description, language), (value) =>
                    update({ ...example, description: optionalText(example.description, value) }),
                  )}
                  {area('nextStep', editableStarterText(example.nextStep, language), (value) =>
                    update({ ...example, nextStep: optionalText(example.nextStep, value) }),
                  )}
                  {objectEditor(
                    `example-database-${m.examples?.indexOf(example)}`,
                    t('common.database'),
                    example.database ?? {},
                    (value) =>
                      update({
                        ...example,
                        database: Object.keys(value).length
                          ? (value as ScaffoldExample['database'])
                          : undefined,
                      }),
                  )}
                  {objectEditor(
                    `example-installer-${m.examples?.indexOf(example)}`,
                    t('starter.exampleInstaller'),
                    example.installer ?? {},
                    (value) =>
                      update({
                        ...example,
                        installer: Object.keys(value).length
                          ? (value as ScaffoldExample['installer'])
                          : undefined,
                      }),
                  )}
                </>
              )}
            </StarterRows>
            {!!m.examples?.length && (
              <InfoNotice className="workspace-hint">{t('starter.examplesHint')}</InfoNotice>
            )}
            {objectEditor('settings', t('starter.settings'), m.settings, (settings) =>
              change({ settings: settings as Record<string, string> }),
            )}
          </>
        )}
        {tab === 'install' && installTab}
        {tab === 'web' && (
          <>
            <SectionHeader className="workspace-section-head">
              <h2>{t('workspace.tab.web')}</h2>
              <p>{t('starter.webHint')}</p>
            </SectionHeader>
            <div className="workspace-file-tabs">
              {ENGINES.map((item) => (
                <Button
                  selected={Boolean(engine === item)}
                  variant="ghost"
                  type="button"
                  key={item}
                  className={`${engine === item ? 'selected' : ''} ${
                    `${item}.conf` in draft.assets ? 'starter-has-file' : ''
                  }`}
                  onClick={() => setEngine(item)}
                >
                  <FileCode2 size={13} />
                  {item}
                </Button>
              ))}
            </div>
            <InfoNotice className="workspace-hint" icon={AlertTriangle}>
              {t(engine === 'apache' ? 'starter.apacheHint' : 'starter.replaceHint')}
            </InfoNotice>
            {`${engine}.conf` in draft.assets ? (
              <div className="workspace-file-section">
                <div className="workspace-file-head">
                  <div>
                    <FileCode2 size={13} />
                    <PathBadge>{`.osp/${engine}/${m.id || '<id>'}.conf`}</PathBadge>
                  </div>
                  <Button
                    variant="ghost"
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => asset(`${engine}.conf`, null)}
                  >
                    {t('starter.deleteFile')}
                  </Button>
                </div>
                <ConfigEditor
                  file={`${engine}.conf`}
                  label={t('starter.config')}
                  value={draft.assets[`${engine}.conf`]}
                  disabled={busy}
                  onChange={(value) => asset(`${engine}.conf`, value)}
                />
              </div>
            ) : (
              <Panel className="workspace-card starter-empty-config">
                <p>{t('starter.webNone')}</p>
                <Button
                  type="button"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => asset(`${engine}.conf`, '')}
                >
                  <Plus size={14} />
                  {t('starter.createConf')}
                </Button>
              </Panel>
            )}
            <SectionHeader className="workspace-section-head">
              <h2>{t('starter.tokens')}</h2>
            </SectionHeader>
            <Table className="starter-token-table">
              <thead>
                <tr>
                  <th>{t('starter.tokenVariable')}</th>
                  <th>{t('starter.description')}</th>
                </tr>
              </thead>
              <tbody>
                {TOKENS.map(([token, key]) => (
                  <tr key={token}>
                    <td>
                      <code>{token}</code>
                    </td>
                    <td>{t(key)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </>
        )}
        {tab === 'files' && (
          <>
            <SectionHeader className="workspace-section-head">
              <h2>{t('starter.tab.files')}</h2>
              <p>{t('starter.filesHint')}</p>
            </SectionHeader>
            {field('readmePath', m.readmePath ?? '', (readmePath) =>
              change({ readmePath: readmePath || null }),
            )}
            {collectionArea('starter.directories', m.directories, listText, parseList, (directories) =>
              change({ directories }),
            )}
            {collectionArea(
              'starter.applicationFiles',
              m.applicationFiles ?? [],
              listText,
              parseList,
              (applicationFiles) => change({ applicationFiles }),
            )}
            <div className="starter-file-row">
              <Input
                aria-label={t('starter.path')}
                value={newFile}
                disabled={busy}
                placeholder="files/public/index.php"
                onChange={(e) => setNewFile(e.target.value)}
              />
              <Button
                type="button"
                className="secondary-button"
                disabled={busy || !newFile || newFile in draft.assets}
                onClick={() => {
                  asset(newFile, '');
                  setFile(newFile);
                }}
              >
                <Plus size={14} />
                {t('starter.addFile')}
              </Button>
            </div>
            <div className="workspace-file-tabs">
              {Object.keys(draft.assets)
                .filter((path) => !ENGINES.some((server) => path === `${server}.conf`))
                .map((path) => (
                  <Button
                    selected={Boolean(file === path)}
                    variant="ghost"
                    type="button"
                    key={path}
                    className={file === path ? 'selected' : ''}
                    onClick={() => setFile(path)}
                  >
                    {path}
                  </Button>
                ))}
            </div>
            {file in draft.assets ? (
              <div className="workspace-file-section">
                <div className="workspace-file-head">
                  <div>
                    <FileCode2 size={13} />
                    <b>{file}</b>
                  </div>
                  <Button
                    variant="ghost"
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => asset(file, null)}
                  >
                    {t('starter.deleteFile')}
                  </Button>
                </div>
                <ConfigEditor
                  file={file}
                  label={file}
                  value={draft.assets[file]}
                  disabled={busy}
                  onChange={(value) => asset(file, value)}
                />
              </div>
            ) : (
              <p className="empty-note">{t('starter.selectFile')}</p>
            )}
          </>
        )}
        {tab === 'database' && (
          <>
            <SectionHeader className="workspace-section-head">
              <h2>{t('common.database')}</h2>
              <p>{t('starter.databaseHint')}</p>
            </SectionHeader>
            <FormRow className="workspace-setting">
              <b>{t('starter.databaseEnabled')}</b>
              <ToggleSwitch
                checked={m.database.enabled}
                label={t('starter.databaseEnabled')}
                disabled={busy}
                onChange={(value) => change({ database: { ...m.database, enabled: value } })}
              />
            </FormRow>
            {area('databaseSqliteHint', editableStarterText(m.database.sqliteHint, language), (value) =>
              change({ database: { ...m.database, sqliteHint: optionalText(m.database.sqliteHint, value) } }),
            )}
            {area('databaseMissing', editableStarterText(m.database.missing, language), (value) =>
              change({ database: { ...m.database, missing: optionalText(m.database.missing, value) } }),
            )}
            <FormRow className="workspace-setting">
              <b>{t('starter.databaseEngines')}</b>
              <div className="starter-chips">
                {DB_ENGINES.map((name) => (
                  <Button
                    selected={Boolean(m.database.engines.includes(name))}
                    variant="ghost"
                    type="button"
                    key={name}
                    className={`starter-chip ${m.database.engines.includes(name) ? 'selected' : ''}`}
                    disabled={busy || !m.database.enabled}
                    onClick={() =>
                      change({
                        database: {
                          ...m.database,
                          engines: m.database.engines.includes(name)
                            ? m.database.engines.filter((item) => item !== name)
                            : [...m.database.engines, name],
                          defaultEngine:
                            m.database.defaultEngine === name ? 'none' : m.database.defaultEngine,
                        },
                      })
                    }
                  >
                    {name}
                  </Button>
                ))}
              </div>
            </FormRow>
            <FormRow className="workspace-setting">
              <b>{t('starter.databaseDefault')}</b>
              <div className="starter-chips">
                {['none', ...m.database.engines].map((value) => (
                  <Button
                    selected={Boolean(m.database.defaultEngine === value)}
                    variant="ghost"
                    type="button"
                    key={value}
                    className={`starter-chip ${m.database.defaultEngine === value ? 'selected' : ''}`}
                    disabled={busy || !m.database.enabled}
                    onClick={() => change({ database: { ...m.database, defaultEngine: value } })}
                  >
                    {value === 'none' ? t('projectDb.later') : value}
                  </Button>
                ))}
              </div>
            </FormRow>
          </>
        )}
        {tab === 'node' && (
          <>
            <StarterOptionSwitch
              label={t('starter.nodeToolsEnabled')}
              checked={Boolean(m.nodeTools)}
              disabled={busy}
              onChange={(enabled) =>
                change({
                  node: m.node || enabled,
                  nodeToolsDisabled: !enabled || undefined,
                  nodeTools: enabled
                    ? {
                        minVersion: [0, 0],
                        dependency: '',
                        configFiles: [],
                        portLabel: '',
                        runtimeHint: '',
                        actions: [],
                      }
                    : undefined,
                })
              }
            />
            {m.nodeTools && (
              <StarterNodeEditor
                value={m.nodeTools}
                change={(nodeTools) => change({ nodeTools })}
                language={language}
                disabled={busy}
                messages={m.messages}
              />
            )}
          </>
        )}
        {tab === 'messages' && (
          <StarterMessagesEditor
            value={Object.entries(m.messages)}
            change={(value) => change({ messages: Object.fromEntries(value) })}
            language={language}
            disabled={busy}
            referenced={m.nodeTools?.actions.map(({ labelKey }) => labelKey) ?? []}
          />
        )}
        {tab === 'json' && (
          <>
            <SectionHeader className="workspace-section-head">
              <h2>starter.json</h2>
              <p>{t('starter.jsonHint')}</p>
            </SectionHeader>
            <ConfigEditor
              file="starter.json"
              label="starter.json"
              value={json}
              disabled={busy}
              onChange={(value) => {
                setJson(value);
                try {
                  const manifest = JSON.parse(value);
                  if (
                    !manifest ||
                    typeof manifest !== 'object' ||
                    typeof manifest.id !== 'string' ||
                    !manifest.database ||
                    !Array.isArray(manifest.directories) ||
                    (manifest.domainAliases !== undefined &&
                      (!Array.isArray(manifest.domainAliases) ||
                        manifest.domainAliases.some((alias: unknown) => typeof alias !== 'string'))) ||
                    (manifest.examples !== undefined &&
                      (!Array.isArray(manifest.examples) ||
                        !manifest.examples.every(
                          (example: unknown) =>
                            !!example &&
                            typeof example === 'object' &&
                            'id' in example &&
                            typeof example.id === 'string',
                        ))) ||
                    (manifest.requiredAddons !== undefined &&
                      (!Array.isArray(manifest.requiredAddons) ||
                        !manifest.requiredAddons.every((addon: unknown) =>
                          RUNTIME_ADDONS.some((id) => id === addon),
                        )))
                  )
                    throw new Error();
                  setDraft({ ...draft, manifest });
                  setObjects({});
                  setJsonInvalid(false);
                } catch {
                  setJsonInvalid(true);
                }
              }}
            />
          </>
        )}
      </Panel>
    </>
  );
  return (
    <section className="project-workspace starter-workspace">
      <Button
        variant="ghost"
        type="button"
        className="text-button workspace-back"
        disabled={busy}
        onClick={() =>
          void (draft
            ? discard().then((ok) => {
                if (ok) {
                  setDraft(null);
                  setTab('general');
                }
              })
            : discard().then((ok) => {
                if (ok) onClose();
              }))
        }
      >
        <ArrowLeft size={15} />
        {draft ? t('starter.allTemplates') : t('workspace.allProjects')}
      </Button>
      <PageHeader
        eyebrow={t('nav.projects')}
        heading={draft ? starterText(m?.name, lang) || t('starter.new') : t('starter.title')}
        description={draft ? `starters/${m?.id}/` : t('starter.hint')}
        action={
          <Actions className="row-actions">
            {draft ? (
              <>
                <Button
                  type="button"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => void create(draft)}
                >
                  <Copy size={15} />
                  {t('starter.duplicate')}
                </Button>
                <Button
                  type="button"
                  className="secondary-button"
                  disabled={busy || !draft.revision}
                  onClick={() =>
                    void run(async () => {
                      if (await askConfirm(t('starter.deleteConfirm'), t('starter.title'))) {
                        await deleteProjectStarter(draft);
                        setDraft(null);
                        await refresh();
                      }
                    })
                  }
                >
                  <Trash2 size={15} />
                  {t('common.delete')}
                </Button>
                <Button
                  variant="primary"
                  type="button"
                  className="primary-button"
                  disabled={busy || !dirty || !idValid || invalid}
                  onClick={() => void save()}
                >
                  <Save size={15} />
                  {t('common.save')}
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  className="secondary-button"
                  disabled={busy}
                  onClick={() => void run(openProjectStartersFolder)}
                >
                  <FolderOpen size={15} />
                  {t('common.openFolder')}
                </Button>
                <Button
                  variant="primary"
                  type="button"
                  className="primary-button"
                  disabled={busy}
                  onClick={() => void create()}
                >
                  <Plus size={15} />
                  {t('starter.new')}
                </Button>
              </>
            )}
          </Actions>
        }
      />
      {draft ? editor : catalog}
    </section>
  );
}
