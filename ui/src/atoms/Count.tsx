export interface CountProps {
  readonly value: number;
  readonly label: string;
  readonly tone?: 'neutral' | 'warn' | 'bad';
}

export function Count({ value, label, tone = 'neutral' }: CountProps) {
  const cls = tone === 'neutral' ? 'count' : `count count--${tone}`;
  return (
    <span className={cls} aria-label={label}>
      {value}
    </span>
  );
}
