import { middleTruncate } from '../domain/selectors';

export interface MonoProps {
  readonly value: string;
  readonly truncate?: number;
  readonly ellipsis?: boolean;
  readonly className?: string;
}

export function Mono({ value, truncate, ellipsis = false, className }: MonoProps) {
  const display = truncate && truncate > 0 ? middleTruncate(value, truncate) : value;
  const cls = ['mono', ellipsis ? 'mono--ellipsis' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <code className={cls} title={ellipsis || display !== value ? value : undefined}>
      {display}
    </code>
  );
}
