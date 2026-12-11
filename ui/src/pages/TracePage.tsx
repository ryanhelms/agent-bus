import { useEffect, useRef, useState } from 'preact/hooks';
import { Button } from '../atoms/Button';
import { Kbd } from '../atoms/Primitives';
import {
  buildActorDisplayMap,
  canOperatorAck,
  directPeers,
  filterEnvelopesByScope,
  formatPeerFacts,
  formatRoomPresence,
  groupThreads,
  isOwnMailboxEnvelope,
  priorityOf,
  sortRoomsByActivity,
  unreadPriorityCount,
  unreadRoomCount,
  type EnvelopeThreadGroup,
} from '../domain/selectors';
import type { EnvelopeRecord } from '../domain/types';
import { EnvelopeRow, type ParentActorCue } from '../molecules/EnvelopeRow';
import { ViewHeader } from '../molecules/ViewHeader';
import { BusTimeline } from '../organisms/BusTimeline';
import { Composer, type ComposerSubmitPayload } from '../organisms/Composer';
import { EnvelopeDetail } from '../organisms/EnvelopeDetail';
import { Inspector } from '../organisms/Inspector';
import { RoomDetail } from '../organisms/RoomDetail';
import { RoomRail } from '../organisms/RoomRail';
import {
  actingOperatorSignal,
  actionErrorSignal,
  composerNoticesSignal,
  loadArchivedRooms,
  loadErrorSignal,
  loadStatusSignal,
  modeSignal,
  navigateTrace,
  railOpenSignal,
  refreshSnapshot,
  replyTargetIdSignal,
  routeSignal,
  runOperatorAction,
  selectItem,
  setQueryParam,
  snapshotSignal,
} from '../state/store';
import { WorkspaceTemplate } from '../templates/WorkspaceTemplate';

