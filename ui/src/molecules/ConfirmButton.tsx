import { useState } from 'preact/hooks';
import { Button, type ButtonSize, type ButtonVariant } from '../atoms/Button';

export interface ConfirmButtonProps {
  readonly label: string;
  readonly confirmPrompt: string;
  readonly confirmLabel?: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean;
  readonly loading?: boolean;
  readonly onConfirm: () => void;
}

export function ConfirmButton({
  label,
  confirmPrompt,
  confirmLabel = 'Confirm',
  variant = 'danger',
  size = 'sm',
  disabled = false,
  loading = false,
  onConfirm,
}: ConfirmButtonProps) {
  const [armed, setArmed] = useState(false);

  if (!armed) {
    return (
      <Button
        variant={variant}
        size={size}
        disabled={disabled}
        loading={loading}
        onClick={() => setArmed(true)}
      >
        {label}
      </Button>
    );
  }

  return (
    <span className="confirm-btn">
      <span className="confirm-btn__prompt">{confirmPrompt}</span>
      <Button
        variant={variant}
        size={size}
        loading={loading}
        onClick={() => {
          setArmed(false);
          onConfirm();
        }}
      >
        {confirmLabel}
      </Button>
      <Button variant="quiet" size={size} onClick={() => setArmed(false)}>
        Cancel
      </Button>
    </span>
  );
}
