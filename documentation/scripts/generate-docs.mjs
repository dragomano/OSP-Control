#!/usr/bin/env node
/**
 * generate-docs.mjs
 *
 * Splits the single-page OSPanel GitHub wiki (EN: Home*.md, RU: Документация*.md)
 * into a structured Rspress docs tree:
 *
 *   docs/<version>/<lang>/...          content pages
 *   docs/<version>/<lang>/_meta.json   sidebar definitions
 *   docs/<version>/<lang>/_nav.json    navbar definitions
 *   docs/<version>/<lang>/index.md     landing page (pageType: home)
 *
 * The official OSPanel wiki is cached locally by revision.
 *
 * The wiki has no cross-page links — only same-page anchors (#...). When a
 * heading moves to a different page, those anchors are rewritten to the new
 * relative path, and the target heading gets an explicit {#id} so the anchor
 * survives heading level normalization.
 */
import fs from 'node:fs';
import path from 'node:path';
import { versions } from './versions.mjs';
import { wikiSource } from './wiki-source.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const WIKI = 'https://github.com/OSPanel/OpenServerPanel.wiki.git';

const LANGS = ['en', 'ru'];

// ---------------------------------------------------------------------------
// Routing tables
// ---------------------------------------------------------------------------

/**
 * Sidebar groups. Groups with `overview` get a generated index page;
 * `console` and `faq` index pages are handled specially.
 */
const GROUPS = {
  start: {
    label: { en: 'Getting Started', ru: 'Начало работы' },
    overview: {
      en: 'Install, launch and configure Open Server Panel on your machine.',
      ru: 'Установка, запуск и первоначальная настройка Open Server Panel.',
    },
  },
  console: {
    label: { en: 'Console & CLI', ru: 'Консоль и командная строка' },
  },
  modules: {
    label: { en: 'Modules', ru: 'Модули' },
    overview: {
      en: 'How modules work, how to connect to them, and which extensions are available for PHP, Apache and Nginx.',
      ru: 'Как работают модули, как подключаться к ним и какие расширения доступны для PHP, Apache и Nginx.',
    },
  },
  configuration: {
    label: { en: 'Configuration', ru: 'Настройка' },
    overview: {
      en: 'Reference for project and module configuration files, template variables and profiles.',
      ru: 'Справочник по файлам конфигурации проектов и модулей, переменным шаблонов и профилям.',
    },
  },
  extend: {
    label: { en: 'Extending OSPanel', ru: 'Расширение OSPanel' },
    overview: {
      en: 'Create your own add-ons and custom modules for Open Server Panel.',
      ru: 'Создание собственных дополнений и пользовательских модулей для Open Server Panel.',
    },
  },
  faq: {
    label: { en: 'FAQ', ru: 'Часто задаваемые вопросы' },
    overview: {
      en: 'Answers to frequently asked questions about Open Server Panel.',
      ru: 'Ответы на часто задаваемые вопросы о Open Server Panel.',
    },
  },
};

/** Sidebar order at the root of every language directory. */
const ROOT_META = [
  { type: 'dir', name: 'start' },
  { type: 'file', name: 'creating-projects' },
  { type: 'dir', name: 'console' },
  { type: 'file', name: 'task-scheduler' },
  { type: 'dir', name: 'modules' },
  { type: 'dir', name: 'configuration' },
  { type: 'dir', name: 'extend' },
  { type: 'dir', name: 'faq' },
];

/** Page labels (sidebar + frontmatter title) for curated files. */
const LABELS = {
  'start/introduction': { en: 'Introduction', ru: 'Введение' },
  'start/installation': { en: 'Installation', ru: 'Установка' },
  'start/directory-structure': { en: 'Directory Structure', ru: 'Структура каталогов' },
  'start/first-launch': { en: 'First Launch', ru: 'Первый запуск' },
  'start/portable': { en: 'Portable Version', ru: 'Портативный режим' },
  'creating-projects': { en: 'Creating Projects', ru: 'Создание проектов' },
  'console/index': { en: 'Console', ru: 'Консоль' },
  'console/cli': { en: 'Management (CLI)', ru: 'Управление (CLI)' },
  'console/environment': { en: 'Environment', ru: 'Среда окружения' },
  'console/dev-tools': { en: 'Development Tools', ru: 'Инструменты разработки' },
  'task-scheduler': { en: 'Task Scheduler', ru: 'Планировщик заданий' },
  'modules/basics': { en: 'Working with Modules', ru: 'Работа с модулями' },
  'modules/connecting': { en: 'Connecting to Modules', ru: 'Подключение к модулям' },
  'modules/php-extensions': { en: 'PHP Extensions', ru: 'Расширения PHP' },
  'modules/apache-modules': { en: 'Apache Modules', ru: 'Модули Apache' },
  'modules/nginx-modules': { en: 'Nginx Modules', ru: 'Модули Nginx' },
  'configuration/project-configuration': { en: 'Project Configuration', ru: 'Настройка проектов' },
  'configuration/module-configuration': { en: 'Module Configuration', ru: 'Настройка модулей' },
  'configuration/program-configuration': { en: 'Program Configuration', ru: 'Настройка программы' },
  'configuration/menu-configuration': { en: 'Menu Configuration', ru: 'Настройка меню' },
  'extend/add-ons': { en: 'Creating Add-ons', ru: 'Создание дополнений' },
  'extend/creating-modules': { en: 'Creating Modules', ru: 'Создание модулей' },
  'faq/index': { en: 'FAQ', ru: 'Часто задаваемые вопросы' },
};

