import { IconButton } from '../atoms/IconButton';
import type { ToastTone } from '../domain/types';

export interface ToastView {
  readonly id: number;
  readonly tone: ToastTone;
  readonly text: string;
}

export interface ToastStackProps {
  readonly toasts: readonly ToastView[];
  readonly onDismiss: (id: number) => void;
}

/**
 * Messages from the page: the result of an action, wherever it was started.
 * Errors stay longer and are announced assertively.
 */
export function ToastStack({ toasts, onDismiss }: ToastStackProps) {
  const errors = toasts.filter((t) => t.tone === 'error');
  const infos = toasts.filter((t) => t.tone !== 'error');
  const item = (t: ToastView) => (
    <div key={t.id} className="ck-toast" data-tone={t.tone}>
      <p>{t.text}</p>
      <IconButton icon="close" label="Dismiss message" quiet onClick={() => onDismiss(t.id)} />
    </div>
  );
  return (
    <div className="ck-dock">
      <div className="ck-toasts" role="status" aria-live="polite">
        {infos.map(item)}
      </div>
      <div className="ck-toasts" role="alert" aria-live="assertive">
        {errors.map(item)}
      </div>
    </div>
  );
}
