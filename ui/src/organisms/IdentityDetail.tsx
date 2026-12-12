import { Avatar } from '../atoms/Avatar';
import { Badge } from '../atoms/Badge';
import { Button } from '../atoms/Button';
import { Time } from '../atoms/Time';
import { avatarHostOf, avatarLetters } from '../domain/selectors';
import type { IdentityRecord } from '../domain/types';
import { CopyField } from '../molecules/CopyField';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';
import { StateLine } from '../molecules/StateLine';

export interface IdentityDetailProps {
  readonly identity: IdentityRecord;
  readonly displayName: string;
  readonly isSelf?: boolean;
  readonly onMessage?: (address: string) => void;
  readonly onOpenRoom?: (room: string) => void;
}

export function IdentityDetail({ identity, displayName, isSelf = false, onMessage, onOpenRoom }: IdentityDetailProps) {
  const items: KeyValueItem[] = [
    { term: 'Kind', value: identity.actorKind },
    { term: 'Host', value: identity.host ? <Badge>{identity.host}</Badge> : null },
    {
      term: 'Lease',
      value: identity.active ? (
        <span className="ck-state" data-state="ok">
          <i className="led" data-state="ok" aria-hidden="true" />
          {identity.leaseUntil ? <Time iso={identity.leaseUntil} prefix="active until" /> : 'active'}
        </span>
      ) : (
        <StateLine state="idle" word="ended" />
      ),
    },
    { term: 'Presence', value: identity.presence },
    {
      term: 'Viewing',
      value: identity.viewingRoom ? (
        onOpenRoom ? (
          <button type="button" className="ck-mini" onClick={() => onOpenRoom(identity.viewingRoom!)}>
            #{identity.viewingRoom}
          </button>
        ) : (
          `#${identity.viewingRoom}`
        )
      ) : null,
    },
    { term: 'Operator', value: identity.operator ? `@${identity.operator.handle}` : null },
    { term: 'Address', value: <CopyField value={identity.address} label="Copy address" truncate={16} /> },
    { term: 'Collision policy', value: identity.collisionPolicy },
    { term: 'Repository', value: identity.repository, mono: Boolean(identity.repository) },
    {
      term: 'Session key',
      value: identity.sessionFingerprint ? (
        <CopyField value={identity.sessionFingerprint} label="Copy session fingerprint" truncate={16} />
      ) : null,
    },
  ];

  const metaItems: KeyValueItem[] = Object.entries(identity.metadata).map(([k, v]) => ({ term: k, value: v, mono: true }));

  return (
    <>
      <section className="ck-sec">
        <h3 className="ck-sec-t">
          <Avatar
            host={avatarHostOf(identity.actorKind, identity.host)}
            letters={avatarLetters(displayName, identity.actorKind, identity.host)}
            leaseActive={identity.active}
          />
          <span>{displayName}</span>
          {isSelf ? <Badge tone="accent">You</Badge> : null}
        </h3>
        <KeyValueList items={items} />
        {onMessage && !isSelf ? (
          <div className="actions">
            <Button size="sm" onClick={() => onMessage(identity.address)}>
              Message
            </Button>
          </div>
        ) : null}
      </section>
      {metaItems.length > 0 ? (
        <section className="ck-sec">
          <h3 className="label">Metadata</h3>
          <KeyValueList items={metaItems} />
        </section>
      ) : null}
    </>
  );
}