/**
 * Routes top-level (##) wiki sections to output files.
 *  - { file }               → the whole ## section (incl. ### children) goes to `file`
 *  - { file, h3: {...} }    → each ### routed individually; unmatched ### → `file`
 *  - { file, splitH3: dir } → each ### becomes its own page under `dir`
 */
const H2_ROUTES = {
  Introduction: { file: 'start/introduction' },
  'System Requirements': { file: 'start/introduction' },
  'Key Features': { file: 'start/introduction' },
  'Getting Started': {
    file: 'start/installation',
    h3: {
      'Installation Recommendations': 'start/installation',
      Installation: 'start/installation',
      'Impact of antivirus on program performance': 'start/installation',
      'Directory Structure': 'start/directory-structure',
      'First Launch': 'start/first-launch',
      'Installing Additional Modules': 'start/first-launch',
      'Using the Portable Version on Another Computer': 'start/portable',
    },
  },
  'Creating Projects': { file: 'creating-projects' },
  'Working in the Console': {
    file: 'console/cli',
    h3: {
      'Choosing the Console': 'console/index',
      'Management (CLI)': 'console/cli',
      'Process Environment': 'console/environment',
      'Environment Inheritance': 'console/environment',
      'Isolated Module Environment': 'console/environment',
      'Module Environment Management': 'console/environment',
      'Changing the Environment': 'console/environment',
      'Enabling Multiple Modules': 'console/environment',
      'Combining Environments': 'console/environment',
      'Working with Development Tools': 'console/dev-tools',
    },
  },
  'Task Scheduler': { file: 'task-scheduler' },
  'Working with Modules': { file: 'modules/basics' },
  'Connecting to Modules': { file: 'modules/connecting' },
  'PHP Extensions': { file: 'modules/php-extensions' },
  'Apache Modules': { file: 'modules/apache-modules' },
  'Nginx Modules': { file: 'modules/nginx-modules' },
  'Project configuration': { file: 'configuration/project-configuration' },
  'Module configuration': { file: 'configuration/module-configuration' },
  'Program configuration': { file: 'configuration/program-configuration' },
  'Menu configuration': { file: 'configuration/menu-configuration' },
  'Creating Add-ons': { file: 'extend/add-ons' },
  'Creating modules': { file: 'extend/creating-modules' },
  FAQ: { file: 'faq/index', splitH3: 'faq' },
};

const NAV = {
  en: [
    { text: 'Guide', link: '/start/introduction' },
    { text: 'FAQ', link: '/faq/' },
    { text: 'Download', link: 'https://ospanel.io/download/' },
  ],
  ru: [
    { text: 'Руководство', link: '/start/introduction' },
    { text: 'FAQ', link: '/faq/' },
    { text: 'Скачать OSPanel', link: 'https://ospanel.io/download/' },
  ],
};

const LANDING = {
  en: {
    hero: {
      name: 'Open Server Panel',
      text: 'Portable WAMP stack for web development on Windows',
      tagline:
        'Apache & Nginx, any combination of PHP, MySQL, MariaDB, PostgreSQL and MongoDB versions — all managed from a lightweight tray application.',
      actions: [
        { text: 'Get Started', link: '/start/introduction', theme: 'brand' },
        { text: 'Download', link: 'https://ospanel.io/download/' },
      ],
    },
    features: [
      {
        title: 'Web servers',
        icon: '🌐',
        details:
          'Apache 2.4 and Nginx with an extensive set of modules. Pick the server, its version and its modules per project.',
      },
      {
        title: 'Any PHP version',
        icon: '🐘',
        details:
          'Run multiple PHP versions simultaneously and switch them per project — extensions included.',
      },
      {
        title: 'Databases & tools',
        icon: '🗄️',
        details:
          'MySQL, MariaDB, PostgreSQL, MongoDB, Redis and a fleet of GUI and CLI tools out of the box.',
      },
      {
        title: 'Portable & open source',
        icon: '🎒',
        details:
          'No installation, no registry entries: copy the folder and run it anywhere. Fully open source.',
      },
    ],
  },
  ru: {
    hero: {
      name: 'Open Server Panel',
      text: 'Портативный WAMP-стек для веб-разработки под Windows',
      tagline:
        'Apache и Nginx, любые комбинации версий PHP, MySQL, MariaDB, PostgreSQL и MongoDB — всё управляется из лёгкого приложения в трее.',
      actions: [
        { text: 'Начать работу', link: '/start/introduction', theme: 'brand' },
        { text: 'Скачать OSPanel', link: 'https://ospanel.io/download/' },
      ],
    },
    features: [
      {
        title: 'Веб-серверы',
        icon: '🌐',
        details:
          'Apache 2.4 и Nginx с широким набором модулей. Выбор сервера, его версии и модулей — для каждого проекта отдельно.',
      },
      {
        title: 'Любые версии PHP',
        icon: '🐘',
        details:
          'Одновременная работа нескольких версий PHP с переключением на уровне проекта — вместе с расширениями.',
      },
      {
        title: 'Базы данных и инструменты',
        icon: '🗄️',
        details: 'MySQL, MariaDB, PostgreSQL, MongoDB, Redis и множество GUI- и CLI-инструментов из коробки.',
      },
      {
        title: 'Портативность и открытый код',
        icon: '🎒',
        details:
          'Без установки и записей в реестре: скопируйте папку и запускайте где угодно. Полностью открытый исходный код.',
      },
    ],
  },
};

const DIR_OVERVIEW_LABEL = { en: 'Overview', ru: 'Обзор' };

