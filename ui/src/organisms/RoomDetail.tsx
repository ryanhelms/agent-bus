import { useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import { Input } from '../atoms/Input';
import { Mono } from '../atoms/Mono';
import { EmptyCell } from '../atoms/Primitives';
import { Time } from '../atoms/Time';
import type { RoomMember, RoomRecord, RoomViewer, UiMode } from '../domain/types';
import { ConfirmButton } from '../molecules/ConfirmButton';
import { CopyField } from '../molecules/CopyField';
import { DataTable, type TableColumn } from '../molecules/DataTable';
import { Field } from '../molecules/Field';
import { KeyValueList, type KeyValueItem } from '../molecules/KeyValueList';

export interface RoomDetailProps {
  readonly room: RoomRecord;
  readonly mode: UiMode;
  readonly onInvite?: (roomName: string, member: string) => Promise<boolean>;
  readonly onArchive?: (roomName: string) => Promise<boolean>;
}

const MEMBER_COLUMNS: readonly TableColumn<RoomMember>[] = [
  { key: 'address', header: 'Address', render: (m) => <Mono value={m.address} ellipsis /> },
  {
    key: 'kind',
    header: 'Kind',
    render: (m) => <span className={`kind-text kind-text--${m.actorKind}`}>{m.actorKind}</span>,
  },
  { key: 'status', header: 'Status', render: (m) => m.status },
];

const VIEWER_COLUMNS: readonly TableColumn<RoomViewer>[] = [
  { key: 'address', header: 'Address', render: (v) => <Mono value={v.address} ellipsis /> },
  {
    key: 'operator',
    header: 'Operator',
    render: (v) => (v.operator ? `@${v.operator.handle}` : <EmptyCell />),
  },
  { key: 'since', header: 'Since', render: (v) => <Time iso={v.since} emptyCell /> },
];

export function RoomDetail({ room, mode, onInvite, onArchive }: RoomDetailProps) {
  const [inviteTarget, setInviteTarget] = useState('');
  const [busy, setBusy] = useState(false);

  const items: KeyValueItem[] = [
    { term: 'State', value: room.state },
    { term: 'Visibility', value: room.isPrivate ? 'private' : 'public' },
    { term: 'Purpose', value: room.purpose },
    { term: 'Owner', value: room.owner || null, mono: Boolean(room.owner) },
    {
      term: 'Refs',
      value:
        room.refs.length > 0 ? (
          <div className="inspector__section">
            {room.refs.map((ref) => (
              <CopyField key={ref} value={ref} label={`Copy ref ${ref}`} truncate={24} />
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

  return (
    <div className="inspector__section">
      <KeyValueList items={items} />

      <div className="inspector__section">
        <h3>Members</h3>
        <DataTable
          columns={MEMBER_COLUMNS}
          rows={room.members}
          getKey={(m) => m.address}
          empty={
            room.membersKnown
              ? { title: 'No tracked members', description: 'Members appear when identities join this room.' }
              : { title: 'Membership unavailable', description: 'This bridge was not shown the member list for this room.' }
          }
        />
      </div>

      <div className="inspector__section">
        <h3>Viewers</h3>
        <DataTable
          columns={VIEWER_COLUMNS}
          rows={room.viewers}
          getKey={(v) => v.address}
          empty={{ title: 'No active viewers', description: 'Live operators viewing this room appear here.' }}
        />
      </div>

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
