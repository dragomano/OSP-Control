import type { OsPanelProject } from './ospanel';

export type SavedProjectEdits = {
  added: [string, OsPanelProject][];
  deleted: string[];
  ssl: [string, boolean][];
};

export function projectEdits(saved?: SavedProjectEdits) {
  return { added: new Map(saved?.added), deleted: new Set(saved?.deleted), ssl: new Map(saved?.ssl) };
}

export function mergePanelProjects(
  projects: OsPanelProject[],
  { added, deleted, ssl }: ReturnType<typeof projectEdits>,
) {
  // The panel rescans its projects on restart. Drop optimistic edits as soon as
  // the panel starts reporting them itself.
  const known = new Set(projects.map((project) => project.domain.toLowerCase()));
  for (const domain of added.keys()) {
    if (known.has(domain)) added.delete(domain);
  }
  for (const domain of deleted) {
    if (!known.has(domain)) deleted.delete(domain);
  }
  const merged = [
    ...projects.filter((project) => !deleted.has(project.domain.toLowerCase())),
    ...added.values(),
  ];
  for (const project of merged) {
    const key = project.domain.toLowerCase();
    const pending = ssl.get(key);
    if (pending === undefined) continue;
    if (project.ssl === pending) ssl.delete(key);
    else {
      project.ssl = pending;
      project.tls = pending ? 'on' : 'off';
    }
  }
  return merged.sort((a, b) => a.domain.toLowerCase().localeCompare(b.domain.toLowerCase()));
}