// ---------------------------------------------------------------------------
// Wiki markdown parsing
// ---------------------------------------------------------------------------

function parsePage(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const root = { level: 1, title: null, lines: [], children: [] };
  const stack = [root];
  let fence = null;

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');

    if (!fence && /^\s*(```|~~~)/.test(line)) {
      fence = line.trim().startsWith('```') ? '```' : '~~~';
      stack[stack.length - 1].lines.push(line);
      continue;
    }
    if (fence) {
      if (line.trim().startsWith(fence)) fence = null;
      stack[stack.length - 1].lines.push(line);
      continue;
    }

    const m = line.match(/^(#{2,6})\s+(.+?)\s*#*\s*$/);
    if (m) {
      const node = { level: m[1].length, title: m[2].trim(), lines: [], children: [] };
      while (stack.length > 1 && stack[stack.length - 1].level >= node.level) stack.pop();
      stack[stack.length - 1].children.push(node);
      stack.push(node);
      continue;
    }
    stack[stack.length - 1].lines.push(line);
  }
  return root;
}

/** Pre-order flat list of heading nodes (h2 … h6). */
function flatten(root) {
  const out = [];
  const walk = (node) => {
    for (const child of node.children) {
      out.push(child);
      walk(child);
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// Slug + link helpers
// ---------------------------------------------------------------------------

function slugifyAscii(text) {
  return text
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Unicode-aware slug (keeps Cyrillic) — used for RU-only pages. */
function slugifyAny(text) {
  return text
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The EN and RU wiki pages are near-identical in structure but not perfectly:
 * RU sometimes has extra subsections (e.g. "Настройка при использовании
 * роутера", extra FAQ answers in v6.4.6). Align the two heading sequences
 * positionally, tolerating level-mismatch insertions. EN drives the routing;
 * RU-only headings are attached right after their preceding pair (or, for ###
 * inside the FAQ, get their own page).
 */
function align(en, ru) {
  const pairs = []; // [enNode, ruNode]
  const extrasAfter = new Map(); // enNode -> [ruNode...] (RU order preserved)
  let i = 0;
  let j = 0;
  const addExtra = (ruNode) => {
    const idx = Math.max(0, pairs.length - 1);
    const key = pairs.length ? pairs[idx][0] : null;
    if (key === null) return;
    if (!extrasAfter.has(key)) extrasAfter.set(key, []);
    extrasAfter.get(key).push(ruNode);
  };
  while (i < en.length && j < ru.length) {
    if (en[i].level === ru[j].level) {
      pairs.push([en[i], ru[j]]);
      i++;
      j++;
    } else if (ru[j].level > en[i].level) {
      addExtra(ru[j]); // RU-only (deeper) heading
      j++;
    } else {
      i++; // EN-only heading — no RU counterpart
    }
  }
  while (j < ru.length) {
    addExtra(ru[j]); // tail extras
    j++;
  }
  return { pairs, extrasAfter, enConsumed: i };
}

/** Approximation of github-slugger (used only to resolve wiki anchor links). */
function githubSlug(text, seen) {
  let slug = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\- ]/gu, '')
    .replace(/ /g, '-');
  if (slug === '') slug = 'section';
  if (seen.has(slug)) {
    const n = seen.get(slug);
    seen.set(slug, n + 1);
    slug = `${slug}-${n}`;
  } else {
    seen.set(slug, 1);
  }
  return slug;
}

function relLink(fromKey, toKey) {
  const rel = path.posix.relative(path.posix.dirname(fromKey), toKey);
  return rel === '' ? '.' : rel;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function assignTargets(flat, warn) {
  const targets = new Map(); // node -> fileKey ('' = routed-children h2, null = unrouted)
  let spec = null;

  for (const node of flat) {
    if (node.level === 2) {
      const h2 = H2_ROUTES[node.title];
      if (!h2) {
        // Not in the routing table yet — auto-route to its own root-level page
        // (content is never lost; extend H2_ROUTES to place it properly).
        warn(`unrouted ## section: "${node.title}" → auto page ${slugifyAscii(node.title) || 'section'}`);
        spec = null;
        targets.set(node, slugifyAscii(node.title) || 'section');
        continue;
      }
      spec = h2;
      if (!h2.h3 && !h2.splitH3) targets.set(node, h2.file);
      else targets.set(node, '');
      continue;
    }

    if (!spec) {
      warn(
        `heading outside of a known ## section: L${node.level} "${node.title}" (attached to the preceding auto page)`,
      );
      targets.set(node, '');
      continue;
    }
    if (node.level === 3 && spec.splitH3) {
      targets.set(node, `${spec.splitH3}/${slugifyAscii(node.title)}`);
    } else if (node.level === 3 && spec.h3) {
      if (!spec.h3[node.title]) warn(`unrouted ### section: "${node.title}" → fallback ${spec.file}`);
      targets.set(node, spec.h3[node.title] ?? spec.file);
    } else if (node.level === 3) {
      targets.set(node, spec.file);
    } else {
      targets.set(node, ''); // h4+ resolves to nearest ancestor's file during assembly
    }
  }
  return targets;
}

// ---------------------------------------------------------------------------
// Content assembly
// ---------------------------------------------------------------------------

