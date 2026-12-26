import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_STARTERS,
  compatibleStarterNodeEngines,
  compatibleStarterPhpEngines,
  DEFAULT_STARTERS,
  PROJECT_TEMPLATES,
  preferredTemplateEngine,
  projectTemplate,
  STARTER_LANGUAGES,
  starterFilePaths,
  starterText,
} from '../src/projectTemplates';

describe('project template catalog', () => {
  it('prefers an installed global runtime, otherwise the latest numeric version', () => {
    const versions = ['PHP-8.9', 'PHP-8.10', 'PHP-8.3'];
    expect(preferredTemplateEngine(versions, 'PHP-8.3')).toBe('PHP-8.3');
    expect(preferredTemplateEngine(versions, 'PHP-9.0')).toBe('PHP-8.10');
    expect(preferredTemplateEngine([], 'Node-24')).toBe('');
    expect(versions).toEqual(['PHP-8.9', 'PHP-8.10', 'PHP-8.3']);
  });

  it('offers only the PHP modules with a matching Flarum archive', () => {
    const installed = ['PHP-8.2', 'PHP-8.3', 'PHP-8.5', 'PHP-8.6'];
    expect(compatibleStarterPhpEngines(projectTemplate('flarum'), installed)).toEqual(['PHP-8.3', 'PHP-8.5']);
    expect(compatibleStarterPhpEngines(projectTemplate('smf'), installed)).toEqual(installed);
  });

  it('offers supported Node.js releases for Astro and keeps the existing Vite minimum', () => {
    const installed = ['Node-22.12.0', 'Node-22.23.3', 'Node-22.23.4', 'Node-23.1.0', 'Node-24.0.0'];
    expect(compatibleStarterNodeEngines(projectTemplate('astro'), installed)).toEqual([
      'Node-22.23.4',
      'Node-24.0.0',
    ]);
    expect(compatibleStarterNodeEngines(projectTemplate('vite'), installed)).toEqual(installed);
  });

  it('offers PHP modules at or above the Joomla minimum', () => {
    const installed = ['PHP-8.2', 'PHP-8.3', 'PHP-8.10', 'PHP-9.0', 'auto'];
    expect(compatibleStarterPhpEngines(projectTemplate('joomla'), installed)).toEqual([
      'PHP-8.3',
      'PHP-8.10',
      'PHP-9.0',
    ]);
    expect(compatibleStarterPhpEngines(projectTemplate('cakephp'), installed)).toEqual([
      'PHP-8.2',
      'PHP-8.3',
      'PHP-8.10',
      'PHP-9.0',
    ]);
  });

  it('groups the starter packages and keeps scaffold paths safe and unique', () => {
    expect(BUILTIN_STARTERS.map(({ manifest }) => manifest.id)).toEqual([
      'empty',
      'static',
      'php',
      'node',
      'rust',
      'go',
      'python',
    ]);
    expect(DEFAULT_STARTERS.map(({ manifest }) => manifest.id)).toEqual([
      'laravel',
      'wordpress',
      'joomla',
      'smf',
      'symfony',
      'cakephp',
      'yii3',
      'codeigniter',
      'hyde',
      'flarum',
      'bitrix',
      'vitepress',
      'vite',
      'astro',
    ]);
    for (const template of PROJECT_TEMPLATES) {
      const paths = [...template.directories, ...template.files.map((file) => file.path)];
      for (const path of paths) {
        expect(path).not.toMatch(/^(?:\/|[a-z]:)|\\|(?:^|\/)\.\.(?:\/|$)/i);
      }
      expect(new Set(template.files.map((file) => file.path)).size).toBe(template.files.length);
    }
  });

  it('lists the VitePress config and Markdown pages for the selected locale', () => {
    const template = projectTemplate('vitepress');
    expect(starterFilePaths(template, 'en')).toEqual(
      expect.arrayContaining(['.vitepress/config.ts', 'docs/index.md', '.gitignore']),
    );
    expect(starterFilePaths(template, 'en')).not.toContain('docs/en/index.md');
    expect(starterFilePaths(template, 'ru-RU')).toContain('docs/ru/index.md');
    expect(starterFilePaths(template, 'es')).not.toContain('docs/ru/index.md');
    expect(starterFilePaths(template, 'ar-SA')).toContain('docs/ar/index.md');
  });

  it.each([
    ...[
      'static',
      'php',
      'node',
      'rust',
      'go',
      'laravel',
      'wordpress',
      'joomla',
      'flarum',
      'yii3',
      'codeigniter',
      'cakephp',
      'hyde',
      'vitepress',
    ].map((kind) => [kind, 'docs'] as const),
  ])('keeps commands and substitutions consistent in every %s translation under %s', (kind, docs) => {
    const assets = projectTemplate(kind).starter?.assets ?? {};
    const source = assets[`${docs}/en.md`];
    expect(source).toBeTruthy();
    const tokens = (text: string, pattern: RegExp) =>
      [...text.matchAll(pattern)].map((match) => match[0]).sort();
    for (const language of STARTER_LANGUAGES.filter((code) => code !== 'en')) {
      const translated = assets[`${docs}/${language}.md`];
      expect(translated).toBeTruthy();
      expect(tokens(translated, /__[A-Z_]+__/g)).toEqual(tokens(source, /__[A-Z_]+__/g));
      const code = /```[^\r\n]*\r?\n[\s\S]*?^```[ \t]*\r?$|`[^`\r\n]+`/gm;
      expect(tokens(translated.replace(/\r\n/g, '\n'), code)).toEqual(
        tokens(source.replace(/\r\n/g, '\n'), code),
      );
      expect(translated).not.toBe(source);
    }
  });

  it.each(STARTER_LANGUAGES)(
    'generates syntactically valid Node.js in %s without installing dependencies',
    (language) => {
      const starter = projectTemplate('node').starter;
      if (!starter) throw new Error('Missing Node.js starter');
      const ready = starterText(starter.manifest.messages.NODE_READY_JSON, language);
      const listening = starterText(starter.manifest.messages.NODE_LISTENING_JSON, language);
      expect(ready).toBeTruthy();
      expect(listening).toContain('{url}');
      const localized = starter.assets['files/server.mjs']
        .replace(/__PORT__/g, '4321')
        .replace('__NODE_READY_JSON__', JSON.stringify(ready))
        .replace('__NODE_LISTENING_JSON__', JSON.stringify(listening));
      expect(localized).not.toMatch(/__[A-Z_]+__/);
      expect(localized).toContain("process.env.HOST || '127.0.0.1'");
      expect(localized).toContain("Number(process.env.PORT || '4321')");
      expect(() =>
        execFileSync(process.execPath, ['--check', '--input-type=module'], { input: localized }),
      ).not.toThrow();
    },
  );

  it('translates every localized field in the bundled starter manifests into Arabic', () => {
    const inspect = (value: unknown, path: string) => {
      if (!value || typeof value !== 'object') return;
      const fields = Object.entries(value);
      if (fields.some(([key, text]) => key === 'en' && typeof text === 'string')) {
        expect(fields.find(([key]) => key === 'ar')?.[1], path).toMatch(/\S/);
        return;
      }
      for (const [key, child] of fields) inspect(child, `${path}.${key}`);
    };
    for (const { manifest } of [...BUILTIN_STARTERS, ...DEFAULT_STARTERS]) {
      inspect(manifest, manifest.id);
    }
  });

  it('ships Symfony, CakePHP 5, Yii 3, CodeIgniter 4, HydePHP and Bitrix starters with all three web server configurations', () => {
    for (const id of ['symfony', 'cakephp', 'yii3', 'codeigniter', 'hyde', 'bitrix']) {
      const files = readFileSync(`src-tauri/resources/starters/${id}/starter.json`, 'utf8');
      const manifest = JSON.parse(files) as { php: boolean; httpPreference: string };
      expect(manifest.php).toBe(true);
      for (const engine of ['nginx', 'apache', 'caddy']) {
        expect(readFileSync(`src-tauri/resources/starters/${id}/${engine}.conf`, 'utf8')).toBeTruthy();
      }
    }
  });

  it('installs HydePHP into application/ and builds its site into the nested public web root', () => {
    const template = projectTemplate('hyde');
    const install = template.starter?.manifest.install;
    expect(template.projectRoot).toBe('{base_dir}\\application');
    expect(template.webRoot).toBe('{base_dir}\\application\\public');
    expect(template.directories).toContain('application');
    expect(install?.createProject).toBe('hyde/hyde');
    expect(install?.phpMinVersion).toBe('8.2');
    expect(install?.console).toContainEqual(['hyde', 'build', '--no-api', '--no-interaction']);
    const files = starterFilePaths(template, 'en');
    expect(files).toEqual(expect.arrayContaining(['application/public/index.php', '.osp/hyde.json']));
    expect(files).not.toContain('public/index.php');
    expect(template.starter?.manifest.applicationFiles).toEqual([
      'application/.env',
      'application/config/hyde.php',
    ]);
    expect(template.starter?.assets['files/.osp/hyde-readme.md']).toContain('application/');
  });

  it('installs CakePHP 5 into webroot/ with its version constraint and setup scripts', () => {
    const template = projectTemplate('cakephp');
    const install = template.starter?.manifest.install;
    expect(template.projectRoot).toBe('{base_dir}');
    expect(template.webRoot).toBe('{base_dir}\\webroot');
    expect(template.directories).toContain('webroot');
    expect(template.database).toEqual(
      expect.objectContaining({
        enabled: true,
        engines: ['sqlite', 'mysql', 'mariadb', 'postgresql'],
        defaultEngine: 'sqlite',
      }),
    );
    expect(install?.createProject).toBe('cakephp/app:~5.4');
    expect(install?.phpMinVersion).toBe('8.2');
    expect(install?.scripts).toBe(true);
    expect(install?.sqliteDir).toBe('tmp');
    expect(install?.configPatches).toEqual([
      { template: 'app-local.patch.json', to: 'config/app_local.php' },
    ]);
    expect(template.starter?.assets['app-local.patch.json']).toContain('{dbDriver}');
    expect(install?.payload.files).toEqual(
      expect.arrayContaining([
        'webroot/index.php',
        'webroot/.htaccess',
        'config/app_local.php',
        'vendor/autoload.php',
      ]),
    );
    expect(install?.payload.files).not.toContain('public/index.php');
    const files = starterFilePaths(template, 'en');
    expect(files).toEqual(
      expect.arrayContaining(['webroot/index.php', '.osp/cakephp.json', '.osp/cakephp-readme.md']),
    );
    expect(files).not.toContain('public/index.php');
    expect(template.starter?.manifest.applicationFiles).toEqual(['config/app_local.php']);
    expect(template.starter?.assets['files/.osp/cakephp-readme.md']).toContain('webroot/');
  });
});
