import { VisuallyHidden } from './Primitives';

export interface CountProps {
  readonly value: number;
  /** The unit, read by screen readers after the number: "unread", "need attention". */
  readonly unit: string;
  readonly tone?: 'neutral' | 'warn' | 'fail';
}

/** A number in the sidebar. Plain is an unread count; red means failed; yellow means waiting. */
export function Count({ value, unit, tone = 'neutral' }: CountProps) {
  return (
    <span className="ck-count" data-tone={tone === 'neutral' ? undefined : tone}>
      <VisuallyHidden>, </VisuallyHidden>
      {value}
      <VisuallyHidden> {unit}</VisuallyHidden>
    </span>
  );
}
