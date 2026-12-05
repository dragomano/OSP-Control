import { Copy, X } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import type { ModuleConnection } from '../../ospanel';
import { defaultDatabaseUser } from '../../projectDatabase';
import { copyText } from '../shared';
import { Button } from '../ui';
import './moduleConnection.css';

const databaseFormats: ReadonlyMap<string, { driver: string; scheme: string }> = new Map([
  ['mysql', { driver: 'mysql', scheme: 'mysql' }],
  ['mariadb', { driver: 'mariadb', scheme: 'mysql' }],
  ['postgresql', { driver: 'pgsql', scheme: 'postgresql' }],
]);

function connectionFormats(name: string, { host, port }: ModuleConnection) {
  const [family] = name.toLowerCase().split('-', 1);
  const address = `${host}:${port}`;
  const database = databaseFormats.get(family);
  if (database) {
    const env = [
      `DB_CONNECTION=${database.driver}`,
      `DB_HOST=${host}`,
      `DB_PORT=${port}`,
      `DB_USERNAME=${defaultDatabaseUser(name)}`,
      'DB_PASSWORD=',
    ];
    return {
      address: `${database.scheme}://${address}`,
      env: env.join('\n'),
    };
  }
  switch (family) {
    case 'mailpit':
    case 'smtp4dev':
      return { address: `smtp://${address}`, env: `MAIL_MAILER=smtp\nMAIL_HOST=${host}\nMAIL_PORT=${port}` };
    case 'redis':
      return { address: `redis://${address}`, env: `REDIS_HOST=${host}\nREDIS_PORT=${port}` };
    case 'memcached':
      return { address, env: `MEMCACHED_HOST=${host}\nMEMCACHED_PORT=${port}` };
    case 'mongodb':
      return { address: `mongodb://${address}` };
    default:
      return { address };
  }
}

export function ModuleConnectionAction({ name, endpoint }: { name: string; endpoint: ModuleConnection }) {
  const { t } = useI18n();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState('');
  const { address, env } = connectionFormats(name, endpoint);
  const title = t('services.connectionTitle', { name });
  const blocks = [{ label: 'label.address', copy: 'services.copyAddress', value: address }];
  if (env) blocks.unshift({ label: 'services.env', copy: 'services.copyEnv', value: env });

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        square
        className="icon-button small"
        aria-haspopup="dialog"
        aria-label={title}
        title={t('services.connection')}
        onClick={() => dialog.current?.showModal()}
      >
        <Copy size={15} aria-hidden="true" />
      </Button>
      <dialog
        ref={dialog}
        className="modal-window module-connection-dialog"
        aria-labelledby={titleId}
        onClose={() => setStatus('')}
      >
        <div className="modal-head">
          <h2 className="modal-title" id={titleId}>
            {title}
          </h2>
          <Button
            type="button"
            variant="ghost"
            square
            className="icon-button small"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={() => dialog.current?.close()}
          >
            <X size={16} aria-hidden="true" />
          </Button>
        </div>
        <div className="modal-body">
          {blocks.map(({ label, copy, value }) => (
            <div key={label} className="module-connection-block">
              <h3>{t(label)}</h3>
              <div className="module-connection-value">
                <pre>{value}</pre>
                <Button
                  type="button"
                  variant="ghost"
                  square
                  className="icon-button small"
                  aria-label={t(copy)}
                  title={t(copy)}
                  onClick={() => void copyText(t, value, label, setStatus)}
                >
                  <Copy size={15} aria-hidden="true" />
                </Button>
              </div>
            </div>
          ))}
        </div>
        <p className="modal-hint" role="status">
          {status}
        </p>
      </dialog>
    </>
  );
}
