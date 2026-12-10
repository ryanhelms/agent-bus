import type { JSX } from 'preact';
import { Button, type ButtonSize, type ButtonVariant } from './Button';
import { Icon, type IconName } from './Icon';

export interface IconButtonProps extends Omit<JSX.HTMLAttributes<HTMLButtonElement>, 'size' | 'aria-label'> {
  readonly icon: IconName;
  readonly label: string;
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly disabled?: boolean;
}

export function IconButton({
  icon,
  label,
  variant = 'quiet',
  size = 'sm',
  disabled = false,
  className,
  ...rest
}: IconButtonProps) {
  return (
    <Button
      {...rest}
      variant={variant}
      size={size}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={className ? `btn--icon ${className}` : 'btn--icon'}
    >
      <Icon name={icon} />
    </Button>
  );
}
