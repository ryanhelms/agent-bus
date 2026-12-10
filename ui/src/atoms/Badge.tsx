import type { ComponentChildren } from 'preact';

export type BadgeTone = 'neutral' | 'operator' | 'agent' | 'ok' | 'warn' | 'bad';

export interface BadgeProps {
  readonly tone?: BadgeTone;
  readonly children: ComponentChildren;
}

export function Badge({ tone = 'neutral', children }: BadgeProps) {
  const cls = tone === 'neutral' ? 'badge' : `badge badge--${tone}`;
  return <span className={cls}>{children}</span>;
}
