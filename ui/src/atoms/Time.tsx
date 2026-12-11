import { formatAbsoluteTime } from '../domain/selectors';
import { VisuallyHidden } from './Primitives';

export interface TimeProps {
  readonly iso: string | null | undefined;
  readonly prefix?: string;
  readonly emptyCell?: boolean;
}

export function Time({ iso, prefix, emptyCell = false }: TimeProps) {
  const formatted = formatAbsoluteTime(iso);
  if (!iso || !formatted) {
    return emptyCell ? <VisuallyHidden>none</VisuallyHidden> : null;
  }
  return (
    <time className="ck-time" dateTime={iso} title={iso}>
      {prefix ? `${prefix} ${formatted}` : formatted}
    </time>
  );
}
