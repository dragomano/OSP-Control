import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliDecompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { readCargoPackage } from '../scripts/cargo-package.mjs';
import conf from '../src-tauri/tauri.conf.json';

// The script runs as a real CLI in a child process, with the release directory and the
// output root passed as arguments: importing it would assemble the distribution into
// the repository. Fixtures are disposable folders in a temp directory.
const runScript = promisify(execFile);

const script = path.resolve(process.cwd(), 'scripts/make-portable.mjs');

// The executable carries the Cargo package name, not productName.
const { name: crateName, version } = readCargoPackage();
const exeName = `${crateName}.exe`;

const archTokens: Record<string, string> = { x64: 'x64', arm64: 'arm64', ia32: 'x86' };

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

// A throwaway copy of what `tauri build` leaves in target/release: the executable and
// the locales folder tauri-build copies next to it.
const workspace = async (files: string[] = [exeName, 'locales/en.json', 'locales/ru.json']) => {
  const root = await mkdtemp(path.join(tmpdir(), 'make-portable-'));
  roots.push(root);
  const release = path.join(root, 'release');
  const out = path.join(root, 'dist-portable');
  const site = path.join(root, 'site');
  await mkdir(path.join(site, 'ru'), { recursive: true });
  await mkdir(path.join(site, 'static'), { recursive: true });
  await writeFile(path.join(site, 'index.html'), 'English docs');
  await writeFile(path.join(site, 'ru/index.html'), 'Russian docs');
  await writeFile(path.join(site, 'static/app.js'), '/* offline script */');
  for (const name of files) {
    const file = path.join(release, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `stub:${name}`);
  }
  return { root, release, out };
};

const makePortable = ([release, out, arch = '']: string[]) =>
  runScript(process.execPath, [script, release, out, arch, path.join(path.dirname(release), 'site')]);

// A failing run is expected in several fixtures: hand back its status and stderr.
const failure = async (args: string[]) => {
  try {
    await makePortable(args);
  } catch (error) {
    return error as { code?: number; stderr?: string };
  }
  throw new Error('the script was expected to fail');
};

const exists = (target: string) =>
  stat(target).then(
    () => true,
    () => false,
  );

// Keep a real Windows directory/image lock without touching any user process.
const withHeldDirectory = async (
  cwd: string,
  action: (release: () => Promise<void>) => Promise<void>,
  executable = process.execPath,
) => {
  const child = spawn(executable, ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"], {
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const release = async () => {
    child.kill();
    await closed;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Lock fixture exited before becoming ready')));
      child.stdout.once('data', () => resolve());
    });
    await action(release);
  } finally {
    await release();
  }
};

