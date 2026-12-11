import { useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import { Input } from '../atoms/Input';
import type { RoomRecord, TraceScope, UiMode } from '../domain/types';
import { Disclosure } from '../molecules/Disclosure';
import { Field } from '../molecules/Field';
import { RailItem } from '../molecules/RailItem';

const RAIL_LABEL_MAX = 20;
const DIRECT_VISIBLE_CAP = 8;

export interface RoomRailProps {
  readonly open: boolean;
  readonly hasIdentity: boolean;
  readonly scope: TraceScope;
  readonly inboxUnread: number;
  readonly openRequestsCount: number;
  readonly timeoutsCount: number;
  readonly rooms: readonly RoomRecord[];
  readonly archivedCount: number;
  readonly roomUnread: Readonly<Record<string, number>>;
  readonly directPeers: readonly { readonly peer: string; readonly label: string; readonly unread: number }[];
  readonly mode: UiMode;
  readonly onSelectScope: (scope: TraceScope) => void;
  readonly onExpandArchived?: () => void;
  readonly onCreateRoom?: (name: string, purpose: string) => Promise<boolean>;
}

export function RoomRail({
  open,
  hasIdentity,
  scope,
  inboxUnread,
  openRequestsCount,
  timeoutsCount,
  rooms,
  archivedCount,
  roomUnread,
  directPeers,
  mode,
  onSelectScope,
  onExpandArchived,
  onCreateRoom,
}: RoomRailProps) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPurpose, setNewPurpose] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const openRooms = rooms.filter((r) => r.state === 'open');
  const archivedRooms = rooms.filter((r) => r.state === 'archived');
  const totalArchived = Math.max(archivedCount, archivedRooms.length);
  const visibleDirect = directPeers.slice(0, DIRECT_VISIBLE_CAP);
  const overflowDirect = directPeers.slice(DIRECT_VISIBLE_CAP);
  const activeInOverflow =
    scope.kind === 'direct' && overflowDirect.some((entry) => entry.peer === scope.peer);

  const submitCreate = async (): Promise<void> => {
    if (!onCreateRoom || !newName.trim()) return;
    setSubmitting(true);
    const ok = await onCreateRoom(newName.trim(), newPurpose.trim());
    setSubmitting(false);
    if (ok) {
      setNewName('');
      setNewPurpose('');
      setCreating(false);
    }
  };

  return (
    <aside className={open ? 'room-rail room-rail--open' : 'room-rail'} aria-label="Bus channels">
      {hasIdentity ? (
        <section className="room-rail__section" aria-label="Mailbox">
          <div className="room-rail__heading">
            <span>Mailbox</span>
          </div>
          <RailItem
            label="Inbox"
            count={inboxUnread}
            active={scope.kind === 'inbox'}
            onClick={() => onSelectScope({ kind: 'inbox' })}
          />
          {openRequestsCount > 0 ? (
            <RailItem
              label="Open requests"
              count={openRequestsCount}
              countTone="warn"
              active={scope.kind === 'requests'}
              onClick={() => onSelectScope({ kind: 'requests' })}
            />
          ) : null}
          {timeoutsCount > 0 ? (
            <RailItem
              label="Timeouts"
              count={timeoutsCount}
              countTone="bad"
              active={scope.kind === 'timeouts'}
              onClick={() => onSelectScope({ kind: 'timeouts' })}
            />
          ) : null}
        </section>
      ) : null}

      <section className="room-rail__section" aria-label="Rooms">
        <div className="room-rail__heading">
          <span>Rooms</span>
          {mode === 'operator' && onCreateRoom ? (
            <Button
              variant="quiet"
              size="sm"
              aria-label={creating ? 'Cancel new room' : 'New room'}
              onClick={() => setCreating((v) => !v)}
            >
              {creating ? 'Cancel' : 'New'}
            </Button>
          ) : null}
        </div>

        {creating && mode === 'operator' ? (
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitCreate();
            }}
          >
            <Field id="create-room-name" label="Room name">
              <Input
                id="create-room-name"
                value={newName}
                placeholder="ops-triage"
                onValueChange={setNewName}
              />
            </Field>
            <Field id="create-room-purpose" label="Purpose">
              <Input
                id="create-room-purpose"
                value={newPurpose}
                placeholder="Coordination topic"
                onValueChange={setNewPurpose}
              />
            </Field>
            <div className="inline-form__actions">
              <Button type="submit" variant="primary" size="sm" loading={submitting} disabled={!newName.trim()}>
                Create
              </Button>
            </div>
          </form>
        ) : null}

        {openRooms.map((room) => (
          <RailItem
            key={room.name}
            label={`#${room.name}`}
            truncate={RAIL_LABEL_MAX}
            count={roomUnread[room.name] ?? 0}
            active={scope.kind === 'room' && scope.name === room.name}
            onClick={() => onSelectScope({ kind: 'room', name: room.name })}
          />
        ))}

        {totalArchived > 0 ? (
          <Disclosure
            summary={`Archived (${totalArchived})`}
            onToggle={(isOpen) => {
              if (isOpen && !archivedExpanded) {
                setArchivedExpanded(true);
                onExpandArchived?.();
              }
            }}
          >
            {archivedRooms.map((room) => (
              <RailItem
                key={room.name}
                label={`#${room.name}`}
                truncate={RAIL_LABEL_MAX}
                active={scope.kind === 'room' && scope.name === room.name}
                onClick={() => onSelectScope({ kind: 'room', name: room.name })}
              />
            ))}
          </Disclosure>
        ) : null}
      </section>

      {directPeers.length > 0 ? (
        <section className="room-rail__section" aria-label="Direct">
          <div className="room-rail__heading">
            <span>Direct</span>
          </div>
          {visibleDirect.map((entry) => (
            <RailItem
              key={entry.peer}
              label={entry.label}
              truncate={RAIL_LABEL_MAX}
              count={entry.unread}
              active={scope.kind === 'direct' && scope.peer === entry.peer}
              onClick={() => onSelectScope({ kind: 'direct', peer: entry.peer })}
            />
          ))}
          {overflowDirect.length > 0 ? (
            <Disclosure summary={`Show all (${directPeers.length})`} defaultOpen={activeInOverflow}>
              {overflowDirect.map((entry) => (
                <RailItem
                  key={entry.peer}
                  label={entry.label}
                  truncate={RAIL_LABEL_MAX}
                  count={entry.unread}
                  active={scope.kind === 'direct' && scope.peer === entry.peer}
                  onClick={() => onSelectScope({ kind: 'direct', peer: entry.peer })}
                />
              ))}
            </Disclosure>
          ) : null}
        </section>
      ) : null}
    </aside>
  );
}
