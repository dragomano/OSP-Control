import {
  createProject,
  getProjectModuleOptions,
  type OsPanelProject,
  type ProjectActivity,
  readProjectFile,
  saveProjectFile,
} from '../ospanel';
import {
  compatibleStarterNodeEngines,
  compatibleStarterPhpEngines,
  PROJECT_TEMPLATES,
  type ProjectTemplate,
  preferredTemplateEngine,
  preferredTemplateHttpEngine,
} from '../projectTemplates';
import { initialDemoLanguage } from './localization';
import { getDemoNodeVersions } from './nodeVersions';

const sampleFiles: Record<string, Record<string, string>> = {
  flarum: {
    'config.php': `<?php
return [
    'debug' => false,
    'offline' => false,
    'database' => [
        'driver' => 'sqlite',
        'database' => __DIR__ . '/storage/flarum_demo.sqlite',
        'prefix' => '',
    ],
    'url' => 'http://flarum.test',
    'paths' => ['api' => 'api', 'admin' => 'admin'],
];
`,
  },
  laravel: {
    '.env.example': 'APP_ENV=local\nAPP_URL=http://laravel.test\n',
    'public/.htaccess': 'DirectoryIndex index.php\n',
  },
  smf: {
    'public/Settings.php': `<?php
$mbname = 'Demo Forum';
$boardurl = 'http://smf.test';
$language = 'english';
$maintenance = 0;

$db_type = 'mysql';
$db_server = '127.0.0.1';
$db_name = 'smf_demo';
$db_user = 'demo';
$db_passwd = '';
$db_prefix = 'smf_';

$boarddir = __DIR__;
$sourcedir = __DIR__ . '/Sources';
`,
  },
  symfony: {
    '.env': 'APP_ENV=dev\nAPP_URL=http://symfony.test\n',
    '.env.local': 'APP_URL=https://symfony.test\n',
    '.env.dev': 'APP_DEBUG=1\n',
    '.env.dev.local': 'APP_DEBUG=0\n',
  },
  wordpress: {
    'public/uploads/.user.ini': 'memory_limit = 128M\n',
    'public/wp-config.php': `<?php
define('DB_NAME', 'wordpress_demo');
define('DB_USER', 'demo');
define('DB_PASSWORD', '');
define('DB_HOST', '127.0.0.1');
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');

$table_prefix = 'wp_';
define('WP_DEBUG', false);

if (!defined('ABSPATH')) {
    define('ABSPATH', __DIR__ . '/');
}
require_once ABSPATH . 'wp-settings.php';
`,
  },
};

const samplePhpSettings = `; PHP settings for the public document root, including media uploads.
log_errors = On
memory_limit = 256M
upload_max_filesize = 32M
post_max_size = 40M
max_execution_time = 60
`;

function exampleFiles(template: ProjectTemplate, domain: string): Record<string, string> {
  const files: Record<string, string> = {
    ...sampleFiles[template.id],
  };
  if (template.php && template.webRoot === '{base_dir}\\public') {
    files['public/.user.ini'] = samplePhpSettings;
    if (domain === 'php.test') {
      files['public/.user.ini'] += 'error_log = "C:/OSPanel/home/php.test/php-errors.log"\n';
    }
  }
  const assets = template.starter?.assets;
  for (const engine of ['nginx', 'apache', 'caddy']) {
    const config = assets?.[`${engine}.conf`];
    if (!config?.trim()) continue;
    const content = config.replace(/__DOMAIN__/g, domain).replace(/__PHP_PORT__/g, '9000');
    files[`${engine}/${domain}.conf`] =
      engine === 'apache'
        ? `${content.trimEnd()}\n\n# Identify this demo virtual host in HTTP responses.\n<IfModule mod_headers.c>\n    Header set X-Demo-Project "${domain}"\n</IfModule>\n`
        : content;
  }
  for (const { path, source } of template.files) {
    if (!/(?:^|\/)\.htaccess$/.test(path)) continue;
    const content = assets?.[source];
    if (content?.trim()) files[path] = content;
  }
  return files;
}

let examples: Promise<OsPanelProject[]> | undefined;
const activityReference = new Date();

function sampleModifiedAt(index: number): number {
  const day = activityReference.getDate();
  const month = activityReference.getMonth();
  const dayGroup = index % 4;
  const daysAgo = [0, 1, 2 + ((index + day) % 5), 10 + (index % 7)][dayGroup];
  // Vary the times by project and date while giving both themes the same examples.
  const minuteOfDay = 1 + ((index * 173 + (day + month * 31) * 37) % 1439);
  const elapsedMinutes = activityReference.getHours() * 60 + activityReference.getMinutes();
  const minute = daysAgo === 0 ? Math.floor((minuteOfDay * elapsedMinutes) / 1440) : minuteOfDay;
  const date = new Date(activityReference.getFullYear(), month, day - daysAgo, 0, minute);
  return Math.floor(date.getTime() / 1000);
}

export async function getProjectActivity(domains: string[]): Promise<ProjectActivity[]> {
  const projects = await getDemoProjects();
  return domains.map((domain) => {
    const index = projects.findIndex((project) => project.domain === domain);
    const file = PROJECT_TEMPLATES[index]?.files.find(({ source }) => source.startsWith('files/'))?.path;
    return {
      domain,
      modifiedAt: file ? sampleModifiedAt(index) : null,
      lastFile: file ?? null,
      status: index < 0 ? 'unavailable' : file ? 'ready' : 'empty',
    };
  });
}

export function getDemoProjects(): Promise<OsPanelProject[]> {
  examples ??= createExamples();
  return examples;
}

async function createExamples(): Promise<OsPanelProject[]> {
  const options = await getProjectModuleOptions();
  const nodeEngines = Object.values(getDemoNodeVersions().installed).map((version) => `Node-${version}`);
  return Promise.all(
    PROJECT_TEMPLATES.map(async (template, index) => {
      const domain = `${template.id}.test`;
      const engine = template.starter?.manifest.database.defaultEngine;
      const created = await createProject({
        domain,
        language: initialDemoLanguage,
        template: template.id,
        httpEngine:
          template.id === 'wordpress' || template.settings.backend_enabled === 'on'
            ? 'Nginx'
            : preferredTemplateHttpEngine(template, options.httpEngines, 'Apache'),
        phpEngine: template.php
          ? preferredTemplateEngine(compatibleStarterPhpEngines(template, options.phpEngines), 'PHP-8.3')
          : '',
        nodeEngine: template.node
          ? preferredTemplateEngine(compatibleStarterNodeEngines(template, nodeEngines))
          : '',
        backendPort: 3000 + index,
        database:
          engine && engine !== 'none'
            ? { engine, name: `${template.id}_demo`, username: 'demo', password: '' }
            : undefined,
      });
      const project = { ...created, php: created.php || '-', type: created.http };
      for (const [file, content] of Object.entries(exampleFiles(template, domain))) {
        if ((await readProjectFile(project, file)) === null) {
          await saveProjectFile(project, file, null, content);
        }
      }
      return project;
    }),
  );
}