describe('make-portable.mjs', () => {
  it('assembles the executable, dictionaries and generated documentation', async () => {
    const { release, out } = await workspace();

    const { stdout } = await makePortable([release, out, 'arm64']);

    const folder = path.join(out, `OSP_Control_${version}_arm64`);
    expect((await readdir(folder)).sort()).toEqual(['docs', 'locales', exeName].sort());
    expect(await readFile(path.join(folder, exeName), 'utf8')).toBe(`stub:${exeName}`);
    expect((await readdir(path.join(folder, 'locales'))).sort()).toEqual(['en.json', 'ru.json']);
    expect(await readFile(path.join(folder, 'docs/ru/index.html'), 'utf8')).toBe('Russian docs');
    expect(await readFile(path.join(folder, 'docs/static/app.js'), 'utf8')).toBe('/* offline script */');
    expect(stdout).toContain(`OSP_Control_${version}_arm64/${exeName}`);
    expect(stdout).toContain('portable: ready');
  });

  it('packs versioned pages and search data losslessly while keeping the update entry points', async () => {
    const { root, release, out } = await workspace();
    const site = path.join(root, 'site');
    const assets = {
      'v6.0.0/ru/start/install.html': '<h2 id="guide">Guide</h2>'.repeat(800),
      'ru/start/install.html': '<h2 id="guide">Guide 2</h2>'.repeat(800),
      'static/search.json': JSON.stringify({ text: 'Résumé'.repeat(10000) }),
      'static/app.js': '/* offline script */'.repeat(30000),
    };
    for (const [file, text] of Object.entries({ ...assets, 'v6.0.0/ru/index.html': 'archive' })) {
      const dest = path.join(site, file);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, text);
    }

    await makePortable([release, out, 'x64']);

    const docs = path.join(out, `OSP_Control_${version}_x64`, 'docs');
    for (const home of ['index.html', 'ru/index.html', 'v6.0.0/ru/index.html']) {
      expect(await readFile(path.join(docs, home))).toEqual(await readFile(path.join(site, home)));
    }
    const packed = path.join(docs, '_packed');
    const index = JSON.parse(await readFile(path.join(packed, 'index.json'), 'utf8'));
    expect(Object.keys(index).sort()).toEqual(Object.keys(assets).sort());
    expect(index['static/app.js'][0]).not.toBe(index['static/search.json'][0]);
    for (const [file, text] of Object.entries(assets)) {
      const [id, offset, size] = index[file];
      const encoded = await readFile(path.join(packed, `${id}.txt`), 'utf8');
      const block = brotliDecompressSync(Buffer.from(encoded, 'base64'));
      expect(block.subarray(offset, offset + size).equals(Buffer.from(text))).toBe(true);
      expect(await exists(path.join(docs, file))).toBe(false);
      expect(await readFile(path.join(site, file), 'utf8')).toBe(text);
    }
  });

  it('names the folder after productName with spaces replaced by underscores', async () => {
    const { release, out } = await workspace();

    await makePortable([release, out, 'x64']);

    expect(conf.productName).toContain(' ');
    expect(await readdir(out)).toEqual([`OSP_Control_${version}_x64`]);
  });

  it('defaults to the host architecture', async () => {
    const { release, out } = await workspace();

    await makePortable([release, out]);

    const expected = archTokens[process.arch] ?? process.arch;
    expect(await readdir(out)).toEqual([`OSP_Control_${version}_${expected}`]);
  });

  it('refreshes files and removes resources dropped from an earlier build', async () => {
    const { release, out } = await workspace();
    const stale = path.join(out, `OSP_Control_${version}_x64`);
    await mkdir(path.join(stale, 'locales'), { recursive: true });
    await mkdir(path.join(stale, 'docs'), { recursive: true });
    await writeFile(path.join(stale, 'notes.txt'), 'stale');
    await writeFile(path.join(stale, 'locales', 'xx.json'), '{}');
    await writeFile(path.join(stale, 'docs', 'old.html'), 'stale');

    await makePortable([release, out, 'x64']);

    expect((await readdir(stale)).sort()).toEqual(['docs', 'locales', exeName].sort());
    expect((await readdir(path.join(stale, 'locales'))).sort()).toEqual(['en.json', 'ru.json']);
    expect(await exists(path.join(stale, 'docs', 'old.html'))).toBe(false);
  });

  it('skips external copies of built-in starters left in an incremental build', async () => {
    const { release, out } = await workspace([
      exeName,
      'starters/node/starter.json',
      'starters/php/starter.json',
      'starters/example-starter/starter.json',
    ]);
    const portableStarters = path.join(out, `OSP_Control_${version}_x64`, 'starters');
    await mkdir(path.join(portableStarters, 'php'), { recursive: true });

    await makePortable([release, out, 'x64']);

    expect(await readdir(portableStarters)).toEqual(['example-starter']);
    expect((await readdir(path.join(release, 'starters'))).sort()).toEqual([
      'example-starter',
      'node',
      'php',
    ]);
  });

  it('warns about missing dictionaries but still assembles the folder', async () => {
    const { release, out } = await workspace([exeName]);

    const { stdout, stderr } = await makePortable([release, out, 'x64']);

    const folder = path.join(out, `OSP_Control_${version}_x64`);
    expect((await readdir(folder)).sort()).toEqual(['docs', exeName].sort());
    expect(stderr).toContain('locales');
    expect(stdout).toContain('portable: ready');
  });

  it('does not ship development settings and preserves preferences in an existing portable copy', async () => {
    const { release, out } = await workspace([
      exeName,
      'locales/en.json',
      'settings.toml',
      'settings.toml.bak',
    ]);
    await makePortable([release, out, 'x64']);
    const folder = path.join(out, `OSP_Control_${version}_x64`);
    expect((await readdir(folder)).sort()).toEqual(['docs', 'locales', exeName].sort());
    await writeFile(path.join(folder, 'settings.toml'), '# user settings\n[interface]\ntheme="light"\n');
    await writeFile(path.join(folder, 'settings.toml.bak'), '# backup');
    await makePortable([release, out, 'x64']);
    expect(await readFile(path.join(folder, 'settings.toml'), 'utf8')).toContain('# user settings');
    expect(await readFile(path.join(folder, 'settings.toml.bak'), 'utf8')).toBe('# backup');
  });

  it('fails without assembling anything when the executable was not built', async () => {
    const { release, out } = await workspace(['locales/en.json']);

    const error = await failure([release, out, 'x64']);

    expect(error.code).toBe(1);
    expect(error.stderr).toContain('tauri build');
    expect(await exists(out)).toBe(false);
  });

  it('rejects an incomplete documentation build before publishing', async () => {
    const { root, release, out } = await workspace();
    await rm(path.join(root, 'site', 'ru', 'index.html'));

    const error = await failure([release, out, 'x64']);

    expect(error.stderr).toContain('ru');
    expect(await readdir(out)).toEqual([]);
  });

  it('refuses an arch that would escape the output folder', async () => {
    const { root, release, out } = await workspace();

    const error = await failure([release, out, '..\\..\\evil']);

    expect(error.code).toBe(1);
    expect(error.stderr).toContain('unsupported arch');
    expect((await readdir(root)).sort()).toEqual(['release', 'site']);
  });

  for (const workingDirectory of ['', 'locales']) {
    it.runIf(process.platform === 'win32')(
      `rebuilds while a process uses ${workingDirectory || 'the portable root'} as its current directory`,
      async () => {
        const { release, out } = await workspace();
        const folder = path.join(out, `OSP_Control_${version}_x64`);
        await mkdir(path.join(folder, 'locales'), { recursive: true });
        await writeFile(path.join(folder, exeName), 'old executable');
        await writeFile(path.join(folder, 'locales', 'xx.json'), '{}');
        await withHeldDirectory(path.join(folder, workingDirectory), async () => {
          const { stdout } = await makePortable([release, out, 'x64']);
          expect(stdout).toContain('portable: ready');
          expect(await readFile(path.join(folder, exeName), 'utf8')).toBe(`stub:${exeName}`);
          expect((await readdir(path.join(folder, 'locales'))).sort()).toEqual(['en.json', 'ru.json']);
          expect(await readdir(out)).toEqual([path.basename(folder)]);
        });
      },
    );
  }

  it.runIf(process.platform === 'win32')(
    'reports a persistently locked executable and leaves the earlier build intact',
    async () => {
      const { release, out } = await workspace();
      const folder = path.join(out, `OSP_Control_${version}_x64`);
      await mkdir(path.join(folder, 'locales'), { recursive: true });
      const executable = path.join(folder, exeName);
      await copyFile(process.execPath, executable);
      const previousSize = (await stat(executable)).size;
      await writeFile(path.join(folder, 'locales', 'ru.json'), 'previous dictionary');
      await withHeldDirectory(
        folder,
        async () => {
          const error = await failure([release, out, 'x64']);
          expect(error.code).toBe(1);
          expect(error.stderr).toContain('Close the portable application');
          expect(error.stderr).toContain(path.join(release, exeName));
          expect((await stat(executable)).size).toBe(previousSize);
          expect(await readFile(path.join(folder, 'locales', 'ru.json'), 'utf8')).toBe('previous dictionary');
          expect(await readdir(out)).toEqual([path.basename(folder)]);
        },
        executable,
      );
    },
    15000,
  );

  it.runIf(process.platform === 'win32')(
    'retries an executable lock released during packaging',
    async () => {
      const { release, out } = await workspace();
      const folder = path.join(out, `OSP_Control_${version}_x64`);
      await mkdir(folder, { recursive: true });
      const executable = path.join(folder, exeName);
      await copyFile(process.execPath, executable);
      await withHeldDirectory(
        folder,
        async (unlock) => {
          const timer = setTimeout(() => void unlock(), 400);
          try {
            const { stdout } = await makePortable([release, out, 'x64']);
            expect(stdout).toContain('portable: ready');
            expect(await readFile(executable, 'utf8')).toBe(`stub:${exeName}`);
          } finally {
            clearTimeout(timer);
          }
        },
        executable,
      );
    },
    15000,
  );

  it('fails on unreadable locale sources without modifying an earlier distribution', async () => {
    const { release, out } = await workspace([exeName, 'locales']);
    const folder = path.join(out, `OSP_Control_${version}_x64`);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, exeName), 'previous executable');
    const error = await failure([release, out, 'x64']);
    expect(error.code).toBe(1);
    expect(error.stderr).toContain('cannot assemble');
    expect(await readFile(path.join(folder, exeName), 'utf8')).toBe('previous executable');
    expect(await readdir(out)).toEqual([path.basename(folder)]);
  });

  it('refuses to assemble over the release directory itself', async () => {
    const { root, release } = await workspace();
    const folderName = `OSP_Control_${version}_x64`;
    const nestedRelease = path.join(root, folderName);
    await mkdir(nestedRelease, { recursive: true });
    await copyFile(path.join(release, exeName), path.join(nestedRelease, exeName));
    const error = await failure([nestedRelease, root, 'x64']);
    expect(error.stderr).toContain('overlaps portable output');
    expect(await readFile(path.join(nestedRelease, exeName), 'utf8')).toBe(`stub:${exeName}`);
  });
});
