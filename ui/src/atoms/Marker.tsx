import type { PriorityClass } from '../domain/types';

export interface MarkerProps {
  readonly marker: string;
  readonly priority: PriorityClass;
}

/** The marker chip, coloured by the bus's own three priorities. The word always shows. */
export function Marker({ marker, priority }: MarkerProps) {
  return (
    <span className="kind ck-marker" data-pri={priority}>
      {marker}
    </span>
  );
}
