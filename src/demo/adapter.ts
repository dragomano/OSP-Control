// Reuse the real browser adapter with synthetic backup and update records for UI review.
export * from '../ospanel';
export { requestAppConfirm as askConfirm } from '../ospanel';

import {
  type AppUpdate,
  type BackupEntry,
  type BackupKind,
  discoverOsPanel as discoverBrowserPanel,
  type ModuleUpdate,
  type OsPanelService,
  refreshService as refreshBrowserService,
} from '../ospanel';
import { demoText } from './runtime';

// Synthetic update data makes the complete release dialog reviewable without network or native writes.
export async function checkAppUpdate(): Promise<AppUpdate> {
  return {
    version: '0.7.1',
    notes: demoText('demo.releaseNotes'),
    publishedAt: '2026-11-17T10:00:00Z',
    size: 18600000,
    url: 'https://downloads.example/OSP_Control_preview.zip',
    sha256: '0'.repeat(64),
  };
}
export async function checkModuleUpdates(): Promise<ModuleUpdate[]> {
  return [
    {
      name: 'Apache',
      installed: '2.4.62',
      available: '2.4.63',
      expected: '2.4.63',
      error: null,
      recovery: false,
    },
    {
      name: 'PHP',
      installed: '8.3.14',
      available: null,
      expected: null,
      error: 'err.phpUnsupported',
      recovery: false,
    },
    ...databaseReleases.map(({ name, installed, available }) => ({
      name,
      installed: databaseServices.get(name)?.version ?? installed,
      available: databaseServices.get(name)?.version === available ? null : available,
      expected: databaseServices.get(name)?.version === available ? null : available,
      error: null,
      recovery: false,
      requiresConfirmation: name === 'PocketBase' && databaseServices.get(name)?.version !== available,
    })),
  ];
}

const databaseReleases = [
  { name: 'MySQL-8.4', installed: '8.4.7', available: '8.4.8', port: ':3306', status: 'running' },
  { name: 'MariaDB-11.4', installed: '11.4.9', available: '11.4.10', port: ':3306', status: 'stopped' },
  { name: 'PostgreSQL-17', installed: '17.7', available: '17.8', port: ':5432', status: 'running' },
  { name: 'MongoDB-8.0', installed: '8.0.17', available: '8.0.38', port: ':27017', status: 'running' },
  { name: 'PocketBase', installed: '0.36.1', available: '0.42.3', port: ':8090', status: 'running' },
] as const;

const databaseServices = new Map<string, OsPanelService>(
  databaseReleases.map(({ name, installed, port, status }) => [
    name,
    {
      name,
      version: installed,
      port,
      status,
      kind: 'database',
      detail: 'svc.detail.database',
      profile: 'default',
    },
  ]),
);

export async function discoverOsPanel() {
  const panel = await discoverBrowserPanel();
  return {
    ...panel,
    services: [...panel.services.filter(({ name }) => name !== 'MySQL'), ...databaseServices.values()],
  };
}

export async function refreshService(name: string, action: 'start' | 'stop' | 'restart') {
  const service = databaseServices.get(name);
  if (!service) return refreshBrowserService(name, action);
  const next: OsPanelService = { ...service, status: action === 'stop' ? 'stopped' : 'running' };
  databaseServices.set(name, next);
  return next;
}

export async function installModuleUpdate(
  name: string,
  expected: string,
  _customPath: string | null,
  confirmedFrom?: string,
) {
  const service = databaseServices.get(name);
  const release = databaseReleases.find((release) => release.name === name && release.available === expected);
  if (!service || !release) throw new Error('err.updateUnsupported');
  if (name === 'PocketBase' && confirmedFrom !== service.version) {
    throw new Error('err.updateConfirmationRequired');
  }
  databaseServices.set(name, { ...service, version: release.available });
  return release.available;
}

let backups: BackupEntry[] = [
  {
    id: 'demo-config.zip',
    kind: 'config',
    subject: null,
    createdAt: 1768471200,
    sizeBytes: 124000,
    files: 8,
  },
  {
    id: 'demo-database.sql',
    kind: 'db',
    subject: 'MySQL-8.4',
    createdAt: 1768471000,
    sizeBytes: 2400000,
    files: 1,
  },
  {
    id: 'demo-project.zip',
    kind: 'project',
    subject: 'my-shop.test',
    createdAt: 1768470800,
    sizeBytes: 18600000,
    files: 64,
  },
  { id: 'demo-menu.dat', kind: 'menu', subject: null, createdAt: 1768470600, sizeBytes: 8200, files: 1 },
];
export async function listBackups(): Promise<BackupEntry[]> {
  return structuredClone(backups);
}
async function addBackup(
  kind: BackupKind,
  subject: string | null = null,
  profile?: string,
): Promise<BackupEntry> {
  const entry = {
    id: `demo-${crypto.randomUUID()}`,
    kind,
    subject,
    profile,
    createdAt: Math.floor(Date.now() / 1000),
    sizeBytes: 24000,
    files: profile ? 6 : 1,
  };
  backups = [entry, ...backups];
  return entry;
}
export const createBackup = () => addBackup('config');
export const createMenuBackup = () => addBackup('menu');
export const createDbBackup = (module: string) =>
  addBackup(
    'db',
    module,
    module === 'PocketBase' || module.startsWith('MongoDB-')
      ? (databaseServices.get(module)?.profile ?? undefined)
      : undefined,
  );
export const createProjectBackup = (domain: string) => addBackup('project', domain);
export async function deleteBackup(id: string) {
  backups = backups.filter((entry) => entry.id !== id);
}

// Restoration remains an in-memory preview, including the automatic safety backup.
export async function restoreBackup() {
  await addBackup('config');
}
export async function restoreMenuBackup() {
  await addBackup('menu');
}
export async function restoreDbBackup(id: string) {
  const backup = backups.find((entry) => entry.id === id && entry.kind === 'db');
  if (!backup) throw new Error('err.invalidBackupId');
  await addBackup('db', backup.subject, backup.profile);
}
export async function restoreProjectBackup() {
  await addBackup('project', 'my-shop.test');
}
