export const demoNodeReleases = [
  { branch: '26', available: '26.13.1' },
  { branch: '24', available: '24.22.3' },
  { branch: '22', available: '22.23.5' },
] as const;

export type NodeBranch = (typeof demoNodeReleases)[number]['branch'];
type NodeVersions = {
  installed: Partial<Record<NodeBranch, string>>;
  primaryBranch: NodeBranch | null;
};

let versions: NodeVersions = {
  installed: { 24: '24.22.2', 22: '22.23.5' },
  primaryBranch: '24',
};

export const getDemoNodeVersions = () => versions;

export function updateDemoNodeVersions(update: (current: NodeVersions) => NodeVersions) {
  versions = update(versions);
}
