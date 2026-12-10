import { Count } from '../atoms/Count';

export interface RailItemProps {
  readonly label: string;
  readonly count?: number;
  readonly countTone?: 'neutral' | 'warn' | 'bad';
  readonly active?: boolean;
  readonly onClick: () => void;
}

export function RailItem({ label, count, countTone = 'neutral', active = false, onClick }: RailItemProps) {
  const showCount = typeof count === 'number' && count > 0;
  return (
    <button
      type="button"
      className="rail-item"
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      <span className="rail-item__label">{label}</span>
      {showCount ? <Count value={count!} label={`${count} items in ${label}`} tone={countTone} /> : null}
    </button>
  );
}
