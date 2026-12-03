export const NODE_PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun', 'deno'] as const;
export type NodePackageManager = (typeof NODE_PACKAGE_MANAGERS)[number];

export const nodePackageManagerNames: Record<NodePackageManager, string> = {
  npm: 'npm',
  pnpm: 'pnpm',
  yarn: 'Yarn',
  bun: 'Bun',
  deno: 'Deno',
};

export function nodePackageManagerScript(
  manager: NodePackageManager,
  script: string,
  engine: string,
): string {
  if (manager === 'deno') {
    return Number(engine.match(/^Node-(\d+)\./)?.[1]) >= 22 ? `node --run ${script}` : `deno task ${script}`;
  }
  return `${manager} run ${script}`;
}
