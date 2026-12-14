import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorNotice, NoticeText, PathBadge, PathText } from '../src/components/ui';
import { isPathToken, splitPaths } from '../src/components/ui/pathTokens';
import { EMBEDDED_LANGS, embeddedDict } from '../src/i18n';

afterEach(cleanup);

const pathsIn = (text: string) =>
  splitPaths(text)
    .filter((part) => part.path)
    .map((part) => part.text);

describe('path highlighting in prose', () => {
  it('marks the paths of a project hint', () => {
    expect(pathsIn('Will create the home/<domain> folder with .osp/project.ini.')).toEqual([
      'home/<domain>',
      '.osp/project.ini',
    ]);
  });

  it('marks database metadata and the public directory without sentence punctuation', () => {
    const text = 'Settings: (.osp/database.json), files in public/. Also .osp\\database.json and public\\.';
    expect(pathsIn(text)).toEqual(['.osp/database.json', 'public/', '.osp\\database.json', 'public\\']);
    expect(
      splitPaths(text)
        .map((part) => part.text)
        .join(''),
    ).toBe(text);
  });

  it('marks a path inside brackets without taking the brackets', () => {
    const parts = splitPaths(
      'On app start, modules pinned in project settings (home/<domain>/.osp/project.ini) will be started.',
    );

    expect(parts.filter((part) => part.path).map((part) => part.text)).toEqual([
      'home/<domain>/.osp/project.ini',
    ]);
    expect(parts.map((part) => part.text).join('')).toBe(
      'On app start, modules pinned in project settings (home/<domain>/.osp/project.ini) will be started.',
    );
  });

  it('marks several paths in one sentence', () => {
    expect(
      pathsIn(
        'The home/<domain> folder and the domain will be renamed. A copy of project.ini will be saved first.',
      ),
    ).toEqual(['home/<domain>', 'project.ini']);
  });

  it('marks a known file name without a directory', () => {
    expect(pathsIn('Restore project.ini from this copy: X:\\TestPanel\\home\\shop.test')).toEqual([
      'project.ini',
      'X:\\TestPanel\\home\\shop.test',
    ]);
  });

  it('leaves ordinary prose slashes alone', () => {
    for (const text of ['Input/output error', 'A module/add-on is missing', 'Sections/parameters']) {
      expect(pathsIn(text), text).toEqual([]);
    }
  });

  it('keeps the trailing period out of the badge', () => {
    const parts = splitPaths('Stored in .osp\\project.ini.');

    expect(parts.filter((part) => part.path).map((part) => part.text)).toEqual(['.osp\\project.ini']);
    expect(parts.map((part) => part.text).join('')).toBe('Stored in .osp\\project.ini.');
  });

  it('marks bare directory names that prose references without a separator', () => {
    const text = 'Копия каталога config. Папки node_modules и vendor исключаются.';

    expect(pathsIn(text)).toEqual(['config', 'node_modules', 'vendor']);
    expect(
      splitPaths(text)
        .map((part) => part.text)
        .join(''),
    ).toBe(text);
    expect(pathsIn('A zip archive of the project folder; node_modules and vendor are excluded.')).toEqual([
      'node_modules',
      'vendor',
    ]);
  });

  it('leaves bare words that prose also uses generically alone', () => {
    expect(pathsIn('Modules and public domains stay plain without a separator.')).toEqual([]);
  });

  it('recognizes common dotfiles and file names while keeping URLs plain', () => {
    expect(pathsIn('Add .env, .gitignore and Dockerfile. See https://docs.example/guide.html.')).toEqual([
      '.env',
      '.gitignore',
      'Dockerfile',
    ]);
  });

  it('keeps an Arabic conjunction and sentence punctuation outside paths', () => {
    const text = 'استعد addons/Go و.osp-control-versions، ثم أعد التشغيل.';
    expect(pathsIn(text)).toEqual(['addons/Go', '.osp-control-versions']);
    expect(
      splitPaths(text)
        .map((part) => part.text)
        .join(''),
    ).toBe(text);
  });

  it('includes the directory variable in the localized public directory path', () => {
    for (const lang of EMBEDDED_LANGS) {
      const message = embeddedDict(lang)['err.installDirectories'];
      expect(pathsIn(message), lang).toContain('{base_dir}\\public');
    }
  });

  it('rejoins into the original text character for character', () => {
    const texts = [
      'Будет создана папка home/домен с файлом .osp\\project.ini.',
      'Значения хранятся в файле .osp\\project.ini внутри папки проекта и применяются после перезапуска OSPanel.',
      'Будут переименованы папка home/<домен> и домен в настройках проекта; метки и версии модулей сохранятся. Перед изменением будет сохранена копия project.ini.',
      '  leading and trailing  ',
      '',
    ];

    for (const text of texts) {
      expect(
        splitPaths(text)
          .map((part) => part.text)
          .join(''),
        text,
      ).toBe(text);
    }
  });

  it('recognizes path tokens by their shape', () => {
    expect(isPathToken('home/<domain>')).toBe(true);
    expect(isPathToken('.osp\\project.ini')).toBe(true);
    expect(isPathToken('project.ini')).toBe(true);
    expect(isPathToken('system/menu.dat')).toBe(true);
    expect(isPathToken('.osp-control-backups')).toBe(true);
    expect(isPathToken('module/add-on')).toBe(false);
    expect(isPathToken('/')).toBe(false);
    expect(isPathToken('OSPanel.')).toBe(false);
  });
});

describe('PathText component', () => {
  // A container that gaps its children (an inline-flex text-button, for example) turns
  // every child into a separate flex item, so the whole sentence has to stay inside one
  // element — otherwise a visible gap appears around every highlighted path.
  it('renders the sentence as a single inline run', () => {
    const text = 'Создаётся копия в backups/. Изменения применяются после перезапуска OSPanel.';
    const { container } = render(<PathText text={text} />);

    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild?.tagName).toBe('SPAN');
    expect(container.textContent).toBe(text);
    const badge = container.querySelector('span > .badge.badge-soft.badge-primary[dir="ltr"]');
    expect(badge?.textContent).toBe('backups/');
    expect(container.querySelector('b')).toBeNull();
  });

  it('styles paths in shared notices while preserving their message text', () => {
    const text = 'Cannot open .osp/project.ini.';
    const backupPath = 'X:\\Test Panel\\project.ini';
    const { container } = render(
      <>
        <NoticeText>{text}</NoticeText>
        <ErrorNotice>{text}</ErrorNotice>
        <PathBadge>{backupPath}</PathBadge>
      </>,
    );
    expect(
      Array.from(container.querySelectorAll('.ui-notice, .ui-error-notice'), (notice) => notice.textContent),
    ).toEqual([text, text]);
    expect(Array.from(container.querySelectorAll('.ui-path-badge'), (badge) => badge.textContent)).toEqual([
      '.osp/project.ini',
      '.osp/project.ini',
      backupPath,
    ]);
  });
});
