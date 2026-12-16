import extensionTemplates from '../src-tauri/resources/php-module/extensions.ini?raw';

export const phpTemplate = 'templates/php.ini';

export const limits = [
  'memory_limit',
  'upload_max_filesize',
  'post_max_size',
  'max_input_vars',
  'max_execution_time',
  'max_input_time',
] as const;
export const switches = [
  'display_errors',
  'display_startup_errors',
  'log_errors',
  'file_uploads',
  'expose_php',
  'opcache.enable',
] as const;
export const reporting = [
  'E_ALL',
  'E_ALL & ~E_DEPRECATED',
  'E_ALL & ~E_NOTICE & ~E_DEPRECATED',
  'E_ERROR | E_PARSE',
  '0',
];
export const fields = [...limits, 'date.timezone', 'error_reporting', ...switches] as const;
export type PhpField = (typeof fields)[number];
export type PhpChanges = Record<string, string>;

type Directive = {
  index: number;
  commented: boolean;
  value: string;
  prefix: string;
  suffix: string;
  comment: string;
  alignedColumn?: number;
};
export type PhpExtension = {
  name: string;
  zend: boolean;
  enabled: boolean;
  missing: boolean;
  description: string;
  lines: Directive[];
};

function defaultSwitch(key: PhpField, module: string) {
  if (key === 'log_errors') return false;
  if (key === 'display_startup_errors') return Number(module.slice(4).split('.')[0]) >= 8;
  return true;
}

export function switchOn(value: string) {
  return /^(?:on|true|yes|1|stdout|stderr)$/i.test(value);
}

function directive(line: string, index: number) {
  const match = /^(\s*)(;[ \t]*)?([\w.]+)([ \t]*=[ \t]*)/.exec(line);
  if (!match) return;
  const [, indent, marker, name, equals] = match;
  const key = name.toLowerCase();
  const rest = line.slice(match[0].length);
  const delimiter = rest.startsWith('"') || rest.startsWith("'") ? rest[0] : '';
  const end = delimiter ? rest.indexOf(delimiter, 1) : rest.indexOf(';');
  if (delimiter && end < 0) return;
  const value = delimiter ? rest.slice(1, end) : rest.slice(0, end < 0 ? undefined : end).trimEnd();
  const tail = rest.slice(delimiter ? end + 1 : value.length);
  if (!/^\s*(?:;.*)?$/.test(tail)) return;
  // Quoted PHP constants are strings. A new error_reporting expression must be evaluated.
  const quote = key === 'error_reporting' ? '' : delimiter;
  return {
    key,
    index,
    commented: !!marker,
    value,
    prefix: indent + key + equals + quote,
    suffix: quote + tail,
    comment: tail.replace(/^\s*;+\s*/, '').trim(),
    alignedColumn: equals.startsWith('  ') && !match[0].includes('\t') ? match[0].indexOf('=') : undefined,
  };
}

function extensionName(value: string) {
  const file = value.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const name = file.endsWith('.dll') ? file.slice(0, -4).replace(/^php_/, '') : file;
  return /^[a-z0-9_][a-z0-9_.+-]*$/.test(name) ? name : '';
}

const extensionDescriptions = new Map<string, string>();
for (const line of extensionTemplates.split('\n')) {
  const item = directive(line, 0);
  if (item?.comment) extensionDescriptions.set(extensionName(item.value), item.comment);
}

function alignedColumn(items: Iterable<Directive>) {
  const counts = new Map<number, number>();
  let total = 0;
  for (const { alignedColumn: column } of items) {
    total++;
    if (column !== undefined) counts.set(column, (counts.get(column) ?? 0) + 1);
  }
  const [best] = [...counts].sort((a, b) => b[1] - a[1]);
  return best && (total === 1 || best[1] > 1) ? best[0] : undefined;
}

function alignEquals(line: string, column: number | undefined) {
  if (column === undefined) return line;
  return line.replace(/^([ \t]*(?:;[ \t]*)?[\w.]+)[ \t]*=/, (original, prefix: string) =>
    original.includes('\t') ? original : `${prefix.padEnd(Math.max(column, prefix.length + 1))}=`,
  );
}

