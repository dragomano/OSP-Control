import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const revisionPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const stagingPrefix = '.checkout-';

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: 'pipe',
    timeout: 60_000,
  }).trim();
}

function revisionAt(checkout) {
  const [revision, modifiedAt] = git([
    '--git-dir',
    path.join(checkout, '.git'),
    'show',
    '--no-patch',
    '--format=%H%x09%cI',
    'HEAD',
  ]).split('\t');
  if (!revisionPattern.test(revision) || Number.isNaN(Date.parse(modifiedAt))) {
    throw new Error('Invalid Git revision metadata in the OSPanel wiki checkout');
  }
  return { revision, modifiedAt };
}

function missingFiles(checkout, files) {
  return files.filter((file) => {
    const stat = fs.lstatSync(path.join(checkout, file), { throwIfNoEntry: false });
    return !stat?.isFile() || stat.size === 0;
  });
}

export function wikiSource(repository, cacheDirectory, files) {
  // ls-remote returns the exact wiki revision without transferring any source files.
  const head = git(['ls-remote', '--exit-code', '--', repository, 'HEAD']);
  const headLine = head.split(/\r?\n/).find((line) => line.endsWith('\tHEAD'));
  const revision = headLine?.split('\t')[0];
  if (!revision || !revisionPattern.test(revision)) throw new Error('Invalid OSPanel wiki HEAD');

  fs.mkdirSync(cacheDirectory, { recursive: true });
  const cache = fs.realpathSync(cacheDirectory);
  for (const entry of fs.readdirSync(cache, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${revision}-`)) continue;
    const checkout = path.join(cache, entry.name);
    if (missingFiles(checkout, files).length) continue;
    try {
      const cached = revisionAt(checkout);
      if (cached.revision === revision) {
        console.log(`Using cached OSPanel wiki ${revision.slice(0, 12)} (${cached.modifiedAt})`);
        return checkout;
      }
    } catch {
      // A damaged checkout is replaced with a fresh snapshot.
    }
  }

  const staging = fs.mkdtempSync(path.join(cache, stagingPrefix));
  try {
    git(['clone', '--quiet', '--depth=1', '--no-tags', '--', repository, staging]);
    const missing = missingFiles(staging, files);
    if (missing.length) throw new Error(`OSPanel wiki is missing required pages: ${missing.join(', ')}`);

    // HEAD can move between the check and clone. Publish under the revision we actually downloaded.
    const downloaded = revisionAt(staging);
    const snapshot = path.join(
      cache,
      `${downloaded.revision}-${path.basename(staging).slice(stagingPrefix.length)}`,
    );
    fs.renameSync(staging, snapshot);
    console.log(`Downloaded OSPanel wiki ${downloaded.revision.slice(0, 12)} (${downloaded.modifiedAt})`);
    return snapshot;
  } finally {
    // Only our unpublished staging directory may be removed after a failed clone.
    if (fs.existsSync(staging) && path.dirname(fs.realpathSync(staging)) === cache) {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
}
