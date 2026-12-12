export interface SegmentOption<TValue extends string> {
  readonly value: TValue;
  readonly label: string;
  /** How many items the choice will show. */
  readonly count?: number;
}

export interface SegmentedControlProps<TValue extends string> {
  readonly label: string;
  readonly value: TValue;
  readonly options: readonly SegmentOption<TValue>[];
  readonly onChange: (value: TValue) => void;
}

/** Two to four joined buttons where exactly one is pressed. */
export function SegmentedControl<TValue extends string>({ label, value, options, onChange }: SegmentedControlProps<TValue>) {
  return (
    <div className="ck-seg" role="group" aria-label={label}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={opt.value === value ? 'true' : 'false'}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
          {typeof opt.count === 'number' ? <b>{opt.count}</b> : null}
        </button>
      ))}
    </div>
  );
}
