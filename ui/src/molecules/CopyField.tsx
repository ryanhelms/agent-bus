import { useEffect, useRef, useState } from 'preact/hooks';
import { Mono } from '../atoms/Mono';

export interface CopyFieldProps {
  readonly value: string;
  readonly label?: string;
  readonly truncate?: number;
  readonly block?: boolean;
}

type CopyState = 'idle' | 'copied' | 'failed';

/**
 * A value with a Copy button. The result is announced politely to screen readers
 * through a live region, and shown in words on the button.
 */
export function CopyField({ value, label = 'Copy value', truncate, block = false }: CopyFieldProps) {
  const [state, setState] = useState<CopyState>('idle');
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const settle = (next: CopyState): void => {
    setState(next);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setState('idle'), 1800);
  };

  const handleCopy = (): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
      settle('failed');
      return;
    }
    navigator.clipboard.writeText(value).then(
      () => settle('copied'),
      () => settle('failed'),
    );
  };

  const word = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy';

  return (
    <span className={block ? 'install ab-copy ab-copy--block' : 'ab-copy'}>
      <Mono value={value} {...(truncate ? { truncate } : {})} className="ab-copy-v" />
      <button
        type="button"
        className="ck-mini"
        aria-label={state === 'idle' ? label : word}
        onClick={(e) => {
          e.stopPropagation();
          handleCopy();
        }}
      >
        {word}
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {state === 'copied' ? 'Copied to the clipboard.' : state === 'failed' ? 'Could not copy. Select the text and copy it by hand.' : ''}
      </span>
    </span>
  );
}
