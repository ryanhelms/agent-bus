import type { ComponentChildren } from 'preact';

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'bad';

export interface BadgeProps {
  readonly tone?: BadgeTone;
  readonly children: ComponentChildren;
}

const TONE_CLASS: Readonly<Record<BadgeTone, string>> = {
  neutral: 'tag',
  accent: 'tag accent',
  ok: 'tag ok',
  warn: 'tag todo',
  bad: 'tag ab-tag-fail',
};

/** A word in a small square tag. Colour repeats the word; it never replaces it. */
export function Badge({ tone = 'neutral', children }: BadgeProps) {
  return <span className={TONE_CLASS[tone]}>{children}</span>;
}
