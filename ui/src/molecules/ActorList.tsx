import type { ComponentChildren } from 'preact';
import type { ActorKind, OperatorAttribution } from '../domain/types';
import { ActorName } from './ActorName';

export interface ActorListEntry {
  readonly address: string;
  readonly displayName: string;
  readonly actorKind: ActorKind;
  readonly operator?: OperatorAttribution | null;
  readonly meta?: ComponentChildren;
}

export interface ActorListProps {
  readonly entries: readonly ActorListEntry[];
}

export function ActorList({ entries }: ActorListProps) {
  return (
    <ul className="actor-list">
      {entries.map((entry) => (
        <li key={entry.address} className="actor-list__item">
          <ActorName
            displayName={entry.displayName}
            actorKind={entry.actorKind}
            operator={entry.operator ?? null}
            addressTitle={entry.address}
          />
          {entry.meta ? <span className="actor-list__meta">{entry.meta}</span> : null}
        </li>
      ))}
    </ul>
  );
}
