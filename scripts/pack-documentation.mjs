import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, constants } from 'node:zlib';

// Older updaters accept static web files only and require both home pages.
// Version home pages also let the native reader discover the installed guides.
const homePage = /^(?:v\d+\.\d+\.\d+\/)?(?:ru\/)?index\.html$/;
const blockSize = 512 * 1024;
// Match the read limits in documentation.rs. Larger assets remain ordinary files.
const maxAsset = 4 * 1024 * 1024;

export async function packDocumentation(source, target) {
  const packed = path.join(target, '_packed');
  const index = Object.create(null);
  const files = [];
  const copy = async (file) => {
    const dest = path.join(target, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(path.join(source, file), dest);
  };
  for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
    const file = path.relative(source, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/');
    if (file.toLowerCase() === '_packed' || !(entry.isDirectory() || entry.isFile())) {
      throw new Error(`unsupported documentation entry: ${file}`);
    }
    if (entry.isDirectory()) continue;
    if (homePage.test(file) || !/\.(html|js|css|json)$/.test(file)) {
      await copy(file);
      continue;
    }
    // Keep revisions of the same page together to share repeated markup.
    files.push({ file, key: file.replace(/^v[\d.]+\//, '') });
  }
  files.sort((a, b) => a.key.localeCompare(b.key, 'en') || a.file.localeCompare(b.file, 'en'));

  let block = 0;
  let pending = [];
  let length = 0;
  const flush = async () => {
    if (!pending.length) return;
    const data = Buffer.concat(pending.map(({ bytes }) => bytes));
    const text = brotliCompressSync(data, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
    }).toString('base64');
    if (text.length >= data.length) {
      for (const { file } of pending) await copy(file);
    } else {
      if (block === 0) await mkdir(packed, { recursive: true });
      await writeFile(path.join(packed, `${block}.txt`), text);
      for (const { file, start, bytes } of pending) index[file] = [block, start, bytes.length];
      block++;
    }
    pending = [];
    length = 0;
  };
  for (const { file } of files) {
    if ((await stat(path.join(source, file))).size > maxAsset) {
      await copy(file);
      continue;
    }
    const bytes = await readFile(path.join(source, file));
    if (length + bytes.length > blockSize) await flush();
    pending.push({ file, start: length, bytes });
    length += bytes.length;
  }
  await flush();
  if (!block) return;
  const manifest = JSON.stringify(index);
  if (Buffer.byteLength(manifest) > 1024 * 1024) throw new Error('documentation index exceeds 1 MiB');
  await writeFile(path.join(packed, 'index.json'), manifest);
}
