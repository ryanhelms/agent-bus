import { useEffect, useRef, useState } from 'preact/hooks';
import { Button, type ButtonSize, type ButtonVariant } from '../atoms/Button';

export interface InlineConfirmProps {
  readonly label: string;
  /** The question names the thing: "Restart audit-tap?" */
  readonly prompt: string;
  /** The confirming button repeats the verb: "Restart", "Resume all". */
  readonly confirmLabel: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly onConfirm: () => void;
}

/**
 * A button that asks its question in the same place before an action that changes a
 * running bus. Opening moves focus to the confirming button; closing (Confirm, Cancel
 * or Escape) puts focus back on the button that opened it.
 */
export function InlineConfirm({
  label,
  prompt,
  confirmLabel,
  variant = 'default',
  size = 'sm',
  disabled = false,
  loading = false,
  onConfirm,
}: InlineConfirmProps) {
  const [armed, setArmed] = useState(false);
  const openerRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef(false);

  useEffect(() => {
    if (armed) {
      confirmRef.current?.focus();
    } else if (restoreRef.current) {
      restoreRef.current = false;
      openerRef.current?.focus();
    }
  }, [armed]);

  const close = (): void => {
    restoreRef.current = true;
    setArmed(false);
  };

  if (!armed) {
    return (
      <span className="ck-confirm">
        <Button
          buttonRef={openerRef}
          variant={variant}
          size={size}
          disabled={disabled}
          loading={loading}
          onClick={() => setArmed(true)}
        >
          {label}
        </Button>
      </span>
    );
  }

  return (
    <span
      className="ck-confirm ck-confirm-q"
      role="group"
      aria-label={prompt}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      <span>{prompt}</span>
      <Button
        buttonRef={confirmRef}
        variant="primary"
        size={size}
        loading={loading}
        onClick={() => {
          close();
          onConfirm();
        }}
      >
        {confirmLabel}
      </Button>
      <Button size={size} onClick={close}>
        Cancel
      </Button>
    </span>
  );
}
