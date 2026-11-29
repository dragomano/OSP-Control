import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compatibleStarterPhpEngines,
  PROJECT_TEMPLATES,
  preferredTemplateEngine,
  projectTemplate,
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

  it('keeps built-in templates minimal and external starters complete', () => {
    expect(PROJECT_TEMPLATES.map((template) => template.id)).toEqual([
      'empty',
      'static',
      'php',
      'laravel',
      'wordpress',
      'smf',
      'symfony',
      'flarum',
      'bitrix',
      'node',
      'vitepress',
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
  });

  it.each(['php', 'node', 'laravel', 'wordpress', 'flarum', 'vitepress'])(
    'keeps commands and substitutions consistent in every %s document translation',
    (kind) => {
      const source = readFileSync(`src-tauri/resources/starters/${kind}/docs/en.md`, 'utf8');
      const tokens = (text: string, pattern: RegExp) =>
        [...text.matchAll(pattern)].map((match) => match[0]).sort();
      for (const language of ['ru', 'uk', 'be', 'es']) {
        const translated = readFileSync(`src-tauri/resources/starters/${kind}/docs/${language}.md`, 'utf8');
        expect(tokens(translated, /__[A-Z_]+__/g)).toEqual(tokens(source, /__[A-Z_]+__/g));
        expect(tokens(translated, /`[^`]+`/g)).toEqual(tokens(source, /`[^`]+`/g));
        expect(translated).not.toBe(source);
      }
    },
  );

  it('keeps commands and substitutions consistent in the static document translations', () => {
    const source = readFileSync('src-tauri/resources/builtin-starters/static/docs/en.md', 'utf8');
    const tokens = (text: string, pattern: RegExp) =>
      [...text.matchAll(pattern)].map((match) => match[0]).sort();
    for (const language of ['ru', 'uk', 'be', 'es']) {
      const translated = readFileSync(
        `src-tauri/resources/builtin-starters/static/docs/${language}.md`,
        'utf8',
      );
      expect(tokens(translated, /__[A-Z_]+__/g)).toEqual(tokens(source, /__[A-Z_]+__/g));
      expect(tokens(translated, /`[^`]+`/g)).toEqual(tokens(source, /`[^`]+`/g));
      expect(translated).not.toBe(source);
    }
  });

  it.each(['en', 'ru', 'uk', 'be', 'es'])(
    'generates syntactically valid Node.js in %s without installing dependencies',
    (language) => {
      const messages = projectTemplate('node').starter?.manifest.messages;
      const ready = starterText(messages?.NODE_READY_JSON, language);
      const listening = starterText(messages?.NODE_LISTENING_JSON, language);
      expect(ready).toBeTruthy();
      expect(listening).toContain('{url}');
      const source = readFileSync('src-tauri/resources/starters/node/files/server.mjs', 'utf8').replace(
        /__PORT__/g,
        '4321',
      );
      const localized = source
        .replace('__NODE_READY_JSON__', JSON.stringify(ready))
        .replace('__NODE_LISTENING_JSON__', JSON.stringify(listening));
      expect(localized).not.toMatch(/__[A-Z_]+__/);
      expect(localized).toContain("Number('4321')");
      expect(() =>
        execFileSync(process.execPath, ['--check', '--input-type=module'], { input: localized }),
      ).not.toThrow();
    },
  );

  it('ships symfony and bitrix starters with all three web server configurations', () => {
    for (const id of ['symfony', 'bitrix']) {
      const files = readFileSync(`src-tauri/resources/starters/${id}/starter.json`, 'utf8');
      const manifest = JSON.parse(files) as { php: boolean; httpPreference: string };
      expect(manifest.php).toBe(true);
      for (const engine of ['nginx', 'apache', 'caddy']) {
        expect(readFileSync(`src-tauri/resources/starters/${id}/${engine}.conf`, 'utf8')).toBeTruthy();
      }
    }
  });
});
