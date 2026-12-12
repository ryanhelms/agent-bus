import type { JSX } from 'preact';

export interface SelectOption<TValue extends string = string> {
  readonly value: TValue;
  readonly label: string;
}

export interface SelectProps<TValue extends string = string>
  extends Omit<JSX.HTMLAttributes<HTMLSelectElement>, 'value'> {
  readonly value: TValue;
  readonly options: readonly SelectOption<TValue>[];
  readonly invalid?: boolean;
  readonly disabled?: boolean;
  readonly onValueChange: (next: TValue) => void;
}

export function Select<TValue extends string = string>({
  value,
  options,
  invalid = false,
  disabled = false,
  className,
  onValueChange,
  ...rest
}: SelectProps<TValue>) {
  return (
    <select
      {...rest}
      value={value}
      disabled={disabled}
      aria-invalid={invalid ? 'true' : undefined}
      className={className ? `input sm ${className}` : 'input sm'}
      onChange={(e) => onValueChange(e.currentTarget.value as TValue)}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}
