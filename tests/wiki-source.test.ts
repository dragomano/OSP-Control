import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
const wikiModule = pathToFileURL(path.resolve('documentation/scripts/wiki-source.mjs')).href;
const files = ['Home.md', 'Archive/Документация v6.0.0.md'];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const git = (repository: string, ...args: string[]) =>
  execFileSync('git', ['-C', repository, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
    },
    stdio: 'pipe',
  });

const commit = (repository: string, message: string) => {
  git(repository, 'add', '--all');
  git(
    repository,
    '-c',
    'user.name=Example User',
    '-c',
    'user.email=example@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    message,
  );
};

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'wiki-source-'));
  roots.push(root);
  const repository = path.join(root, 'remote');
  const cache = path.join(root, 'cache');
  await mkdir(path.join(repository, 'Archive'), { recursive: true });
  git(repository, 'init', '--quiet', '--initial-branch=main');
  await writeFile(path.join(repository, files[0]), 'First revision');
  await writeFile(path.join(repository, files[1]), 'Archived source');
  commit(repository, 'Publish guide');
  return { repository, cache };
}

function checkout(repository: string, cache: string) {
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `const [module, repository, cache, ...files] = process.argv.slice(1);
const { wikiSource } = await import(module);
console.log(JSON.stringify(wikiSource(repository, cache, files)));`,
      wikiModule,
      pathToFileURL(repository).href,
      cache,
      ...files,
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  );
  const lines = output.trimEnd().split(/\r?\n/);
  const source: string = JSON.parse(lines[lines.length - 1]);
  return { source, output };
}

describe('OSPanel wiki source cache', () => {
  it('downloads on a cold cache and refreshes only when the remote revision changes', async () => {
    const { repository, cache } = await fixture();
    const first = checkout(repository, cache);
    expect(first.output).toContain('Downloaded OSPanel wiki');
    expect(await readFile(path.join(first.source, files[0]), 'utf8')).toBe('First revision');

    const warm = checkout(repository, cache);
    expect(warm.output).toContain('Using cached OSPanel wiki');
    expect(warm.source).toBe(first.source);
    expect(await readdir(cache)).toHaveLength(1);

    await writeFile(path.join(repository, files[0]), 'Updated revision');
    commit(repository, 'Update guide');
    const updated = checkout(repository, cache);
    expect(updated.output).toContain('Downloaded OSPanel wiki');
    expect(updated.output).toMatch(/\(2026-01-01T00:00:00(?:Z|\+00:00)\)/);
    expect(updated.source).not.toBe(first.source);
    expect(await readFile(path.join(updated.source, files[0]), 'utf8')).toBe('Updated revision');
  });

  it('downloads again if an archived source is missing locally', async () => {
    const { repository, cache } = await fixture();
    const first = checkout(repository, cache);
    await rm(path.join(first.source, files[1]));

    const restored = checkout(repository, cache);
    expect(restored.output).toContain('Downloaded OSPanel wiki');
    expect(await readFile(path.join(restored.source, files[1]), 'utf8')).toBe('Archived source');
    expect(checkout(repository, cache).source).toBe(restored.source);
  });

  it('keeps the previous snapshot if the new wiki revision lacks a required page', async () => {
    const { repository, cache } = await fixture();
    const first = checkout(repository, cache);
    await rm(path.join(repository, files[1]));
    commit(repository, 'Remove archived page');

    expect(() => checkout(repository, cache)).toThrow('OSPanel wiki is missing required pages');
    expect(await readdir(cache)).toEqual([path.basename(first.source)]);
    expect(await readFile(path.join(first.source, files[1]), 'utf8')).toBe('Archived source');
  });
});