/** Render a list of { asIntro?, node } entries into page body markdown. */
function renderBody(entries, dropFirstHeading) {
  const raw = [];
  let firstHeadingDropped = false;

  for (const entry of entries) {
    if (entry.asIntro) {
      // strip any stray h1 lines from intro material
      raw.push(...entry.node.lines.filter((l) => !/^#\s/.test(l)));
      continue;
    }
    const drop = dropFirstHeading && !firstHeadingDropped && !entry.node.keepHeading;
    if (drop) {
      firstHeadingDropped = true;
      raw.push(...entry.node.lines);
      continue;
    }
    firstHeadingDropped = true;
    const headingLine = `${'#'.repeat(entry.node.level)} ${entry.node.title}${
      entry.node.anchorId ? ` {#${entry.node.anchorId}}` : ''
    }`;
    raw.push('', headingLine, '', ...entry.node.lines);
  }

  // lift heading levels so the shallowest remaining is ##
  const levels = [];
  let fence = null;
  for (const line of raw) {
    if (!fence && /^\s*(```|~~~)/.test(line)) fence = line.trim().startsWith('```') ? '```' : '~~~';
    else if (fence && line.trim().startsWith(fence)) fence = null;
    else {
      const m = line.match(/^(#{2,6})\s+/);
      if (m) levels.push(m[1].length);
    }
  }
  const min = levels.length ? Math.min(...levels) : 2;
  const shift = Math.max(0, min - 2);
  if (shift === 0) return raw;

  const body = [];
  fence = null;
  for (const line of raw) {
    if (!fence && /^\s*(```|~~~)/.test(line)) {
      fence = line.trim().startsWith('```') ? '```' : '~~~';
      body.push(line);
      continue;
    }
    if (fence) {
      if (line.trim().startsWith(fence)) fence = null;
      body.push(line);
      continue;
    }
    const m = line.match(/^(#{2,6})(\s+.+)$/);
    body.push(m ? `${'#'.repeat(Math.max(2, m[1].length - shift))}${m[2]}` : line);
  }
  return body;
}

/**
 * The wiki writes some step sequences as bold paragraphs with manual numbers
 * (**1. Create the folder structure**) followed by 2-space-indented sub-bullets,
 * NOT as markdown lists (the RU wiki especially). Normalize them into real
 * ordered lists: the numbers become list markers, sub-content is re-indented
 * into the item — then they render properly and qualify for the Steps heuristic.
 */
function normalizeBoldNumberSteps(lines) {
  const out = [...lines];
  let count = 0;
  let i = 0;
  let fence = null;
  const startRe = /^\*\*(\d+)\.\s*(.+?)\*\*\s*$/;
  while (i < out.length) {
    const line = out[i];
    if (!fence && /^\s*(```|~~~)/.test(line)) {
      fence = line.trim().startsWith('```') ? '```' : '~~~';
      i++;
      continue;
    }
    if (fence) {
      if (line.trim().startsWith(fence)) fence = null;
      i++;
      continue;
    }
    const m = line.match(startRe);
    if (!m) {
      i++;
      continue;
    }
    // run: this line + following indented sub-lines/blanks + further numbered items
    let end = i;
    let j = i + 1;
    while (j < out.length) {
      const l = out[j];
      if (l.trim() === '') {
        j++;
        continue;
      }
      if (startRe.test(l)) {
        end = j;
        j++;
        continue;
      }
      if (/^[ \t]/.test(l)) {
        end = j;
        j++;
        continue;
      }
      break;
    }
    for (let k = i; k <= end; k++) {
      const l = out[k];
      const mm = l.match(startRe);
      if (mm) out[k] = `${mm[1]}. **${mm[2]}**`;
      else if (l.trim() !== '') out[k] = `  ${l}`;
    }
    count++;
    i = end + 1;
  }
  return { lines: out, count };
}

/**
 * Directory trees become ```tree blocks, rendered interactively by
 * rspress-plugin-file-tree. The wiki writes them in two shapes, both converted:
 *  - plain (language-less) fenced blocks containing tree connectors;
 *  - 4-space indented code blocks (the Directory Structure tree).
 */
function convertTreeBlocks(lines) {
  const out = [...lines];
  let count = 0;
  let i = 0;

  const hasTreeChars = (l) => /[├└]──/.test(l);

  // 1) plain fenced blocks
  while (i < out.length) {
    if (/^\s*```\s*$/.test(out[i])) {
      let j = i + 1;
      while (j < out.length && !/^\s*```/.test(out[j])) j++;
      if (j < out.length && out.slice(i + 1, j).some(hasTreeChars)) {
        out[i] = '```tree';
        count++;
      }
      i = j + 1;
    } else {
      i++;
    }
  }

  // 2) indented code blocks: a run of indented (or blank) lines containing tree
  //    connectors, not preceded by a list item (that would be list content).
  //    Fence-aware: never touches content inside existing fences (a fenced
  //    ```tree block converted by pass 1 keeps its nested indented subtree
  //    lines untouched).
  i = 0;
  let fence = null;
  while (i < out.length) {
    const line = out[i];
    if (!fence && /^\s*```/.test(line)) {
      fence = true;
      i++;
      continue;
    }
    if (fence) {
      if (/^\s*```/.test(line)) fence = null;
      i++;
      continue;
    }
    if (/^ {4}\S/.test(line) && hasTreeChars(line)) {
      let j = i;
      let lastNonBlank = i;
      while (j < out.length && (out[j].trim() === '' || /^[ \t]/.test(out[j]))) {
        if (out[j].trim() !== '') lastNonBlank = j;
        j++;
      }
      const prev = i > 0 ? out[i - 1] : '';
      const prevIsListItem = /^\s*([-*+]|\d+\.)\s/.test(prev);
      if (!prevIsListItem) {
        // expand upwards: include immediately preceding indented lines (tree root ".")
        let start = i;
        while (
          start > 0 &&
          /^ {4}\S/.test(out[start - 1]) &&
          !/^\s*([-*+]|\d+\.)\s/.test(out[start - 2] ?? '')
        ) {
          start--;
        }
        const full = out.slice(start, lastNonBlank + 1);
        const indents = full.filter((l) => l.trim() !== '').map((l) => l.match(/^ */)[0].length);
        const minIndent = Math.min(...indents);
        const dedented = full.map((l) => (l.trim() === '' ? '' : l.slice(minIndent)));
        out.splice(start, lastNonBlank - start + 1, '```tree', ...dedented, '```');
        count++;
        i = start + dedented.length + 2;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }

  return { lines: out, count };
}

function cleanLines(lines) {
  const fixed = [];
  let fence = null;
  for (const line of lines) {
    if (!fence && /^\s*(```|~~~)/.test(line)) {
      fence = line.trim().startsWith('```') ? '```' : '~~~';
    } else if (fence && line.trim().startsWith(fence)) {
      fence = null;
    }
    // Rspress has no native [!CAUTION] alert type — normalize to WARNING.
    // Callout titles are localized by the custom theme (theme/index.tsx).
    if (!fence && /^>\s*\[!CAUTION\]\s*$/i.test(line)) {
      fixed.push('> [!WARNING]');
      continue;
    }
    fixed.push(line);
  }
  let start = 0;
  let end = fixed.length;
  while (start < end && fixed[start].trim() === '') start++;
  while (end > start && fixed[end - 1].trim() === '') end--;
  return fixed.slice(start, end);
}

// ---------------------------------------------------------------------------
// Anchor rewriting (wiki pages reference same-page anchors)
// ---------------------------------------------------------------------------

function buildSlugIndex(flat) {
  const seen = new Map();
  const bySlug = new Map();
  for (const node of flat) {
    const slug = githubSlug(node.title, seen);
    node.wikiSlug = slug;
    if (!bySlug.has(slug)) bySlug.set(slug, node);
  }
  return bySlug;
}

function rewriteAnchors(byFile, slugIndex, nodeToFile, warn) {
  let rewrites = 0;
  for (const [fileKey, entries] of byFile) {
    for (const entry of entries) {
      if (entry.asIntro) continue;
      const lines = entry.node.lines;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes('](#')) continue;
        lines[i] = lines[i].replace(/\]\(#([^)\s]+)\)/g, (full, slug) => {
          const target = slugIndex.get(slug);
          if (!target) {
            warn(`unresolved anchor "#${slug}" in ${fileKey}`);
            return full;
          }
          const targetFile = nodeToFile.get(target);
          if (!targetFile) return full;
          if (target === entry.node) return full; // heading of the same page
          target.keepHeading = true;
          target.anchorId = slug;
          rewrites++;
          return `](${relLink(fileKey, targetFile)}#${slug})`;
        });
      }
    }
  }
  return rewrites;
}

