import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const directory = new URL('../src-tauri/resources/locales/', import.meta.url);

function sorted(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted(value[key])]),
  );
}

for (const name of readdirSync(directory)
  .filter((name) => name.endsWith('.json'))
  .sort()) {
  const path = new URL(name, directory);
  const text = readFileSync(path, 'utf8');
  const original = JSON.parse(text.replace(/^\uFEFF/, ''));
  const ordered = sorted(original);
  assert.deepStrictEqual(ordered, original, `${name}: sorting must preserve translations`);
  const output = `${JSON.stringify(ordered, null, 2)}\n`;
  if (text !== output) writeFileSync(path, output);
  console.log(`${name}: ${Object.keys(ordered).length} keys sorted`);
}
