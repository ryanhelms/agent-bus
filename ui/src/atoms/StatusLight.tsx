import type { LightState } from '../domain/types';

export interface StatusLightProps {
  readonly state: LightState;
}

/**
 * A 6px square light for one real state. It is hidden from screen readers:
 * a word always sits beside it (see StateLine).
 */
export function StatusLight({ state }: StatusLightProps) {
  return <i className="led" data-state={state === 'idle' ? undefined : state} aria-hidden="true" />;
}