// Keep line offsets, comments, section order and OSPanel placeholders intact.
// PATH and HOST sections contain local overrides, never global controls.
export function readPhpIni(source: string, module: string, dlls?: string[]) {
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = source.slice(bom.length).split('\n');
  const entries = new Map<string, Directive>();
  const extensions = new Map<string, PhpExtension>();
  let boundary = lines.length;
  let lastExtension = -1;
  let multiline = '';
  for (const [index, raw] of lines.entries()) {
    const line = raw.replace(/\r$/, '');
    if (multiline) {
      if (line.includes(multiline)) multiline = '';
      continue;
    }
    if (/^\s*\[\s*(?:path|host)\s*=/i.test(line)) {
      boundary = index;
      break;
    }
    const item = directive(line, index);
    if (!item) {
      const opening = /^\s*[\w.]+\s*=\s*(["'])/.exec(line);
      if (opening && !line.includes(opening[1], opening[0].length)) multiline = opening[1];
      continue;
    }
    const { key, commented, value } = item;
    if (key !== 'extension' && key !== 'zend_extension') {
      if (!commented || !entries.has(key)) entries.set(key, item);
      continue;
    }
    const name = extensionName(value);
    if (!name) continue;
    lastExtension = index;
    const ext: PhpExtension = extensions.get(name) ?? {
      name,
      zend: key === 'zend_extension',
      enabled: false,
      missing: false,
      description: '',
      lines: [],
    };
    ext.lines.push(item);
    ext.enabled ||= !commented;
    ext.description ||= item.comment;
    extensions.set(name, ext);
  }
  const directory = entries.get('extension_dir');
  const standardDir =
    !directory ||
    directory.commented ||
    /^(?:\.\/)?ext\/?$/i.test(directory.value.replace(/\\/g, '/')) ||
    /^\{root_dir\}\/modules\/\{module_name\}\/ext\/?$/i.test(directory.value.replace(/\\/g, '/'));
  const installed = standardDir && dlls ? new Set(dlls) : null;
  if (installed) {
    for (const ext of extensions.values()) {
      ext.missing = !installed.has(ext.name) && ext.lines.every((line) => !/[\\/]/.test(line.value));
    }
    for (const name of installed) {
      if (!extensions.has(name) && extensionName(name) === name) {
        extensions.set(name, {
          name,
          enabled: false,
          missing: false,
          description: '',
          lines: [],
          zend: /^(?:opcache|xdebug|ioncube|scoutapm)$/.test(name),
        });
      }
    }
  }
  const values: PhpChanges = {};
  for (const key of fields) {
    const entry = entries.get(key);
    if (entry && !entry.commented) values[key] = entry.value;
    else if (switches.some((item) => item === key)) values[key] = defaultSwitch(key, module) ? 'On' : 'Off';
    else values[key] = '';
  }
  for (const ext of extensions.values()) {
    ext.description ||= extensionDescriptions.get(ext.name) ?? '';
    values[`ext.${ext.name}`] = ext.enabled ? 'On' : 'Off';
  }
  return {
    lines,
    bom,
    entries,
    values,
    boundary,
    lastExtension,
    scanned: !!installed,
    extensions: [...extensions.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export type PhpIni = ReturnType<typeof readPhpIni>;

export function isPhpSizeField(key: PhpField) {
  return key === 'memory_limit' || key === 'upload_max_filesize' || key === 'post_max_size';
}

export function validatePhpField(key: PhpField, value: string) {
  if (key === 'date.timezone') {
    if (value === '{time_zone}') return;
    try {
      if (/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return;
      }
    } catch {
      // Unknown time zone.
    }
    return 'phpIni.invalidZone';
  }
  if (key === 'error_reporting') return reporting.includes(value) ? undefined : 'phpIni.invalidValue';
  if (switches.some((item) => item === key))
    return /^(On|Off)$/.test(value) ? undefined : 'phpIni.invalidValue';
  if (key === 'memory_limit' && value === '-1') return;
  if (key === 'max_input_time' && value === '-1') return;
  if (isPhpSizeField(key)) {
    if (!/^\d{1,10}[KMG]?$/i.test(value) || (key === 'memory_limit' && !Number.parseInt(value, 10))) {
      return 'phpIni.invalidSize';
    }
  } else if (!/^\d+$/.test(value) || Number(value) > 2147483647) {
    return 'phpIni.invalidNumber';
  }
}

function size(value: string) {
  const match = /^(\d+)([KMG]?)$/i.exec(value);
  if (!match) return 0;
  const unit = match[2].toUpperCase();
  return Number(match[1]) * 1024 ** ['', 'K', 'M', 'G'].indexOf(unit);
}

export function uploadExceedsPost(values: PhpChanges) {
  const post = size(values.post_max_size);
  return post > 0 && size(values.upload_max_filesize) > post;
}

export function writePhpIni(ini: PhpIni, changes: PhpChanges) {
  const lines = [...ini.lines];
  const additions: string[] = [];
  const newExtensions: string[] = [];
  const eol = lines.some((line) => line.endsWith('\r')) ? '\r\n' : '\n';
  const settingColumn = alignedColumn(ini.entries.values());
  const extensionColumn =
    ini.lastExtension < 0 ? settingColumn : alignedColumn(ini.extensions.flatMap(({ lines }) => lines));
  for (const key of fields) {
    const value = changes[key];
    if (value === undefined || value === ini.values[key] || validatePhpField(key, value)) continue;
    const entry = ini.entries.get(key);
    if (!entry) {
      additions.push(alignEquals(`${key} = ${value}`, settingColumn));
    } else {
      const cr = lines[entry.index].endsWith('\r') ? '\r' : '';
      const line = entry.prefix + value + entry.suffix + cr;
      lines[entry.index] = entry.commented ? alignEquals(line, settingColumn) : line;
    }
  }
  for (const ext of ini.extensions) {
    const value = changes[`ext.${ext.name}`];
    if (value === undefined || switchOn(value) === ext.enabled) continue;
    if (ext.enabled) {
      for (const item of ext.lines) {
        if (!item.commented) {
          lines[item.index] = alignEquals(lines[item.index].replace(/^([ \t]*)/, '$1; '), extensionColumn);
        }
      }
    } else if (!ext.missing) {
      const first = ext.lines[0];
      if (first) {
        lines[first.index] = alignEquals(
          lines[first.index].replace(/^([ \t]*);[ \t]*/, '$1'),
          extensionColumn,
        );
      } else {
        const directive = `${ext.zend ? 'zend_extension' : 'extension'} = ${ext.name}`;
        const comment = ext.description ? `  ; ${ext.description}` : '';
        newExtensions.push(alignEquals(directive, extensionColumn) + comment);
      }
    }
  }
  const insert = (index: number, extra: string[]) => {
    if (!extra.length) return;
    const block = extra.join(eol);
    if (index < lines.length) lines[index] = block + eol + lines[index];
    else {
      const last = lines.length - 1;
      lines[last] = lines[last] ? lines[last] + eol + block : block + eol;
    }
  };
  insert(ini.boundary, additions);
  insert(ini.lastExtension < 0 ? ini.boundary : ini.lastExtension + 1, newExtensions);
  return ini.bom + lines.join('\n');
}
