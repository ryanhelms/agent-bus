import { Count } from '../atoms/Count';
import { middleTruncate } from '../domain/selectors';

export interface RailItemProps {
  readonly label: string;
  readonly truncate?: number;
  readonly count?: number;
  readonly countTone?: 'neutral' | 'warn' | 'bad';
  readonly active?: boolean;
  readonly onClick: () => void;
}

export function RailItem({ label, truncate, count, countTone = 'neutral', active = false, onClick }: RailItemProps) {
  const showCount = typeof count === 'number' && count > 0;
  const display = truncate && label.length > truncate ? middleTruncate(label, truncate) : label;
  return (
    <button
      type="button"
      className="rail-item"
      aria-current={active ? 'page' : undefined}
      title={display !== label ? label : undefined}
      onClick={onClick}
    >
      <span className="rail-item__label">{display}</span>
      {showCount ? <Count value={count!} label={`${count} items in ${label}`} tone={countTone} /> : null}
    </button>
  );
}
