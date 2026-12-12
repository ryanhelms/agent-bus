import { useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import { Input } from '../atoms/Input';
import { Time } from '../atoms/Time';
import { resolveActors } from '../domain/selectors';
import type { IdentityRecord, RoomRecord, UiMode } from '../domain/types';
import { ActorList, type ActorListEntry } from '../molecules/ActorList';
import { ActorName } from '../molecules/ActorName';
import { CopyField } from '../molecules/CopyField';
import { Field } from '../molecules/Field';
import { InlineConfirm } from '../molecules/InlineConfirm';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';

export interface RoomDetailProps {
  readonly room: RoomRecord;
  readonly identities: readonly IdentityRecord[];
  readonly mode: UiMode;
  readonly inviteBusy?: boolean;
  readonly archiveBusy?: boolean;
  readonly onInvite?: (roomName: string, member: string) => Promise<boolean>;
  readonly onArchive?: (roomName: string) => void;
}

export function RoomDetail({
  room,
  identities,
  mode,
  inviteBusy = false,
  archiveBusy = false,
  onInvite,
  onArchive,
}: RoomDetailProps) {
  const [inviteTarget, setInviteTarget] = useState('');

  const actorMap = resolveActors(
    [
      ...(room.owner ? [room.owner] : []),
      ...room.members.map((m) => m.address),
      ...room.viewers.map((v) => v.address),
    ],
    identities,
  );

  const renderActor = (addr: string, fallbackKind: 'operator' | 'agent' = 'agent') => {
    const resolved = actorMap.get(addr);
    return (
      <ActorName
        displayName={resolved?.displayName ?? addr}
        actorKind={resolved?.actorKind ?? fallbackKind}
        operator={resolved?.operator ?? null}
        addressTitle={addr}
      />
    );
  };

  // J1: Compact 1-line ActorList; status shown only when non-nominal (!= 'member')
  const memberEntries: ActorListEntry[] = room.members.map((m) => {
    const resolved = actorMap.get(m.address);
    return {
      address: m.address,
      displayName: resolved?.displayName ?? m.address,
      actorKind: resolved?.actorKind ?? m.actorKind,
      operator: resolved?.operator ?? null,
      host: resolved?.host ?? null,
      leaseActive: resolved?.leaseActive ?? false,
      ...(m.status && m.status !== 'member' ? { meta: m.status } : {}),
    };
  });

  const viewerEntries: ActorListEntry[] = room.viewers.map((v) => {
    const resolved = actorMap.get(v.address);
    return {
      address: v.address,
      displayName: resolved?.displayName ?? v.alias ?? v.address,
      actorKind: resolved?.actorKind ?? v.actorKind,
      operator: resolved?.operator ?? v.operator,
      host: resolved?.host ?? null,
      ...(v.since ? { meta: <Time iso={v.since} prefix="since" /> } : {}),
    };
  });

  // J1: Omit State when open (nominal); show only when archived
  const items: KeyValueItem[] = [
    { term: 'State', value: room.state === 'archived' ? 'archived' : null },
    { term: 'Visibility', value: room.isPrivate ? 'private' : 'public' },
    { term: 'Purpose', value: room.purpose },
    { term: 'Owner', value: room.owner ? renderActor(room.owner) : null },
    {
      term: 'Refs',
      value:
        room.refs.length > 0 ? (
          <div className="ab-stack-v">
            {room.refs.map((ref) => (
              <CopyField key={ref} value={ref} label={`Copy ref ${ref}`} truncate={16} />
            ))}
          </div>
        ) : null,
    },
  ];

  const handleInvite = async (): Promise<void> => {
    if (!onInvite || !inviteTarget.trim()) return;
    const ok = await onInvite(room.name, inviteTarget.trim());
    if (ok) setInviteTarget('');
  };

  const showMembers = room.membersKnown && memberEntries.length > 0;
  const showViewers = viewerEntries.length > 0;

  return (
    <>
      <section className="ck-sec">
        <h3 className="label">Room</h3>
        <KeyValueList items={items} />
      </section>

      {showMembers ? (
        <section className="ck-sec">
          <h3 className="label">Members · {memberEntries.length}</h3>
          <ActorList entries={memberEntries} />
        </section>
      ) : null}

      {showViewers ? (
        <section className="ck-sec">
          <h3 className="label">Viewing now · {viewerEntries.length}</h3>
          <ActorList entries={viewerEntries} />
        </section>
      ) : null}

      {mode === 'operator' && room.state === 'open' ? (
        <section className="ck-sec">
          <h3 className="label">Manage</h3>
          {onInvite ? (
            <form
              className="ck-inline"
              onSubmit={(e) => {
                e.preventDefault();
                void handleInvite();
              }}
            >
              <Field id="invite-member" label="Invite an identity">
                <Input
                  id="invite-member"
                  value={inviteTarget}
                  placeholder="Agent address or alias"
                  onValueChange={setInviteTarget}
                />
              </Field>
              <Button type="submit" size="sm" variant="primary" loading={inviteBusy} disabled={!inviteTarget.trim()}>
                Invite
              </Button>
            </form>
          ) : null}

          {onArchive ? (
            <div className="actions">
              <InlineConfirm
                label="Archive room"
                prompt={`Archive #${room.name}?`}
                confirmLabel="Archive"
                variant="danger"
                loading={archiveBusy}
                onConfirm={() => onArchive(room.name)}
              />
            </div>
          ) : null}
        </section>
      ) : null}
    </>
  );
}