// ---------------------------------------------------------------------------
// Page templates
// ---------------------------------------------------------------------------

function yaml(v) {
  return JSON.stringify(v);
}

/**
 * Route prefix for absolute internal links outside of _nav.json/_meta.json:
 * Rspress resolves those config files per locale/version automatically, but
 * raw links in page content (e.g. landing hero actions) do not get prefixed.
 */
function routePrefix(versionDir, lang) {
  const parts = [];
  if (versionDir !== 'latest') parts.push(versionDir);
  if (lang !== 'en') parts.push(lang);
  return parts.length ? `/${parts.join('/')}` : '';
}

function generateLanding(lang, versionDir) {
  const t = LANDING[lang];
  const prefix = routePrefix(versionDir, lang);
  const actions = t.hero.actions.map((a) => ({
    ...a,
    link: a.link.startsWith('/') ? `${prefix}${a.link}` : a.link,
  }));
  const fm = [
    '---',
    'pageType: home',
    `title: ${yaml(t.hero.name)}`,
    'hero:',
    `  name: ${yaml(t.hero.name)}`,
    `  text: ${yaml(t.hero.text)}`,
    `  tagline: ${yaml(t.hero.tagline)}`,
    '  actions:',
    ...actions.map(
      (a) =>
        `    - text: ${yaml(a.text)}\n      link: ${yaml(a.link)}${a.theme ? `\n      theme: ${yaml(a.theme)}` : ''}`,
    ),
    'features:',
    ...t.features.map(
      (f) => `  - title: ${yaml(f.title)}\n    icon: ${yaml(f.icon)}\n    details: ${yaml(f.details)}`,
    ),
    '---',
    '',
  ];
  if (versionDir !== 'latest') {
    fm.push(
      '',
      `> ${lang === 'en' ? 'This is the archived documentation for' : 'Это архивная документация для'} **Open Server Panel ${versionDir.slice(1)}**. ${
        lang === 'en'
          ? 'Switch to the *latest* version in the navbar for current documentation.'
          : 'Переключитесь на версию *latest* в шапке сайта, чтобы читать актуальную документацию.'
      }`,
      '',
    );
  }
  return fm.join('\n');
}

function dirOverviewPage(groupKey, lang, children) {
  const g = GROUPS[groupKey];
  const items = children.map((c) => `- [${c.label}](${c.name})`).join('\n');
  return `---
title: ${yaml(g.label[lang])}
---

${g.overview[lang]}

${items}
`;
}

