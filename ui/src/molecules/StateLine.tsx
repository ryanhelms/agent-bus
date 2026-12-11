import { StatusLight } from '../atoms/StatusLight';
import type { LightState } from '../domain/types';

export interface StateLineProps {
  readonly state: LightState;
  readonly word: string;
}

/** A light and its word. The word carries the meaning; the light repeats it. */
export function StateLine({ state, word }: StateLineProps) {
  return (
    <span className="ck-state" data-state={state}>
      <StatusLight state={state} />
      <span>{word}</span>
    </span>
  );
}
