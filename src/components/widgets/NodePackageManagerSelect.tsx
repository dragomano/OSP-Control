import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import {
  NODE_PACKAGE_MANAGERS,
  type NodePackageManager,
  nodePackageManagerNames,
} from '../../nodePackageManagers';
import { getNodePackageManagers } from '../../ospanel';
import { PROJECT_ENGINES_UPDATED_EVENT } from '../../projectWorkspace';
import { HIDDEN_NODE_PACKAGE_MANAGERS_KEY, settingsStorage } from '../../settingsStorage';
import { Select } from '../ui';

const VISIBILITY_EVENT = 'osp-node-package-manager-visibility';

function hiddenManagers(): NodePackageManager[] {
  try {
    const values: unknown = JSON.parse(settingsStorage.getItem(HIDDEN_NODE_PACKAGE_MANAGERS_KEY) ?? '[]');
    return Array.isArray(values) ? NODE_PACKAGE_MANAGERS.filter((manager) => values.includes(manager)) : [];
  } catch {
    return [];
  }
}

export function toggleNodePackageManager(manager: NodePackageManager, visible: boolean) {
  const hidden = hiddenManagers().filter((item) => item !== manager);
  if (!visible) hidden.push(manager);
  settingsStorage.setItem(HIDDEN_NODE_PACKAGE_MANAGERS_KEY, JSON.stringify(hidden));
  window.dispatchEvent(new Event(VISIBILITY_EVENT));
}

export function useHiddenNodePackageManagers() {
  const [hidden, setHidden] = useState(hiddenManagers);
  useEffect(() => {
    const visibility = () => setHidden(hiddenManagers());
    window.addEventListener(VISIBILITY_EVENT, visibility);
    return () => window.removeEventListener(VISIBILITY_EVENT, visibility);
  }, []);
  return hidden;
}

export function useNodePackageManagers(enabled = true, nodeEngine?: string) {
  const [scan, setScan] = useState<{
    engine?: string;
    installed: NodePackageManager[];
    status: 'ready' | 'error';
  }>();
  const installed = scan?.engine === nodeEngine ? (scan?.installed ?? []) : [];
  const status = scan?.engine === nodeEngine ? (scan?.status ?? 'loading') : 'loading';
  const hidden = useHiddenNodePackageManagers();
  useEffect(() => {
    if (!enabled) return;
    let revision = 0;
    const update = () => {
      const current = ++revision;
      void Promise.resolve()
        .then(() => getNodePackageManagers(nodeEngine))
        .then((managers) => {
          if (current !== revision) return;
          setScan({ engine: nodeEngine, installed: managers, status: 'ready' });
        })
        .catch(() => {
          if (current === revision) setScan({ engine: nodeEngine, installed: [], status: 'error' });
        });
    };
    update();
    window.addEventListener('focus', update);
    window.addEventListener(PROJECT_ENGINES_UPDATED_EVENT, update);
    return () => {
      revision++;
      window.removeEventListener('focus', update);
      window.removeEventListener(PROJECT_ENGINES_UPDATED_EVENT, update);
    };
  }, [enabled, nodeEngine]);
  return { installed, selectable: installed.filter((manager) => !hidden.includes(manager)), status };
}

export function NodePackageManagerSelect({
  available,
  value,
  disabled,
  emptyLabel,
  required = false,
  onChange,
}: {
  available: NodePackageManager[];
  value?: NodePackageManager | null;
  disabled?: boolean;
  emptyLabel?: string;
  required?: boolean;
  onChange: (manager: NodePackageManager | null) => void;
}) {
  const { t } = useI18n();
  return (
    <Select
      aria-label={t('nodeManager.label')}
      value={value ?? ''}
      disabled={disabled}
      required={required}
      onChange={(event) => {
        const selected = available.find((manager) => manager === event.target.value);
        onChange(selected ?? null);
      }}
    >
      {(!required || !value) && (
        <option value="" disabled={required}>
          {emptyLabel ?? t('nodeManager.unselected')}
        </option>
      )}
      {value && !available.includes(value) && (
        <option value={value} disabled>
          {t('nodeManager.savedUnavailable', { manager: nodePackageManagerNames[value] })}
        </option>
      )}
      {available.map((manager) => (
        <option key={manager} value={manager}>
          {nodePackageManagerNames[manager]}
        </option>
      ))}
    </Select>
  );
}