function faqOverviewPage(lang, questions) {
  const g = GROUPS.faq;
  const items = questions.map((q) => `- [${q.label}](${q.name})`).join('\n');
  return `---
title: ${yaml(g.label[lang])}
---

${g.overview[lang]}

${items}
`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function wikiPage(version, lang) {
  const name = lang === 'ru' ? 'Документация' : 'Home';
  return version === 'latest' ? `${name}.md` : `Archive/${name} ${version}.md`;
}

function run(source) {
  fs.rmSync(DOCS, { recursive: true, force: true });
  // Rspress serves static assets from docs/public — restore it from the
  // project-root public/ directory, which survives the regeneration.
  const publicSrc = path.join(ROOT, 'public');
  if (fs.existsSync(publicSrc)) {
    fs.cpSync(publicSrc, path.join(DOCS, 'public'), { recursive: true });
  }
  const warnings = [];
  const warn = (msg) => warnings.push(msg);
  let totalFiles = 0;

  for (const version of versions) {
    const warnLocal = (msg) => warn(`[${version}] ${msg}`);
    let treeBlocksTotal = 0;
    let boldStepsTotal = 0;

    // --- load sources -------------------------------------------------------
    const roots = {};
    for (const lang of LANGS) {
      const file = path.join(source, wikiPage(version, lang));
      roots[lang] = parsePage(fs.readFileSync(file, 'utf8'));
    }

    // --- EN/RU alignment (EN defines routing; RU follows structurally) -------
    const flatEn = flatten(roots.en);
    const flatRu = flatten(roots.ru);
    const { pairs, extrasAfter } = align(flatEn, flatRu);
    for (const [enNode, ruNode] of pairs) {
      if (enNode.level !== ruNode.level) {
        throw new Error(
          `[${version}] paired headings differ in level: EN L${enNode.level} "${enNode.title}" vs RU L${ruNode.level} "${ruNode.title}"`,
        );
      }
    }
    const extraCount = flatRu.length - pairs.length;
    if (extraCount > 0) {
      warnLocal(
        `RU has ${extraCount} extra heading(s) without EN counterpart (attached to preceding sections)`,
      );
    }
    const pairMap = new Map(pairs.map(([enNode, ruNode]) => [enNode, ruNode]));

    // --- routing -------------------------------------------------------------
    const targets = assignTargets(flatEn, warnLocal);

    // --- anchor indexes (wiki same-page anchors + wiki self-links) -----------
    const slugIndex = buildSlugIndex(flatEn);
    const ruSlugIndex = buildSlugIndex(flatRu);

    // --- assemble pages per language -----------------------------------------
    const perLang = {};
    const nodeToFile = new Map(); // EN node -> fileKey

    // EN pass — drives routing
    {
      const byFile = new Map();
      let lastFile = 'start/introduction';
      let preambleDone = false;
      for (let i = 0; i < flatEn.length; i++) {
        const node = flatEn[i];
        const enTarget = targets.get(node);

        if (!preambleDone) {
          const pre = roots.en.lines.filter((l) => l.trim() !== '');
          if (pre.length) {
            warnLocal(`EN preamble (${pre.length} lines before first heading) → start/introduction`);
            push(byFile, 'start/introduction', { asIntro: true, node: { lines: pre } });
          }
          preambleDone = true;
        }

        if (node.level === 2) {
          if (enTarget === '') {
            const firstChild = flatEn[i + 1];
            const childFile = firstChild ? targets.get(firstChild) : null;
            if (node.lines.some((l) => l.trim() !== '')) {
              push(byFile, childFile ?? lastFile, { asIntro: true, node });
            }
            continue;
          }
          if (enTarget === null) continue; // unrouted h2 — dropped (already warned)
        }

        const file = enTarget && enTarget !== '' ? enTarget : lastFile;
        lastFile = file;
        nodeToFile.set(node, file);
        push(byFile, file, { node });
      }
      perLang.en = byFile;
    }

    // RU pass — same cut points, content from the RU page
    {
      const byFile = new Map();
      let lastFile = 'start/introduction';
      let preambleDone = false;
      for (let i = 0; i < flatEn.length; i++) {
        const enNode = flatEn[i];
        const ruNode = pairMap.get(enNode);
        const enTarget = targets.get(enNode);

        if (!preambleDone) {
          const pre = roots.ru.lines.filter((l) => l.trim() !== '');
          if (pre.length) {
            warnLocal(`RU preamble (${pre.length} lines before first heading) → start/introduction`);
            push(byFile, 'start/introduction', { asIntro: true, node: { lines: pre } });
          }
          preambleDone = true;
        }

        let file = null;
        if (enNode.level === 2 && enTarget === '') {
          const firstChild = flatEn[i + 1];
          const childFile = firstChild ? targets.get(firstChild) : null;
          if (ruNode?.lines.some((l) => l.trim() !== '')) {
            push(byFile, childFile ?? lastFile, { asIntro: true, node: ruNode });
          }
          file = childFile ?? lastFile;
        } else if (enNode.level === 2 && enTarget === null) {
          file = null; // unrouted h2
        } else {
          file = enTarget && enTarget !== '' ? enTarget : lastFile;
          if (ruNode) push(byFile, file, { node: ruNode });
          lastFile = file;
        }

        // RU-only headings aligned after this EN heading
        const extras = extrasAfter.get(enNode);
        if (extras) {
          for (const ruExtra of extras) {
            if (ruExtra.level === 3 && file && file.startsWith('faq')) {
              const f = `faq/${slugifyAny(ruExtra.title)}`;
              push(byFile, f, { node: ruExtra });
              lastFile = f;
            } else if (file) {
              push(byFile, file, { node: ruExtra });
              lastFile = file;
            } else {
              warnLocal(`RU-only heading "${ruExtra.title}" dropped (no anchor section)`);
            }
          }
        }
      }
      perLang.ru = byFile;
    }

    // RU node -> output file (wiki self-links may target the RU page)
    const ruNodeToFile = new Map();
    for (const [fileKey, entries] of perLang.ru) {
      for (const entry of entries) {
        if (!entry.asIntro) ruNodeToFile.set(entry.node, fileKey);
      }
    }

    // --- anchor rewriting (EN only; the RU wiki has no same-page anchors) ----
    const rewrites = rewriteAnchors(perLang.en, slugIndex, nodeToFile, warnLocal);
    if (rewrites) console.log(`[${version}] anchors rewritten: ${rewrites}`);
    // mirror kept headings to the RU twin page so structure stays in sync
    for (const [enNode, ruNode] of pairs) {
      if (enNode.keepHeading) {
        ruNode.keepHeading = true;
        ruNode.anchorId = enNode.anchorId;
      }
    }

    // --- explicit anchor ids so EN and RU headings share the same slugs ------
    // Slugs are derived from the EN heading text (github-slugger rules, deduped
    // per output file — which matches Rspress's own auto-generated ids) and
    // stamped as {#id} on both the EN and the RU heading, so e.g.
    // /ru/start/installation#installation anchors to «Установка».
    // RU-only headings (no EN pair) keep their auto-generated Cyrillic ids.
    for (const [, entries] of perLang.en) {
      const seen = new Map();
      let firstNodeSeen = false;
      for (const entry of entries) {
        if (entry.asIntro) continue;
        if (!firstNodeSeen) {
          firstNodeSeen = true;
          if (!entry.node.keepHeading) {
            // dropped as the page title — its place is taken by the h1 from frontmatter
            entry.node.droppedAsTitle = true;
            const twin = pairMap.get(entry.node);
            if (twin) twin.droppedAsTitle = true;
            continue;
          }
        }
        const enNode = entry.node;
        if (!enNode.anchorId) {
          enNode.anchorId = githubSlug(enNode.title, seen);
        } else if (!seen.has(enNode.anchorId)) {
          seen.set(enNode.anchorId, 1);
        }
        const ruNode = pairMap.get(enNode);
        if (ruNode) ruNode.anchorId = enNode.anchorId;
      }
    }

    // --- rewrite wiki self-links to internal documentation links -------------
    // The wiki articles reference other wiki sections via absolute GitHub wiki
    // URLs (EN: /wiki#anchor, RU: /wiki/Документация#anchor). Those targets are
    // now pages of this site, so resolve the anchor through the slug index and
    // rewrite to a relative internal link. Headings that became page titles
    // link to the page itself (no anchor) so EN and RU stay consistent.
    const enPairOf = new Map([...pairMap.entries()].map(([enNode, ruNode]) => [ruNode, enNode]));
    const wikiLinkRe =
      /\[([^\]]*)\]\((https:\/\/github\.com\/OSPanel\/OpenServerPanel\/wiki(?:\/[^)#]*)?(?:#[^)]*)?)\)/g;
    let wikiLinksRewritten = 0;
    for (const lang of LANGS) {
      for (const [fileKey, entries] of perLang[lang]) {
        for (const entry of entries) {
          if (entry.asIntro) continue;
          const lines = entry.node.lines;
          for (let li = 0; li < lines.length; li++) {
            if (!lines[li].includes('/OSPanel/OpenServerPanel/wiki')) continue;
            lines[li] = lines[li].replace(wikiLinkRe, (full, text, url) => {
              const m = url.match(/\/wiki(?:\/([^)#]*))?(?:#([^)]*))?$/);
              if (!m) return full;
              let page = '',
                anchor = '';
              try {
                page = m[1] ? decodeURIComponent(m[1]) : '';
                anchor = m[2] ? decodeURIComponent(m[2]) : '';
              } catch {
                page = m[1] ?? '';
                anchor = m[2] ?? '';
              }
              page = page.replace(/^\/+/, '');
              // /wiki → EN Home page; /wiki/Документация → RU page (site self-links)
              const targetLang =
                page === '' || page === 'Home' ? 'en' : page === 'Документация' ? 'ru' : null;
              if (targetLang === null || anchor === '') {
                warnLocal(`unresolved wiki self-link "${url}" in ${lang}/${fileKey}`);
                return full;
              }
              const index = targetLang === 'en' ? slugIndex : ruSlugIndex;
              const node = index.get(anchor);
              if (!node) {
                warnLocal(`wiki self-link anchor "#${anchor}" not found (${lang}/${fileKey})`);
                return full;
              }
              const enNode = targetLang === 'en' ? node : enPairOf.get(node);
              const targetFile =
                (enNode && nodeToFile.get(enNode)) ??
                (targetLang === 'ru' ? ruNodeToFile.get(node) : undefined);
              if (!targetFile) {
                warnLocal(`wiki self-link "#${anchor}" has no target page (${lang}/${fileKey})`);
                return full;
              }
              // keep the visible URL only when the link text is the URL itself
              let linkText = text;
              if (/^https:\/\/github\.com\/OSPanel/.test(text.trim())) {
                linkText = LABELS[targetFile]?.[lang] ?? enNode?.title ?? node.title;
              }
              const hash = enNode && !enNode.droppedAsTitle && enNode.anchorId ? `#${enNode.anchorId}` : '';
              wikiLinksRewritten++;
              return `[${linkText}](${relLink(fileKey, targetFile)}${hash})`;
            });
          }
        }
      }
    }
    if (wikiLinksRewritten) console.log(`[${version}] wiki self-links rewritten: ${wikiLinksRewritten}`);

    // --- write content files --------------------------------------------------
    const written = { en: new Map(), ru: new Map() }; // fileKey -> label
    for (const lang of LANGS) {
      const byFile = perLang[lang];
      for (const [fileKey, entries] of byFile) {
        if (!fileKey) {
          warnLocal(`content dropped: ${entries.length} entries without target`);
          continue;
        }
        const body = renderBody(entries, true);
        const boldResult = normalizeBoldNumberSteps(body);
        const { lines: bodyLines, count: treeBlocks } = convertTreeBlocks(boldResult.lines);
        treeBlocksTotal += treeBlocks;
        boldStepsTotal += boldResult.count;

        // page label
        let label;
        if (LABELS[fileKey]) {
          label = LABELS[fileKey][lang];
        } else if (fileKey.startsWith('faq/')) {
          const enFirst = perLang.en.get(fileKey)?.find((e) => !e.asIntro)?.node;
          const ruFirst = perLang.ru.get(fileKey)?.find((e) => !e.asIntro)?.node;
          label = (lang === 'en' ? enFirst : ruFirst)?.title ?? fileKey;
        } else {
          const enFirst = perLang.en.get(fileKey)?.find((e) => !e.asIntro)?.node;
          const first = lang === 'en' ? enFirst : entries.find((e) => !e.asIntro)?.node;
          label = first?.title ?? fileKey;
        }

        const fm = `---\ntitle: ${yaml(label)}\n---\n`;
        write(
          path.join(DOCS, version, lang, `${fileKey}.md`),
          `${fm}\n${cleanLines(bodyLines).join('\n')}\n`,
        );
        written[lang].set(fileKey, label);
        totalFiles++;
      }

      // generated overview pages for groups
      for (const [groupKey, group] of Object.entries(GROUPS)) {
        const childEntries = [...written[lang].entries()]
          .filter(([k]) => k.startsWith(`${groupKey}/`) && k !== `${groupKey}/index`)
          .map(([k, label]) => ({ name: k.slice(groupKey.length + 1), label }));
        const hasRealIndex = written[lang].has(`${groupKey}/index`);

        if (groupKey === 'faq') {
          if (childEntries.length) {
            write(path.join(DOCS, version, lang, 'faq', 'index.md'), faqOverviewPage(lang, childEntries));
            written[lang].set('faq/index', LABELS['faq/index'][lang]);
            totalFiles++;
          }
          continue;
        }
        if (!group.overview) continue;
        if (!childEntries.length && !hasRealIndex) continue;
        write(
          path.join(DOCS, version, lang, groupKey, 'index.md'),
          dirOverviewPage(groupKey, lang, childEntries),
        );
        written[lang].set(`${groupKey}/index`, DIR_OVERVIEW_LABEL[lang]);
        totalFiles++;
      }

      // landing page, navbar, sidebar
      write(path.join(DOCS, version, lang, 'index.md'), generateLanding(lang, version));
      totalFiles++;
      write(path.join(DOCS, version, lang, '_nav.json'), `${JSON.stringify(NAV[lang], null, 2)}\n`);
      const metaRoot = [];
      for (const item of ROOT_META) {
        if (item.type === 'file') {
          if (!written[lang].has(item.name)) continue;
          metaRoot.push({ type: 'file', name: item.name, label: written[lang].get(item.name) });
          continue;
        }
        const kids = [...written[lang].keys()].filter(
          (k) => k.startsWith(`${item.name}/`) && k !== `${item.name}/index`,
        );
        const hasIndex = written[lang].has(`${item.name}/index`);
        if (!kids.length && !hasIndex) continue;
        metaRoot.push({ type: 'dir', name: item.name, label: GROUPS[item.name].label[lang] });
        // the group's index page is intentionally NOT listed: Rspress turns the
        // group header itself into a link to it, so listing it would duplicate
        // the menu title as the first item
        const childMeta = kids.map((k) => ({
          type: 'file',
          name: k.slice(item.name.length + 1),
          label: written[lang].get(k),
        }));
        write(
          path.join(DOCS, version, lang, item.name, '_meta.json'),
          `${JSON.stringify(childMeta, null, 2)}\n`,
        );
      }
      // auto-routed root-level pages (unrouted ## sections) — append to the sidebar
      const covered = new Set(ROOT_META.filter((i) => i.type === 'file').map((i) => i.name));
      for (const [k, label] of written[lang]) {
        if (!k.includes('/') && !covered.has(k)) {
          metaRoot.push({ type: 'file', name: k, label });
        }
      }
      write(path.join(DOCS, version, lang, '_meta.json'), `${JSON.stringify(metaRoot, null, 2)}\n`);
    }

    console.log(
      `[${version}] content pages: EN ${written.en.size}, RU ${written.ru.size}, trees: ${treeBlocksTotal}, bold-steps: ${boldStepsTotal}`,
    );
    if (written.en.size !== written.ru.size) {
      warnLocal(`EN/RU page count mismatch: ${written.en.size} vs ${written.ru.size}`);
    }
  }

  console.log(`\nTotal files written: ${totalFiles}`);
  if (warnings.length) {
    console.log('\nWarnings:');
    for (const w of [...new Set(warnings)]) console.log(`  - ${w}`);
  } else {
    console.log('No warnings.');
  }
}

function push(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

const inputs = versions.flatMap((version) => LANGS.map((lang) => wikiPage(version, lang)));
run(wikiSource(WIKI, path.join(ROOT, '.sources', 'wiki'), inputs));
