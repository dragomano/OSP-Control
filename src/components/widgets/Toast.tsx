import { ShieldCheck, X } from 'lucide-react';
import { useLayoutEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import type { ToastAction } from '../shared';
import { Button, PathText } from '../ui';

const TOAST_DURATION_MS = 8_000;

export type ToastNotification = { message: string; action?: ToastAction };

export function Toast({
  notification,
  onDismiss,
}: {
  notification: ToastNotification;
  onDismiss: (notification: ToastNotification) => void;
}) {
  const { t } = useI18n();
  const { message, action } = notification;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const interacting = hovered || focused;

  useLayoutEffect(() => {
    if (action || interacting) return;
    const timer = window.setTimeout(() => onDismiss(notification), TOAST_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [action, interacting, notification, onDismiss]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: The wrapper only tracks hover and focus for auto-dismissal.
    <div
      className="toast"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <ShieldCheck size={17} />
      <span>
        <PathText text={message} />
      </span>
      {action && (
        <Button
          variant="ghost"
          type="button"
          className="toast-action"
          onClick={() => {
            onDismiss(notification);
            action.run();
          }}
        >
          {action.label}
        </Button>
      )}
      <Button
        variant="ghost"
        type="button"
        onClick={() => onDismiss(notification)}
        aria-label={t('common.close')}
      >
        <X size={14} />
      </Button>
    </div>
  );
}
