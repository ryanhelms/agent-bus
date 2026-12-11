import type { ComponentChildren, JSX, Ref } from 'preact';

export type ButtonVariant = 'default' | 'primary' | 'quiet' | 'danger';
export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends Omit<JSX.HTMLAttributes<HTMLButtonElement>, 'size'> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly type?: 'button' | 'submit' | 'reset';
  readonly children: ComponentChildren;
  /** Function components do not forward `ref`; pass the element ref here. */
  readonly buttonRef?: Ref<HTMLButtonElement>;
}

export function Button({
  variant = 'default',
  size = 'md',
  loading = false,
  disabled = false,
  type = 'button',
  className,
  children,
  buttonRef,
  ...rest
}: ButtonProps) {
  const classes = [
    'btn',
    variant !== 'default' ? variant : '',
    size === 'sm' ? 'sm' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      {...rest}
      {...(buttonRef ? { ref: buttonRef } : {})}
      type={type}
      className={classes}
      disabled={disabled || loading}
      aria-busy={loading ? 'true' : undefined}
    >
      {children}
    </button>
  );
}
