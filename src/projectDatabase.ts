import type { StarterDatabase } from './projectTemplates';

export function suggestedDatabaseName(domain: string): string {
  const name = domain.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  return `${/^[0-9]/.test(name) ? 'db_' : ''}${name}`.slice(0, 63);
}
export function validDatabaseName(name: string): boolean {
  return /^[a-z_][a-z0-9_]{0,62}$/i.test(name);
}

export function defaultDatabaseUser(engine: string): string {
  return /^postgresql(?:-|$)/i.test(engine) ? 'postgres' : 'root';
}

// Database families allowed per template; starters declare them in starter.json.
const FAMILY_PREFIXES: [string, string][] = [
  ['mysql', 'MySQL-'],
  ['mariadb', 'MariaDB-'],
  ['postgresql', 'PostgreSQL-'],
];

export function projectDatabaseEngines(database: StarterDatabase | undefined, engines: string[]): string[] {
  const families = database?.engines ?? [];
  return engines.filter((engine) =>
    FAMILY_PREFIXES.some(([family, prefix]) => engine.startsWith(prefix) && families.includes(family)),
  );
}
