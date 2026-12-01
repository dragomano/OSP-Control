import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const manifest = fileURLToPath(new URL('../src-tauri/Cargo.toml', import.meta.url));
const { packages, resolve } = JSON.parse(
  execFileSync(
    'cargo',
    [
      'metadata',
      '--format-version',
      '1',
      '--locked',
      '--manifest-path',
      manifest,
      '--filter-platform',
      'x86_64-pc-windows-msvc',
    ],
    { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] },
  ),
);
const directDependencies = new Set(resolve.nodes.find(({ id }) => id === resolve.root).dependencies);
const directCrates = packages.filter(({ id }) => directDependencies.has(id));
const { dependencies, devDependencies, optionalDependencies } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);
const npmPackages = Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies }).sort();
const pairs = [
  {
    crate: 'tauri',
    npmPackage: '@tauri-apps/api',
    rustVersion: directCrates.find(({ name }) => name === 'tauri')?.version,
  },
];

// Tauri's scoped and unscoped package names share the plugin identifier with its crate.
for (const npmPackage of npmPackages) {
  const match = /^(?:@[^/]+\/plugin-([a-z0-9-]+)|tauri-plugin-([a-z0-9-]+)-api)$/.exec(npmPackage);
  const pluginName = match?.[1] ?? match?.[2];
  if (!pluginName) continue;

  for (const { name, version } of directCrates.filter(({ name }) => name === `tauri-plugin-${pluginName}`)) {
    pairs.push({ crate: name, npmPackage, rustVersion: version });
  }
}

for (const { crate, npmPackage, rustVersion } of pairs) {
  const npmManifest = new URL(`../node_modules/${npmPackage}/package.json`, import.meta.url);
  const { version: npmVersion } = JSON.parse(readFileSync(npmManifest, 'utf8'));
  if (!rustVersion || !npmVersion) {
    throw new Error(`Could not resolve the versions for ${crate} and ${npmPackage}.`);
  }

  // Tauri allows different API patches, while plugin versions must match exactly.
  const isApi = crate === 'tauri';
  const compatible = isApi
    ? rustVersion.split('.', 2).join('.') === npmVersion.split('.', 2).join('.')
    : rustVersion === npmVersion;
  const versions = `Cargo ${crate} ${rustVersion} / npm ${npmPackage} ${npmVersion}`;

  if (compatible) {
    console.log(versions);
  } else {
    const requirement = isApi ? 'the same major and minor version' : 'the same exact version';
    console.error(`Tauri version mismatch: ${versions}. Use ${requirement}.`);
    process.exitCode = 1;
  }
}
