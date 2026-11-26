import { FolderMinus, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { BACKUP_EXCLUSIONS_KEY, readBackupExclusions, validBackupFolder } from '../../backupExclusions';
import { useI18n } from '../../i18n';
import { settingsStorage } from '../../settingsStorage';
import { Button, Field, Input } from '../ui';
import './backupExclusions.css';

export function BackupExclusions() {
  const { t } = useI18n();
  const [folders, setFolders] = useState<string[]>(() => {
    try {
      return readBackupExclusions();
    } catch {
      return [];
    }
  });
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const update = (next: string[]) => {
    settingsStorage.setItem(BACKUP_EXCLUSIONS_KEY, JSON.stringify(next));
    setFolders(next);
  };
  const add = () => {
    const name = draft.trim();
    if (!validBackupFolder(name)) {
      setError('invalid');
      return;
    }
    if (folders.some((folder) => folder.toLowerCase() === name.toLowerCase())) {
      setError('duplicate');
      return;
    }
    update([...folders, name]);
    setDraft('');
    setError('');
  };
  return (
    <section className="card settings-card backup-exclusions" aria-labelledby="backup-exclusions-title">
      <h3 id="backup-exclusions-title">
        <FolderMinus size={16} aria-hidden="true" />
        {t('backups.exclusions.title')}
      </h3>
      <p id="backup-exclusions-hint">{t('backups.exclusions.hint')}</p>
      {folders.length > 0 ? (
        <ul aria-label={t('backups.exclusions.title')}>
          {folders.map((name) => (
            <li key={name}>
              <code>{name}</code>
              <Button
                variant="ghost"
                square
                type="button"
                aria-label={t('backups.exclusions.remove', { name })}
                onClick={() => {
                  update(folders.filter((folder) => folder !== name));
                  setError('');
                }}
              >
                <X size={14} aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="backup-exclusions-empty" role="status">
          {t('backups.exclusions.empty')}
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <Field htmlFor="backup-exclusion-name">
          {t('backups.exclusions.label')}
          <Input
            id="backup-exclusion-name"
            value={draft}
            placeholder={t('backups.exclusions.placeholder')}
            aria-describedby={`backup-exclusions-hint${error ? ' backup-exclusion-error' : ''}`}
            aria-invalid={!!error}
            maxLength={255}
            onChange={(event) => {
              setDraft(event.target.value);
              setError('');
            }}
          />
        </Field>
        <Button type="submit" disabled={!draft.trim()}>
          <Plus size={15} aria-hidden="true" />
          {t('backups.exclusions.add')}
        </Button>
      </form>
      {error && (
        <p id="backup-exclusion-error" role="alert">
          {t(`backups.exclusions.${error}`)}
        </p>
      )}
    </section>
  );
}
