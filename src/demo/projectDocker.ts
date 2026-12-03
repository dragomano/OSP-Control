import type { OsPanelProject } from '../ospanel';
import type { DockerExportModule, DockerExportOptions, DockerExportPreview } from '../projectDocker';
import { normalizeProjectDomain } from '../projectDomain';
import { projectDomains, type WorkspaceDatabase } from '../projectWorkspace';
import { demoWebConfig, WEB_IMAGES, type WebEngine } from './dockerWebConfig';

const DATABASE_IMAGES = { 'MySQL-8.4': 'mysql:8.4', 'MariaDB-11.8': 'mariadb:11.8' } as const;
type DatabaseEngine = keyof typeof DATABASE_IMAGES;

function configuredWebEngine(value: string | undefined): WebEngine | undefined {
  return (Object.keys(WEB_IMAGES) as WebEngine[]).find(
    (engine) => value?.toLowerCase().split('-')[0] === engine.toLowerCase(),
  );
}

function directory(value: string | undefined, projectRoot: string): string {
  const relative = (value?.trim() === 'auto' ? '' : (value ?? ''))
    .replace(/\\/g, '/')
    .replace('{base_dir}', '.')
    .replace('{project_root}', projectRoot)
    .replace(/^\.\//, '');
  return /^(?:[\p{L}\p{N}_. -]+\/)*[\p{L}\p{N}_. -]+$/u.test(relative) && !relative.split('/').includes('..')
    ? relative
    : projectRoot;
}

function containerDirectory(path: string) {
  return path === '.' ? '/app' : `/app/${path}`;
}

function port(input: string | undefined, fallback: number) {
  const value = Number(input);
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : fallback;
}

function sqlEngine(value: string | undefined): DatabaseEngine | undefined {
  const family = value?.toLowerCase().split('-')[0];
  return (Object.keys(DATABASE_IMAGES) as DatabaseEngine[]).find((engine) =>
    engine.toLowerCase().startsWith(`${family}-`),
  );
}

function nodePreview(
  settings: Record<string, string>,
  runtime: string | undefined,
): DockerExportPreview['node'] {
  if (settings.backend_enabled !== 'on' || !runtime) return null;
  const script = /^node\s+([\w./-]+\.(?:mjs|cjs|js))$/.exec(settings.app_start_command?.trim() ?? '')?.[1];
  return {
    module: { name: `Node-${runtime}`, image: `node:${runtime}`, profile: null, exactVersion: true },
    backendPort: port(settings.backend_port, 3000),
    command:
      script && !script.split('/').includes('..') ? ['node', `./${script.replace(/^\.\//, '')}`] : null,
    packageManager: null,
  };
}

export function previewDemoDocker(
  project: OsPanelProject,
  options: DockerExportOptions,
  content: string | null,
  configuredDatabase?: WorkspaceDatabase | null,
): DockerExportPreview {
  const { domain } = project;
  const settings = projectDomains(content, domain).find((section) => section.domain === domain)?.values ?? {};
  const engine = configuredWebEngine(settings.http_engine) ?? configuredWebEngine(project.type) ?? 'Apache';
  const webServer = { name: engine, image: WEB_IMAGES[engine], profile: 'default', exactVersion: false };
  const projectRoot = directory(settings.project_root, '.');
  const runtime = /^Node-(\d+\.\d+\.\d+)$/i.exec(settings.node_engine ?? '')?.[1];
  const node = nodePreview(settings, runtime);
  const webRoot = node ? null : directory(settings.web_root, projectRoot);
  const version = /^(?:PHP-)?(\d+\.\d+(?:\.\d+)?)$/i.exec(
    settings.php_engine && settings.php_engine !== 'auto' ? settings.php_engine : project.php,
  )?.[1];
  const php: DockerExportModule | null =
    version && !node
      ? {
          name: `PHP-${version}`,
          image: `php:${version}-fpm`,
          profile: 'default',
          exactVersion: version.split('.').length === 3,
        }
      : null;

  const defaultDatabase =
    sqlEngine(configuredDatabase?.engine) ??
    sqlEngine(settings.environment?.split(/\s+/).find((name) => sqlEngine(name)));
  const selectedDatabase = php
    ? options.database === undefined
      ? defaultDatabase
      : sqlEngine(options.database)
    : undefined;
  const database = selectedDatabase
    ? {
        module: {
          name: selectedDatabase,
          image: DATABASE_IMAGES[selectedDatabase],
          profile: 'default',
          exactVersion: false,
        },
        name: configuredDatabase?.name ?? null,
      }
    : null;
  const phpExtensions = php ? ['curl', 'intl', 'mysqli', 'pdo_mysql', 'pdo_pgsql', 'pgsql', 'zip'] : [];
  const httpsPort = project.ssl ? port(settings.https_port, 443) : null;
  const aliases = Array.from(
    new Set(
      (settings.server_aliases ?? 'www.{host}').split(/\s+/).flatMap((alias) => {
        const wildcard = alias.startsWith('*.');
        const name = normalizeProjectDomain((wildcard ? alias.slice(2) : alias).replace(/\{host\}/g, domain));
        return name && (name !== domain || wildcard) ? [`${wildcard ? '*.' : ''}${name}`] : [];
      }),
    ),
  );
  const warnings: DockerExportPreview['warnings'] = [
    { code: 'dockerExport.demoPreview' },
    { code: 'dockerExport.ports' },
    { code: 'dockerExport.dns', params: { domain } },
  ];
  if (httpsPort !== null) warnings.push({ code: 'dockerExport.tls' });
  if (node) {
    warnings.push({ code: 'dockerExport.nodeListen', params: { port: String(node.backendPort) } });
    if (!node.command) warnings.push({ code: 'dockerExport.nodeCommandManual' });
  } else if (runtime && !php && webRoot !== null) {
    warnings.push({
      code: 'dockerExport.demoBuild',
      params: { runtime: `Node.js ${runtime}`, root: webRoot },
    });
  } else if (!php && !settings.web_root) {
    warnings.push({ code: 'dockerExport.staticIndex', params: { root: webRoot ?? '.' } });
  }
  if (database) warnings.push({ code: 'dockerExport.databaseSetup' });
  if (php && !database && configuredDatabase?.engine.toLowerCase() === 'sqlite') {
    warnings.push({ code: 'dockerExport.sqlite' });
  }
  if (phpExtensions.length > 0) warnings.push({ code: 'dockerExport.phpExtensions' });

  const preview = {
    revision: 'demo',
    source: options.source,
    hasApplied: true,
    projectRoot,
    webRoot,
    aliases,
    httpsPort,
    webServer,
    php,
    phpExtensions,
    node,
    database,
    databaseChoices: php ? Object.keys(DATABASE_IMAGES) : [],
    output: `.osp-docker/${domain}`,
    warnings,
    files: {},
  } satisfies DockerExportPreview;
  return { ...preview, files: renderFiles(domain, engine, preview) };
}

function requiredEnv(name: string) {
  return `\${${name}:?Set ${name} in .env}`;
}

const DB_VARIABLES = {
  DATABASE: requiredEnv('OSP_DB_NAME'),
  USER: requiredEnv('OSP_DB_USER'),
  PASSWORD: requiredEnv('OSP_DB_PASSWORD'),
};

function renderFiles(
  domain: string,
  engine: WebEngine,
  preview: DockerExportPreview,
): Record<string, string> {
  const { aliases, webRoot, projectRoot, node, php, database } = preview;
  const root = containerDirectory(webRoot ?? projectRoot);
  const config = demoWebConfig(engine, domain, aliases, root, php !== null, node?.backendPort);
  const lines = [
    'services:',
    '  web:',
    `    image: ${preview.webServer.image}`,
    ...('command' in config ? [`    command: ${JSON.stringify(config.command)}`] : []),
    `    ports: ["127.0.0.1:\${OSP_HTTP_PORT:-0}:80"]`,
    '    volumes:',
    `      - "./${config.filename}:${config.target}:ro"`,
  ];
  const files: Record<string, string> = {
    [config.filename]: config.content,
    '.env.example': 'OSP_HTTP_PORT=0\n',
    '.gitignore': '.env\n',
  };
  if (webRoot !== null) {
    const source = webRoot === '.' ? '../..' : `../../${webRoot}`;
    lines.push(`      - ${JSON.stringify(`${source}:${root}:ro`)}`);
  }
  if (node || php) {
    lines.push(`    depends_on: [${node ? 'app' : 'php'}]`);
  }
  if (node) {
    const command = node.command ?? [
      'node',
      '-e',
      "console.error('Set the app command in compose.yaml'); process.exit(1)",
    ];
    lines.push(
      '  app:',
      `    image: ${node.module.image}`,
      '    init: true',
      `    working_dir: ${JSON.stringify(containerDirectory(projectRoot))}`,
      `    command: ${JSON.stringify(command)}`,
      '    volumes: ["../..:/app"]',
      `    environment: { HOST: "0.0.0.0", PORT: "${node.backendPort}" }`,
    );
  }
  if (php) {
    lines.push(
      '  php:',
      `    image: ${php.image}`,
      `    working_dir: ${JSON.stringify(containerDirectory(projectRoot))}`,
      '    volumes: ["../..:/app"]',
    );
    files['php-extensions.txt'] =
      `# Compare with the output of docker compose run --rm --no-deps php php -m\n${preview.phpExtensions.join('\n')}\n`;
  }
  if (php && database) {
    const prefix = database.module.image.startsWith('mariadb:') ? 'MARIADB' : 'MYSQL';
    lines.push(
      '    depends_on: [db]',
      '    environment:',
      '      DB_HOST: db',
      '      DB_PORT: "3306"',
      `      DB_DATABASE: "${DB_VARIABLES.DATABASE}"`,
      `      DB_USERNAME: "${DB_VARIABLES.USER}"`,
      `      DB_PASSWORD: "${DB_VARIABLES.PASSWORD}"`,
      '  db:',
      `    image: ${database.module.image}`,
      '    environment:',
      ...Object.entries(DB_VARIABLES).map(([name, value]) => `      ${prefix}_${name}: "${value}"`),
      `      ${prefix}_ROOT_PASSWORD: "${requiredEnv('OSP_DB_ROOT_PASSWORD')}"`,
      '    volumes: ["db-data:/var/lib/mysql"]',
      'volumes:',
      '  db-data:',
    );
    files['.env.example'] +=
      `OSP_DB_NAME=${database.name ?? ''}\nOSP_DB_USER=app\nOSP_DB_PASSWORD=\nOSP_DB_ROOT_PASSWORD=\n`;
  }
  return { 'compose.yaml': [...lines, ''].join('\n'), ...files };
}