export function TracePage() {
  const snap = snapshotSignal.value;
  const status = loadStatusSignal.value;
  const loadError = loadErrorSignal.value;
  const route = routeSignal.value;
  const mode = modeSignal.value;
  const operator = actingOperatorSignal.value;
  const railOpen = railOpenSignal.value;
  const actionError = actionErrorSignal.value;
  const composerNotices = composerNoticesSignal.value;
  const replyTargetId = replyTargetIdSignal.value;

  const envelopes = snap?.envelopes ?? [];
  const rooms = snap?.rooms ?? [];
  const identities = snap?.identities ?? [];
  const openRequestIds = snap?.openRequestIds ?? [];
  const timeoutIds = snap?.timeoutIds ?? [];
  const selfIdentity = snap?.status.identity ?? null;
  const hasIdentity = Boolean(selfIdentity);
  const wiretapConfigured = snap?.wiretapConfigured ?? false;

  const idByAddr = new Map(identities.map((i) => [i.address, i]));
  const scope = route.trace;
  const threadFilter = route.params['thread'] ?? '';
  const scopedEnvelopes = filterEnvelopesByScope(envelopes, scope, openRequestIds, timeoutIds);
  const visibleEnvelopes = threadFilter
    ? scopedEnvelopes.filter((e) => e.thread === threadFilter)
    : scopedEnvelopes;
  const threadGroups = groupThreads(visibleEnvelopes, { activeThread: threadFilter });
  const envById = new Map(envelopes.map((e) => [e.id, e]));

  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [jumpState, setJumpState] = useState<{ readonly key: string | null; readonly nonce: number }>({
    key: null,
    nonce: 0,
  });
  const highlightTimerRef = useRef<number | null>(null);

  const flashHighlight = (id: string | null): void => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedId(id);
    if (id) {
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedId(null);
        highlightTimerRef.current = null;
      }, 2000);
    }
  };

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const triggerJumpToRow = (id: string): void => {
    setJumpState((prev) => ({ key: id, nonce: prev.nonce + 1 }));
  };

  const scopeKey = `${scope.kind}:${scope.kind === 'room' ? scope.name : scope.kind === 'direct' ? scope.peer : ''}:${threadFilter}`;

  // G3: Build collision-aware display names for visible envelope senders
  const visibleActors = visibleEnvelopes.map((e) => {
    const id = idByAddr.get(e.from);
    return {
      address: e.from,
      actorKind: e.actorKind,
      operator: e.operator,
      alias: id?.alias ?? e.fromAlias,
      agentName: id?.agentName ?? null,
    };
  });
  const actorLabels = buildActorDisplayMap(visibleActors);

  const activeRoom = scope.kind === 'room' ? rooms.find((r) => r.name === scope.name) ?? null : null;
  const sortedRooms = sortRoomsByActivity(rooms, envelopes);
  const directList = directPeers(envelopes, identities);

  const roomUnread: Record<string, number> = {};
  for (const r of rooms) {
    roomUnread[r.name] = unreadRoomCount(envelopes, r.name);
  }

  let headerTitle = 'Inbox';
  let headerSubtitle: string | null = null;
  let presenceLine: string | null = null;
  if (scope.kind === 'requests') {
    headerTitle = 'Open requests';
    headerSubtitle = 'Envelopes waiting for an answer';
  } else if (scope.kind === 'timeouts') {
    headerTitle = 'Timeouts';
    headerSubtitle = 'Requests whose TTL elapsed without an answer';
  } else if (scope.kind === 'room') {
    headerTitle = `#${scope.name}`;
    headerSubtitle = activeRoom?.purpose ?? null;
    presenceLine = activeRoom ? formatRoomPresence(activeRoom) : null;
  } else if (scope.kind === 'direct') {
    const matchedDirect = directList.find((d) => d.peer === scope.peer);
    const matchedId =
      idByAddr.get(scope.peer) ??
      identities.find((i) => i.alias === scope.peer || i.agentName === scope.peer) ??
      null;
    headerTitle = matchedDirect?.label ?? actorLabels.get(scope.peer) ?? scope.peer;
    headerSubtitle = formatPeerFacts(matchedId);
  }

  const sel = route.selection;
  const selectedEnv =
    sel?.kind === 'env' ? envById.get(sel.id) ?? null : null;
  const selectedRoom =
    sel?.kind === 'room'
      ? rooms.find((r) => r.name === sel.name) ?? null
      : null;

  const replyingTo = replyTargetId ? envById.get(replyTargetId) ?? null : null;

  const handleSend = async (payload: ComposerSubmitPayload): Promise<boolean> => {
    if (payload.replyTo) {
      return runOperatorAction('reply', {
        id: payload.replyTo,
        body: payload.body,
        marker: payload.marker,
      });
    }
    return runOperatorAction('send', {
      to: payload.to,
      room: payload.room ?? undefined,
      marker: payload.marker,
      subject: payload.subject,
      body: payload.body,
      needs: payload.needs,
      ttl: payload.ttl || undefined,
    });
  };

  let inspectorNode = null;
  if (selectedEnv) {
    const canAckSelected = mode === 'operator' && canOperatorAck(selectedEnv, operator, selfIdentity);
    const isOwnMailbox = isOwnMailboxEnvelope(selectedEnv, mode, selfIdentity, operator);
    const selectedLabel = actorLabels.get(selectedEnv.from) ?? selectedEnv.fromAlias;
    inspectorNode = (
      <Inspector
        title={selectedEnv.subject || selectedEnv.marker}
        onClose={() => selectItem(null)}
      >
        <EnvelopeDetail
          envelope={selectedEnv}
          displayName={selectedLabel}
          canReply={mode === 'operator'}
          canAck={canAckSelected}
          showDelivery={isOwnMailbox}
          activeThreadFilter={threadFilter || null}
          onReply={(id) => {
            replyTargetIdSignal.value = id;
          }}
          onAck={(id) => {
            void runOperatorAction('ack', { id });
          }}
          onShowThread={(thread) => setQueryParam('thread', thread)}
        />
      </Inspector>
    );
  } else if (selectedRoom) {
    inspectorNode = (
      <Inspector title={`#${selectedRoom.name}`} onClose={() => selectItem(null)}>
        <RoomDetail
          room={selectedRoom}
          identities={identities}
          mode={mode}
          onInvite={(roomName, member) => runOperatorAction('room_invite', { room: roomName, member })}
          onArchive={(roomName) => runOperatorAction('room_archive', { room: roomName })}
        />
      </Inspector>
    );
  }

  return (
    <WorkspaceTemplate
      rail={
        <RoomRail
          open={railOpen}
          hasIdentity={hasIdentity}
          scope={scope}
          inboxUnread={unreadPriorityCount(envelopes)}
          openRequestsCount={openRequestIds.length}
          timeoutsCount={timeoutIds.length}
          rooms={sortedRooms}
          archivedCount={snap?.archivedRoomsCount ?? 0}
          roomUnread={roomUnread}
          directPeers={directList}
          mode={mode}
          onSelectScope={navigateTrace}
          onExpandArchived={() => void loadArchivedRooms()}
          onCreateRoom={(name, purpose) => runOperatorAction('room_create', { name, purpose })}
        />
      }
      header={
        <ViewHeader
          title={headerTitle}
          subtitle={headerSubtitle}
          presenceLine={presenceLine}
          threadFilter={threadFilter || null}
          {...(threadFilter ? { onClearThread: () => setQueryParam('thread', '') } : {})}
          {...(activeRoom
            ? {
                onPresenceClick: () => selectItem({ kind: 'room', name: activeRoom.name }),
              }
            : {})}
        />
      }
      timeline={
        <BusTimeline<EnvelopeThreadGroup, EnvelopeRecord>
          items={threadGroups}
          getKey={(group) => group.root.id}
          actorTone={(group) => group.root.actorKind}
          priorityWeight={(group) => priorityOf(group.root)}
          getChildren={(group) => group.replies}
          getChildKey={(reply) => reply.id}
          childActorTone={(reply) => reply.actorKind}
          childPriorityWeight={(reply) => priorityOf(reply)}
          scopeKey={scopeKey}
          jumpTargetKey={jumpState.key}
          jumpNonce={jumpState.nonce}
          onHighlightKey={flashHighlight}
          status={status}
          error={loadError}
          onRetry={() => void refreshSnapshot()}
          empty={
            threadFilter
              ? {
                  title: 'No envelopes in this thread',
                  description: 'No loaded envelopes match this thread in the current view.',
                  action: (
                    <Button size="sm" onClick={() => setQueryParam('thread', '')}>
                      Clear thread filter
                    </Button>
                  ),
                }
              : !hasIdentity && !wiretapConfigured && scope.kind === 'room'
              ? {
                  title: 'Room traffic is not visible',
                  description: 'This bridge has no wiretap source.',
                  command: "AGENT_BUS_UI_WIRETAP=<path to the wiretap extension's NDJSON sink>",
                }
              : !hasIdentity && !wiretapConfigured
                ? {
                    title: 'No rooms on this bus',
                    description: 'This passive bridge has no mailbox identity and no wiretap source.',
                    command: "AGENT_BUS_UI_WIRETAP=<path to the wiretap extension's NDJSON sink>",
                  }
                : {
                    title: 'No envelopes in this view',
                    description: 'Envelopes appear on the bus datum as agents and operators communicate.',
                    command: 'agent-bus send <peer> PROGRESS "Subject" "Body"',
                    action: (
                      <span className="field__hint">
                        Press <Kbd>⌘K</Kbd> to jump to a room, view, or envelope id.
                      </span>
                    ),
                  }
          }
          renderRow={(group) => {
            const env = group.root;
            const parent = env.replyTo ? envById.get(env.replyTo) : undefined;
            const showHeld = env.held && !env.handled && isOwnMailboxEnvelope(env, mode, selfIdentity, operator);
            return (
              <EnvelopeRow
                envelope={env}
                displayName={actorLabels.get(env.from) ?? env.fromAlias}
                selected={selectedEnv?.id === env.id}
                highlighted={highlightedId === env.id}
                showHeld={showHeld}
                parentSubject={parent?.subject ?? null}
                onSelect={(id) => selectItem({ kind: 'env', id })}
                onJumpParent={(id) => {
                  if (visibleEnvelopes.some((e) => e.id === id)) {
                    triggerJumpToRow(id);
                  } else {
                    selectItem({ kind: 'env', id });
                  }
                }}
              />
            );
          }}
          renderChild={(reply, group) => {
            const directParentId = group.parentOf.get(reply.id) ?? null;
            const nonRootParent =
              directParentId && directParentId !== group.root.id ? envById.get(directParentId) ?? null : null;
            const parentActor: ParentActorCue | null = nonRootParent
              ? {
                  id: nonRootParent.id,
                  displayName: actorLabels.get(nonRootParent.from) ?? nonRootParent.fromAlias,
                  actorKind: nonRootParent.actorKind,
                  operator: nonRootParent.operator,
                }
              : null;
            const showHeld = reply.held && !reply.handled && isOwnMailboxEnvelope(reply, mode, selfIdentity, operator);
            return (
              <EnvelopeRow
                envelope={reply}
                displayName={actorLabels.get(reply.from) ?? reply.fromAlias}
                selected={selectedEnv?.id === reply.id}
                nested
                highlighted={highlightedId === reply.id}
                showHeld={showHeld}
                rootSubject={group.root.subject}
                parentActor={parentActor}
                onSelect={(id) => selectItem({ kind: 'env', id })}
                onJumpParent={triggerJumpToRow}
              />
            );
          }}
        />
      }
      composer={
        mode === 'operator' ? (
          <Composer
            defaultTo={
              scope.kind === 'room'
                ? scope.name
                : scope.kind === 'direct'
                  ? scope.peer
                  : ''
            }
            defaultRoom={scope.kind === 'room' ? scope.name : null}
            markers={snap?.protocol.head?.markers ?? []}
            replyingTo={replyingTo}
            error={actionError}
            notices={composerNotices}
            onClearReply={() => {
              replyTargetIdSignal.value = null;
            }}
            onSubmit={handleSend}
          />
        ) : null
      }
      inspector={inspectorNode}
    />
  );
}
