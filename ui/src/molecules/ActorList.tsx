import type { ComponentChildren } from 'preact';
import type { ActorKind, OperatorAttribution } from '../domain/types';
import { ActorName } from './ActorName';

export interface ActorListEntry {
  readonly address: string;
  readonly displayName: string;
  readonly actorKind: ActorKind;
  readonly operator?: OperatorAttribution | null;
  readonly host?: string | null;
  readonly leaseActive?: boolean;
  readonly meta?: ComponentChildren;
}

export interface ActorListProps {
  readonly entries: readonly ActorListEntry[];
}

export function ActorList({ entries }: ActorListProps) {
  return (
    <ul className="ck-people-l">
      {entries.map((entry) => (
        <li key={entry.address}>
          <ActorName
            displayName={entry.displayName}
            actorKind={entry.actorKind}
            operator={entry.operator ?? null}
            host={entry.host ?? null}
            leaseActive={entry.leaseActive ?? false}
            addressTitle={entry.address}
          />
          {entry.meta ? <span className="ck-meta ab-people-meta">{entry.meta}</span> : null}
        </li>
      ))}
    </ul>
  );
}
