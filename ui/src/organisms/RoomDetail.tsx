import { useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import { Input } from '../atoms/Input';
import { Time } from '../atoms/Time';
import { resolveActors } from '../domain/selectors';
import type { IdentityRecord, RoomRecord, UiMode } from '../domain/types';
import { ActorList, type ActorListEntry } from '../molecules/ActorList';
import { ActorName } from '../molecules/ActorName';
import { ConfirmButton } from '../molecules/ConfirmButton';
import { CopyField } from '../molecules/CopyField';
import { Field } from '../molecules/Field';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';

export interface RoomDetailProps {
  readonly room: RoomRecord;
  readonly identities: readonly IdentityRecord[];
  readonly mode: UiMode;
  readonly onInvite?: (roomName: string, member: string) => Promise<boolean>;
  readonly onArchive?: (roomName: string) => Promise<boolean>;
}

export function RoomDetail({ room, identities, mode, onInvite, onArchive }: RoomDetailProps) {
  const [inviteTarget, setInviteTarget] = useState('');
  const [busy, setBusy] = useState(false);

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
          <div className="inspector__section">
            {room.refs.map((ref) => (
              <CopyField key={ref} value={ref} label={`Copy ref ${ref}`} truncate={20} />
            ))}
          </div>
        ) : null,
    },
  ];

  const handleInvite = async (): Promise<void> => {
    if (!onInvite || !inviteTarget.trim()) return;
    setBusy(true);
    const ok = await onInvite(room.name, inviteTarget.trim());
    setBusy(false);
    if (ok) setInviteTarget('');
  };

  const showMembers = room.membersKnown && memberEntries.length > 0;
  const showViewers = viewerEntries.length > 0;

  return (
    <div className="inspector__section">
      <KeyValueList items={items} />

      {showMembers ? (
        <div className="inspector__section">
          <h3>Members</h3>
          <ActorList entries={memberEntries} />
        </div>
      ) : null}

      {showViewers ? (
        <div className="inspector__section">
          <h3>Viewers</h3>
          <ActorList entries={viewerEntries} />
        </div>
      ) : null}

      {mode === 'operator' && room.state === 'open' ? (
        <div className="inspector__section">
          {onInvite ? (
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                void handleInvite();
              }}
            >
              <Field id="invite-member" label="Invite identity">
                <Input
                  id="invite-member"
                  value={inviteTarget}
                  placeholder="agent address or alias"
                  onValueChange={setInviteTarget}
                />
              </Field>
              <div className="inline-form__actions">
                <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!inviteTarget.trim()}>
                  Invite
                </Button>
              </div>
            </form>
          ) : null}

          {onArchive ? (
            <ConfirmButton
              label="Archive room"
              confirmPrompt={`Archive #${room.name}?`}
              confirmLabel="Archive"
              variant="danger"
              loading={busy}
              onConfirm={() => {
                setBusy(true);
                void onArchive(room.name).finally(() => setBusy(false));
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
