import { Badge, type BadgeTone } from '../atoms/Badge';

export type StatusTone = BadgeTone | 'plain' | 'muted';

export interface StatusBadgeProps<TStatus extends string> {
  readonly value: TStatus;
  readonly tones: Readonly<Record<TStatus, StatusTone>>;
  readonly labels?: Readonly<Partial<Record<TStatus, string>>>;
}

export function StatusBadge<TStatus extends string>({ value, tones, labels }: StatusBadgeProps<TStatus>) {
  const label = labels?.[value] ?? value;
  const tone = tones[value];
  if (tone === 'plain') {
    return <span className="text-plain">{label}</span>;
  }
  if (tone === 'muted') {
    return <span className="text-muted">{label}</span>;
  }
  return <Badge tone={tone}>{label}</Badge>;
}
