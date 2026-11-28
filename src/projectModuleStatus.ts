import type { ProjectModuleStatuses } from './ospanel';

export function preferRunningModules(engines: string[], statuses?: ProjectModuleStatuses): string[] {
  const running = engines.filter((engine) => statuses?.[engine] === 'running');
  return running.length ? running : engines;
}

export function modulesNeedingStart(
  statuses: ProjectModuleStatuses | undefined,
  engines: string[],
): string[] {
  return engines.filter((engine) => statuses?.[engine] === 'stopped' || statuses?.[engine] === 'warning');
}
