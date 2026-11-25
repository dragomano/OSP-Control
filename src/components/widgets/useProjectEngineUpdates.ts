import { useEffect } from 'react';
import {
  type GlobalProjectEngines,
  getGlobalProjectEngines,
  getProjectModuleOptions,
  type ProjectModuleOptions,
} from '../../ospanel';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../../projectWorkspace';

export function useProjectEngineUpdates(
  setOptions: (options: ProjectModuleOptions) => void,
  setGlobals: (globals: GlobalProjectEngines) => void,
) {
  useEffect(() => {
    let revision = 0;
    // The workspace can stay mounted while the default version changes on another page.
    const refresh = () => {
      const current = ++revision;
      void Promise.all([getProjectModuleOptions(), getGlobalProjectEngines()])
        .then(([options, globals]) => {
          if (current !== revision) return;
          setOptions(options);
          setGlobals(globals);
        })
        .catch(() => {});
    };
    window.addEventListener(PROJECT_ENGINES_UPDATED_EVENT, refresh);
    return () => {
      revision++;
      window.removeEventListener(PROJECT_ENGINES_UPDATED_EVENT, refresh);
    };
  }, [setOptions, setGlobals]);
}
