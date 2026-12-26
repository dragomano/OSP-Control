import type { NodePackageManager } from './nodePackageManagers';
import type { LogSource } from './ospanel';
import { displayProjectDomain, normalizeProjectDomain } from './projectDomain';
import type { ExampleInstaller } from './projectTemplates';

export const PROJECT_ENGINES_UPDATED_EVENT = 'osp-project-engines-updated';

export type WorkspaceDatabase = { engine: string; name: string };
export type WorkspaceExampleInstaller = Pick<ExampleInstaller, 'title' | 'button' | 'ready'> & {
  installed: boolean;
  canBuild?: boolean;
  webRoot: string;
  previousWebRoot?: string | null;
  tool?: { button: ExampleInstaller['button']; installed: boolean } | null;
};

export type ProjectWorkspace = {
  baseDir: string;
  content: string | null;
  files: string[];
  phpFiles?: Record<string, string[]>;
  // Environment files and starter configuration shown in the "Application files" tab.
  applicationFiles?: string[];
  readme?: string | null;
  // Installer marker states by starter ID.
  installers?: Record<string, 'pending' | 'installed' | null>;
  exampleInstaller?: WorkspaceExampleInstaller | null;
  database?: WorkspaceDatabase | null;
  nodeStarterId?: string | null;
  nodePackageManager?: NodePackageManager | null;
  hasPackageJson?: boolean;
  hasComposerJson?: boolean;
  nodeScripts?: string[];
  nodeDefaultPackageManager?: NodePackageManager | null;
};
export type ProjectFileSave = { content: string; backupPath: string | null };
export type ProjectDomainSettings = { domain: string; values: Record<string, string> };
export type ProjectWebSettings = Partial<
  Record<'tls_enabled' | 'http_port' | 'https_port' | 'base_url', string>
>;
export type ProjectLogTarget = { domain: string } & (
  | { kind: 'access' | 'error' }
  | { kind: 'php'; file: string }
);

export function projectLogSource(
  sources: LogSource[],
  baseDir: string,
  target: ProjectLogTarget,
): LogSource | undefined {
  const domain = normalizeProjectDomain(target.domain);
  if (!domain) return undefined;
  if (target.kind !== 'php') {
    const name = `domains/${domain}_${target.kind}.log`;
    return sources.find((source) => source.name.toLowerCase() === name);
  }
  const folder = baseDir.split(/[\\/]/).filter(Boolean).pop()?.toLowerCase();
  return sources.find(
    ({ php }) =>
      php?.domain === domain && php.folder.toLowerCase() === folder && php.files.includes(target.file),
  );
}

// INI comments start outside quotes, after whitespace; commands may contain literal # and ;.
export function iniValueEnd(value: string): number {
  let quote = '';
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if ((char === '"' || char === "'") && value[i - 1] !== '\\') quote = quote === char ? '' : quote || char;
    if (!quote && (char === ';' || char === '#') && (i === 0 || /\s/.test(value[i - 1])))
      return value.slice(0, i).trimEnd().length;
  }
  return value.trimEnd().length;
}

export function projectDomains(content: string | null, fallback: string): ProjectDomainSettings[] {
  const domains: ProjectDomainSettings[] = [];
  let section: ProjectDomainSettings | undefined;
  for (const line of (content ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]/);
    if (header) {
      section = { domain: normalizeProjectDomain(header[1]) ?? header[1], values: {} };
      domains.push(section);
    } else if (section && !/^\s*[;#]/.test(line)) {
      const property = line.match(/^\s*([\w]+)\s*=(.*)$/);
      if (property)
        section.values[property[1].toLowerCase()] = property[2].slice(0, iniValueEnd(property[2])).trim();
    }
  }
  return domains.length ? domains : [{ domain: fallback, values: {} }];
}

