import { describe, expect, it } from 'vitest';
import { readPhpIni, uploadExceedsPost, validatePhpField, writePhpIni } from '../src/phpIni';

describe('PHP profile templates', () => {
  it('writes error masks as expressions even when the original number is quoted', () => {
    const source = 'error_reporting = "0"  ; diagnostic level\n';
    const ini = readPhpIni(source, 'PHP-8.4');
    expect(writePhpIni(ini, {})).toBe(source);
    expect(writePhpIni(ini, { error_reporting: 'E_ALL & ~E_DEPRECATED' })).toBe(
      'error_reporting = E_ALL & ~E_DEPRECATED  ; diagnostic level\n',
    );
  });

  it('updates only the last global setting and preserves BOM, spacing, quotes, comments and scoped overrides', () => {
    const source = [
      '\uFEFF[PHP]',
      'memory_limit = 8M',
      '  memory_limit  =  "256M"   ; maximum',
      '; memory_limit = 16M',
      '  ; display_errors     = On  ; local',
      'custom = "other;thing"',
      '[Date]',
      'date.timezone = "{time_zone}"',
      '[HOST=shop.example.test]',
      'memory_limit = 24M',
      '[PATH=/site]',
      'display_errors=1',
    ].join('\r\n');
    const ini = readPhpIni(source, 'PHP-8.4');
    expect(ini.values.memory_limit).toBe('256M');
    expect(ini.values['date.timezone']).toBe('{time_zone}');
    expect(writePhpIni(ini, {})).toBe(source);
    expect(writePhpIni(ini, { memory_limit: '1G', display_errors: 'Off', max_input_vars: '5000' })).toBe(
      source
        .replace('256M', '1G')
        .replace('; display_errors     = On', 'display_errors     = Off')
        .replace('[HOST', 'max_input_vars = 5000\r\n[HOST'),
    );
  });

  it('keeps extension order and Zend syntax, merges duplicate DLL names, and disables all active copies', () => {
    const source = [
      'extension = mbstring',
      '  extension = php_curl.dll ; HTTPS',
      "extension = 'C:\\php\\ext\\PHP_CURL.dll'",
      ' ; zend_extension   = "php_xdebug.dll" ; debugger',
      ';extension = curl',
      '; extension = missing',
      'extension = gone',
      '[Date]',
      'date.timezone = UTC',
      '',
    ].join('\n');
    const ini = readPhpIni(source, 'PHP-8.3', ['mbstring', 'curl', 'xdebug', 'redis']);
    expect(ini.extensions.map((ext) => ext.name)).toEqual([
      'curl',
      'gone',
      'mbstring',
      'missing',
      'redis',
      'xdebug',
    ]);
    expect(ini.extensions.find((ext) => ext.name === 'missing')?.missing).toBe(true);
    expect(ini.extensions.find((ext) => ext.name === 'xdebug')).toMatchObject({
      description: 'debugger',
      zend: true,
      enabled: false,
    });
    const result = writePhpIni(ini, {
      'ext.curl': 'Off',
      'ext.xdebug': 'On',
      'ext.missing': 'On',
      'ext.redis': 'On',
      'ext.gone': 'Off',
    });
    expect(result).toBe(
      source
        .replace('extension = php_curl', '; extension = php_curl')
        .replace("extension = 'C:", "; extension = 'C:")
        .replace('; zend_extension', 'zend_extension')
        .replace(
          'extension = gone',
          '; extension = gone\nextension = redis  ; Redis in-memory data structure store',
        ),
    );
    expect(readPhpIni(result, 'PHP-8.3').values).toMatchObject({
      'ext.curl': 'Off',
      'ext.xdebug': 'On',
      'ext.redis': 'On',
    });
  });

  it('recognizes profile placeholders and creates missing directives before conditional sections', () => {
    const source =
      '[PHP]\r\nextension_dir = "{root_dir}/modules/{module_name}/ext"\r\n[PATH=/other]\r\nextension = ignored';
    const ini = readPhpIni(source, 'PHP-8.4', ['xdebug']);
    expect(ini.scanned).toBe(true);
    expect(ini.extensions.map((ext) => ext.name)).toEqual(['xdebug']);
    expect(writePhpIni(ini, { 'ext.xdebug': 'On', memory_limit: '-1' })).toBe(
      source.replace(
        '[PATH',
        'zend_extension = xdebug  ; Debugging and profiling extension\r\nmemory_limit = -1\r\n[PATH',
      ),
    );
  });

  it('describes known PHP 8.6 extensions while preserving profile comments', () => {
    const source = 'extension = pcov\n; extension = snmp\n; extension = tidy ; Profile description\n';
    const ini = readPhpIni(source, 'PHP-8.6', [
      'pcov',
      'shmop',
      'snmp',
      'sysvshm',
      'tidy',
      'zend_test',
      'custom_dll',
    ]);
    expect(Object.fromEntries(ini.extensions.map(({ name, description }) => [name, description]))).toEqual({
      custom_dll: '',
      pcov: 'Code coverage collection driver',
      shmop: 'Shared memory operations',
      snmp: 'Simple Network Management Protocol',
      sysvshm: 'System V shared memory functions',
      tidy: 'Profile description',
      zend_test: 'Zend Engine testing extension',
    });
    expect(writePhpIni(ini, {})).toBe(source);
  });

  it('keeps the equals column on toggled directives and uses it for newly enabled DLLs', () => {
    const aligned = (key: string, value: string) => `${key.padEnd(39)}= ${value}`;
    const source = [
      '[PHP]',
      aligned('extension', 'mbstring ; existing comment'),
      aligned('; zend_extension', 'xdebug ; debugger'),
      'extension = pcov',
      '[HOST=site.example.test]',
      'extension = custom',
      '',
    ].join('\r\n');
    const ini = readPhpIni(source, 'PHP-8.6', ['imagick', 'mbstring', 'pcov', 'xdebug']);
    expect(
      writePhpIni(ini, { 'ext.mbstring': 'Off', 'ext.xdebug': 'On', 'ext.pcov': 'Off', 'ext.imagick': 'On' }),
    ).toBe(
      [
        '[PHP]',
        aligned('; extension', 'mbstring ; existing comment'),
        aligned('zend_extension', 'xdebug ; debugger'),
        aligned('; extension', 'pcov'),
        aligned('extension', 'imagick  ; ImageMagick image processing library'),
        '[HOST=site.example.test]',
        'extension = custom',
        '',
      ].join('\r\n'),
    );
  });

  it('does not treat a custom directory or an unavailable scan as a list of missing DLLs', () => {
    for (const ini of [
      readPhpIni('extension_dir = "another"\n;extension=zip', 'PHP-8.0', ['curl']),
      readPhpIni(';extension=zip', 'PHP-8.0'),
    ]) {
      expect(ini.scanned).toBe(false);
      expect(ini.extensions).toHaveLength(1);
      expect(ini.extensions[0].missing).toBe(false);
      expect(writePhpIni(ini, { 'ext.zip': 'On' })).toMatch(/(^|\n)extension=zip$/);
    }
  });

  it('distinguishes inherited startup defaults and ignores example directives inside multiline values', () => {
    const source = '; display_startup_errors = Off\ncustom="text\nextension=example\nend"\nlog_errors=yes\n';
    expect(readPhpIni(source, 'PHP-7.4').values.display_startup_errors).toBe('Off');
    const ini = readPhpIni(source, 'PHP-8.4');
    expect(ini.values.display_startup_errors).toBe('On');
    expect(ini.extensions).toHaveLength(0);
    expect(writePhpIni(ini, { display_startup_errors: 'On' })).toBe(source);
  });

  it('rejects invalid field values without rewriting unrelated custom directives', () => {
    const source = 'error_reporting = E_ALL & ~E_NOTICE\ndisplay_errors = stderr\n';
    const ini = readPhpIni(source, 'PHP-8.4');
    expect(
      writePhpIni(ini, {
        memory_limit: '42M\nextension=bad',
        max_execution_time: '-1',
        'date.timezone': 'unknown/place',
        error_reporting: 'E_INVALID',
        display_errors: 'other',
        'ext.missing': 'On',
      }),
    ).toBe(source);
    expect(validatePhpField('memory_limit', '-1')).toBeUndefined();
    expect(validatePhpField('max_input_time', '-1')).toBeUndefined();
    expect(validatePhpField('date.timezone', 'Europe/Paris')).toBeUndefined();
    expect(validatePhpField('date.timezone', '{time_zone}')).toBeUndefined();
    expect(validatePhpField('post_max_size', '10 MB')).toBe('phpIni.invalidSize');
    expect(uploadExceedsPost({ upload_max_filesize: '1G', post_max_size: '512m' })).toBe(true);
    expect(uploadExceedsPost({ upload_max_filesize: '1G', post_max_size: '0' })).toBe(false);
  });
});
