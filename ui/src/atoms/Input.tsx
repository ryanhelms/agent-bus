import type { JSX } from 'preact';

export interface InputProps extends JSX.HTMLAttributes<HTMLInputElement> {
  readonly value: string;
  readonly invalid?: boolean;
  readonly disabled?: boolean;
  readonly type?: string;
  readonly placeholder?: string;
  readonly onValueChange: (next: string) => void;
}

export function Input({
  value,
  invalid = false,
  disabled = false,
  type = 'text',
  className,
  onValueChange,
  ...rest
}: InputProps) {
  return (
    <input
      {...rest}
      type={type}
      value={value}
      disabled={disabled}
      aria-invalid={invalid ? 'true' : undefined}
      className={className ? `input sm ${className}` : 'input sm'}
      onInput={(e) => onValueChange(e.currentTarget.value)}
    />
  );
}