// Edit only the selected section, preserving BOM, comments, alignment and unknown fields.
export function patchProjectIni(
  content: string | null,
  domain: string,
  patch: Record<string, string | null>,
): string {
  const newline = content?.includes('\r\n') ? '\r\n' : '\n';
  let next = content ?? `\uFEFF[${domain}]${newline}`;
  for (const [key, value] of Object.entries(patch)) {
    if (!/^\w+$/.test(key) || (value !== null && /[\r\n\0]/.test(value)))
      throw new Error('err.projectWorkspaceInvalid');
    const lines = next.split(newline);
    let start = lines.findIndex((line) => {
      const header = line.replace(/^\uFEFF/, '').match(/^\s*\[([^\]]+)\]/);
      return header && (normalizeProjectDomain(header[1]) ?? header[1]) === domain;
    });
    if (start < 0) {
      lines.push(`[${domain}]`);
      start = lines.length - 1;
    }
    let end = lines.findIndex((line, index) => index > start && /^\s*\[/.test(line));
    if (end < 0) end = lines.length;
    const index = lines.findIndex(
      (line, index) => index > start && index < end && line.match(/^\s*(\w+)\s*=/)?.[1].toLowerCase() === key,
    );
    if (index >= 0) {
      const prefix = lines[index].slice(0, lines[index].indexOf('=') + 1);
      const rest = lines[index].slice(prefix.length);
      const length = iniValueEnd(rest);
      const suffix = rest.slice(length);
      const comment = /[;#]/.test(suffix) ? suffix : '';
      if (value === null) {
        if (comment) lines[index] = `${lines[index].match(/^\s*/)?.[0] ?? ''}${comment.trimStart()}`;
        else lines.splice(index, 1);
      } else lines[index] = `${prefix}${rest.match(/^\s*/)?.[0] || ' '}${value}${comment}`;
    } else if (value !== null) {
      let insertion = end;
      while (insertion > start + 1 && !lines[insertion - 1].trim()) insertion--;
      lines.splice(insertion, 0, `${key.padEnd(17)} = ${value}`);
    }
    next = lines.join(newline);
  }
  return next;
}

export function appendProjectDomain(content: string | null, current: string, input: string): string {
  const domain = normalizeProjectDomain(input);
  if (!domain || domain === 'auto' || domain === 'localhost') throw new Error('err.invalidDomain');
  const domains = projectDomains(content, current);
  if (domains.some((item) => item.domain === domain)) throw new Error('err.projectWorkspaceDuplicate');
  const newline = content?.includes('\r\n') ? '\r\n' : '\n';
  return `${content ?? `[${current}]${newline}`}${newline}[${domain}]${newline}primary_domain    = off${newline}`;
}

export function isProjectEnvironmentFile(file: string): boolean {
  return /(?:^|[/\\])\.env(?:\.[\p{L}\p{N}_-]+(?:\.local)?)?$/u.test(file);
}

export function projectFileLanguage(file: string): string {
  if (isProjectEnvironmentFile(file)) return 'INI';
  const path = file.replace(/\\/g, '/').toLowerCase();
  if (path === '.htaccess' || path.endsWith('/.htaccess')) return 'Apache';
  if (path.startsWith('nginx/')) return 'Nginx';
  if (path.startsWith('apache/')) return 'Apache';
  if (path.startsWith('caddy/')) return 'Caddyfile';
  if (path.endsWith('.php')) return 'PHP';
  if (path.endsWith('.ts')) return 'TypeScript';
  return 'INI';
}

export function projectOpeningUrl(
  domain: string,
  values: ProjectWebSettings,
  defaultTls: boolean,
  defaults?: ProjectWebSettings,
): string {
  const explicit = (value?: string) => (value && value !== 'auto' ? value : undefined);
  const setting = (key: keyof ProjectWebSettings, fallback: string) =>
    explicit(values[key]) ?? explicit(defaults?.[key]) ?? fallback;
  const tls = setting('tls_enabled', defaults || defaultTls ? 'on' : 'off') !== 'off';
  const scheme = tls ? 'https' : 'http';
  const httpPort = setting('http_port', '80');
  const httpsPort = setting('https_port', '443');
  const port = tls ? httpsPort : httpPort;
  const suffix = port === (tls ? '443' : '80') ? '' : `:${port}`;
  const variables: Record<string, string> = {
    host: domain,
    host_decoded: displayProjectDomain(domain),
    host_scheme: scheme,
    scheme_port: suffix,
    http_port: httpPort,
    https_port: httpsPort,
  };
  return setting('base_url', '{host_scheme}://{host}{scheme_port}').replace(
    /\{([a-z_]+)\}/g,
    (match, key: string) => variables[key] ?? match,
  );
}
