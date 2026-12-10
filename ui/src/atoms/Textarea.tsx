import type { JSX } from 'preact';

export interface TextareaProps extends JSX.HTMLAttributes<HTMLTextAreaElement> {
  readonly value: string;
  readonly invalid?: boolean;
  readonly disabled?: boolean;
  readonly rows?: number;
  readonly placeholder?: string;
  readonly onValueChange: (next: string) => void;
}

export function Textarea({
  value,
  invalid = false,
  disabled = false,
  rows = 3,
  className,
  onValueChange,
  ...rest
}: TextareaProps) {
  return (
    <textarea
      {...rest}
      rows={rows}
      value={value}
      disabled={disabled}
      aria-invalid={invalid ? 'true' : undefined}
      className={className ? `textarea ${className}` : 'textarea'}
      onInput={(e) => onValueChange(e.currentTarget.value)}
    />
  );
}
