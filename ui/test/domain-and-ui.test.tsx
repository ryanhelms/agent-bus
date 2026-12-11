import { fireEvent, render } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import {
  buildActorDisplayMap,
  buildHashRoute,
  canOperatorAck,
  directPeers,
  formatAbsoluteTime,
  formatRoomPresence,
  isLagging,
  middleTruncate,
  parseHashRoute,
  priorityOf,
  resolveActors,
  sortRoomsByActivity,
} from '../src/domain/selectors';
import type { EnvelopeRecord, RoomRecord } from '../src/domain/types';
import { ActorName } from '../src/molecules/ActorName';
import { DataTable, type TableColumn } from '../src/molecules/DataTable';
import { EnvelopeRow } from '../src/molecules/EnvelopeRow';
import { KeyValueList } from '../src/molecules/KeyValueList';
import { StatusBadge } from '../src/molecules/StatusBadge';
import { ViewHeader } from '../src/molecules/ViewHeader';
import { EnvelopeDetail } from '../src/organisms/EnvelopeDetail';
import { ExtensionDetail } from '../src/organisms/ExtensionDetail';
import { Inspector } from '../src/organisms/Inspector';
import { KillSwitchBanner } from '../src/organisms/KillSwitchBanner';
import { RoomDetail } from '../src/organisms/RoomDetail';
import { RoomRail } from '../src/organisms/RoomRail';
import { EnrollmentPage } from '../src/pages/EnrollmentPage';
import { RecordsPage } from '../src/pages/RecordsPage';
import { loadStatusSignal, routeSignal, snapshotSignal } from '../src/state/store';

describe('domain selectors', () => {
  it('classifies envelope priority accurately', () => {
    expect(priorityOf({ marker: 'BLOCKED', needs: 'none', timedOut: false })).toBe('control');
    expect(priorityOf({ marker: 'PROGRESS', needs: 'answer', timedOut: false })).toBe('actionable');
    expect(priorityOf({ marker: 'PROGRESS', needs: 'none', timedOut: false })).toBe('info');
    expect(priorityOf({ marker: 'NOTE', needs: 'none', timedOut: true })).toBe('control');
  });

  it('round-trips hash URL state with filters and selection', () => {
    const parsed = parseHashRoute('#/trace/room/ops-sync?sel=env%3Aabc-123');
    expect(parsed.tab).toBe('trace');
    expect(parsed.trace).toEqual({ kind: 'room', name: 'ops-sync' });
    expect(parsed.selection).toEqual({ kind: 'env', id: 'abc-123' });
    expect(buildHashRoute(parsed)).toBe('#/trace/room/ops-sync?sel=env%3Aabc-123');

    const peers = parseHashRoute('#/peers?kind=operator&active=1');
    expect(peers.tab).toBe('peers');
    expect(peers.params).toEqual({ kind: 'operator', active: '1' });
  });

  it('formats room presence and lagging adoption accurately', () => {
    const room: RoomRecord = {
      name: 'triage',
      owner: 'agent-1',
      purpose: 'Live triage',
      isPrivate: true,
      state: 'open',
      archivedAt: null,
      refs: [],
      membersKnown: true,
      members: [
        { address: 'a', actorKind: 'agent', status: 'member', at: null },
        { address: 'b', actorKind: 'operator', status: 'member', at: null },
      ],
      viewers: [
        {
          address: 'b',
          alias: 'alice',
          actorKind: 'operator',
          operator: { handle: 'alice', name: 'Alice' },
          presence: 'viewing',
          since: null,
        },
      ],
    };
    expect(formatRoomPresence(room)).toBe('2 members, 1 operator viewing');
    // H3: absent members omits member count; explicit empty members array shows "0 members"
    expect(formatRoomPresence({ ...room, membersKnown: false, members: [], viewers: [] })).toBeNull();
    expect(formatRoomPresence({ ...room, membersKnown: false, members: [] })).toBe('1 operator viewing');
    expect(formatRoomPresence({ ...room, membersKnown: true, members: [], viewers: [] })).toBe('0 members');
    expect(isLagging(1, 2)).toBe(true);
    expect(isLagging(2, 2)).toBe(false);
    expect(middleTruncate('abcdefghijklmnopqrstuvwxyz', 10)).toBe('abcd…wxyz');
  });
});

describe('DataTable<T> four real AsyncRegion states', () => {
  interface Row {
    readonly id: string;
    readonly name: string;
  }
  const cols: readonly TableColumn<Row>[] = [
    { key: 'id', header: 'Id', render: (r) => r.id },
    { key: 'name', header: 'Name', render: (r) => r.name },
  ];

  it('renders loading skeleton state', () => {
    const { getByRole } = render(
      <DataTable
        columns={cols}
        rows={[]}
        getKey={(r) => r.id}
        status="loading"
        empty={{ title: 'Empty', description: 'None' }}
      />,
    );
    expect(getByRole('status', { name: 'Loading' })).toBeTruthy();
  });

  it('renders empty state with copyable CLI command', () => {
    const { getByText } = render(
      <DataTable
        columns={cols}
        rows={[]}
        getKey={(r) => r.id}
        status="ready"
        empty={{ title: 'No rows', description: 'Run CLI to populate.', command: 'agent-bus status' }}
      />,
    );
    expect(getByText('No rows')).toBeTruthy();
    expect(getByText('agent-bus status')).toBeTruthy();
  });

  it('renders error state with Retry action', () => {
    const onRetry = vi.fn();
    const { getByRole, getByText } = render(
      <DataTable
        columns={cols}
        rows={[]}
        getKey={(r) => r.id}
        status="error"
        error="NATS unreachable"
        onRetry={onRetry}
        empty={{ title: 'Empty', description: 'None' }}
      />,
    );
    expect(getByRole('alert')).toBeTruthy();
    expect(getByText('NATS unreachable')).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders full table rows and invokes selection', () => {
    const onSelect = vi.fn();
    const { getByText } = render(
      <DataTable
        columns={cols}
        rows={[{ id: '1', name: 'nats' }]}
        getKey={(r) => r.id}
        status="ready"
        onSelect={onSelect}
        empty={{ title: 'Empty', description: 'None' }}
      />,
    );
    fireEvent.click(getByText('nats'));
    expect(onSelect).toHaveBeenCalledWith({ id: '1', name: 'nats' });
  });
  it('hides completely empty DataTable columns via hasValue (G7) and builds collision-only actor suffixes (G3)', () => {
    const dynamicCols: readonly TableColumn<Row & { readonly extra?: string }>[] = [
      { key: 'id', header: 'Id', render: (r) => r.id },
      { key: 'extra', header: 'Extra', render: (r) => r.extra ?? '', hasValue: (r) => Boolean(r.extra) },
    ];
    const hidden = render(
      <DataTable
        columns={dynamicCols}
        rows={[{ id: '1', name: 'nats' }]}
        getKey={(r) => r.id}
        empty={{ title: 'Empty', description: 'None' }}
      />,
    );
    expect(hidden.queryByText('Extra')).toBeNull();
    hidden.unmount();

    const labels = buildActorDisplayMap([
      { address: 'agent-bus-codex-aaaa1111', actorKind: 'agent', alias: 'agent-bus-codex' },
      { address: 'agent-bus-codex-bbbb2222', actorKind: 'agent', alias: 'agent-bus-codex' },
      { address: 'ryan-a0532c1405', actorKind: 'operator', operator: { handle: 'ryan', name: 'Ryan' } },
    ]);
    expect(labels.get('agent-bus-codex-aaaa1111')).toBe('agent-bus-codex 1111');
    expect(labels.get('agent-bus-codex-bbbb2222')).toBe('agent-bus-codex 2222');
    expect(labels.get('ryan-a0532c1405')).toBe('@ryan');
  });
});

describe('EnvelopeRow, EnvelopeDetail, KeyValueList, StatusBadge & KillSwitchBanner', () => {
  it('renders EnvelopeRow with button select head, zero middle dots, zero inline actions, and Inspector actions (G2/G4)', () => {
    const env: EnvelopeRecord = {
      id: 'env-1234',
      seq: 1,
      ts: '2026-12-10T14:30:00Z',
      from: 'agent-alpha-9999',
      fromAlias: 'agent-alpha',
      actorKind: 'agent',
      operator: { handle: 'ryan', name: 'Ryan' },
      signatureState: 'signed',
      to: 'ryan',
      room: null,
      thread: null,
      marker: 'QUESTION',
      subject: 'Verify schema',
      body: 'Confirm field parity.',
      needs: 'answer',
      replyTo: null,
      refs: ['doc:protocol'],
      ttl: null,
      expiresAt: null,
      via: ['nats'],
      protocol: null,
      fields: {},
      handled: false,
      timedOut: false,
    };
    const onSelect = vi.fn();
    const onReply = vi.fn();
    const onAck = vi.fn();

    const row = render(
      <EnvelopeRow
        envelope={env}
        displayName="agent-alpha"
        selected={true}
        onSelect={onSelect}
      />,
    );
    expect(row.container.textContent).not.toContain('·');
    expect(row.queryByRole('button', { name: 'Reply' })).toBeNull();
    expect(row.queryByRole('button', { name: 'Ack' })).toBeNull();
    expect(row.getByText('needs answer')).toBeTruthy();
    fireEvent.click(row.getByText('Verify schema'));
    expect(onSelect).toHaveBeenCalledWith('env-1234');
    row.unmount();

    const detail = render(
      <EnvelopeDetail
        envelope={env}
        displayName="agent-alpha"
        canReply={true}
        canAck={canOperatorAck(env, { handle: 'ryan' }, null)}
        onReply={onReply}
        onAck={onAck}
      />,
    );
    expect(detail.getByRole('button', { name: 'Reply' })).toBeTruthy();
    expect(detail.getByRole('button', { name: 'Ack' })).toBeTruthy();
    expect(detail.getByText('signed')).toBeTruthy();
    expect(detail.queryByText('signature verified')).toBeNull();
    detail.unmount();
  });

  it('drops null, empty, and none values in KeyValueList and renders plain StatusBadge as bare text', () => {
    const kv = render(
      <KeyValueList
        items={[
          { term: 'Present', value: 'yes' },
          { term: 'Needs', value: 'none' },
          { term: 'Empty', value: '' },
          { term: 'Missing', value: null },
        ]}
      />,
    );
    expect(kv.getByText('Present')).toBeTruthy();
    expect(kv.queryByText('Needs')).toBeNull();
    expect(kv.queryByText('Empty')).toBeNull();
    expect(kv.queryByText('Missing')).toBeNull();
    kv.unmount();

    const sb = render(<StatusBadge<'active' | 'paused'> value="active" tones={{ active: 'plain', paused: 'bad' }} />);
    expect(sb.container.querySelector('.badge')).toBeNull();
    expect(sb.getByText('active')).toBeTruthy();
    sb.unmount();
  });

  it('requires two-step inline confirmation before resuming ALL adapters and renders reason', () => {
    const onResume = vi.fn();
    const { getByRole, container } = render(
      <KillSwitchBanner
        pausedAdapters={[
          {
            adapter: 'ALL',
            paused: true,
            pausedViaAll: false,
            pausedSince: '2026-12-10T14:02:00Z',
            pausedBy: 'alice',
            reason: 'maintenance window',
          },
        ]}
        mode="operator"
        busy={false}
        onResume={onResume}
      />,
    );
    expect(container.textContent).toContain('maintenance window');
    fireEvent.click(getByRole('button', { name: 'Resume' }));
    expect(onResume).not.toHaveBeenCalled();
    fireEvent.click(getByRole('button', { name: 'Resume all' }));
    expect(onResume).toHaveBeenCalledWith('ALL');
  });

  it('applies DataTable fit mode only for <= 3 visible columns (R2)', () => {
    interface Row {
      readonly id: string;
      readonly a: string;
      readonly b: string;
      readonly c: string;
    }
    const narrow = render(
      <DataTable<Row>
        columns={[
          { key: 'id', header: 'Adapter', render: (r) => r.id },
          { key: 'a', header: 'State', render: (r) => r.a },
        ]}
        rows={[{ id: 'nats', a: 'active', b: '', c: '' }]}
        getKey={(r) => r.id}
        empty={{ title: 'Empty', description: 'None' }}
      />,
    );
    expect(narrow.container.querySelector('table')?.classList.contains('data-table--fit')).toBe(true);
    narrow.unmount();

    const wide = render(
      <DataTable<Row>
        columns={[
          { key: 'id', header: 'Id', render: (r) => r.id },
          { key: 'a', header: 'A', render: (r) => r.a },
          { key: 'b', header: 'B', render: (r) => r.b },
          { key: 'c', header: 'C', render: (r) => r.c },
        ]}
        rows={[{ id: '1', a: 'a', b: 'b', c: 'c' }]}
        getKey={(r) => r.id}
        empty={{ title: 'Empty', description: 'None' }}
      />,
    );
    expect(wide.container.querySelector('table')?.classList.contains('data-table--fit')).toBe(false);
    wide.unmount();
  });

  it('hides Mailbox in RoomRail when bridge has no identity and lazily triggers archived load (R1)', () => {
    const onExpandArchived = vi.fn();
    const view = render(
      <RoomRail
        open={true}
        hasIdentity={false}
        scope={{ kind: 'room', name: 'ops' }}
        inboxUnread={0}
        openRequestsCount={0}
        timeoutsCount={0}
        rooms={[
          { name: 'ops', owner: 'a', purpose: null, isPrivate: false, state: 'open', archivedAt: null, refs: [], membersKnown: true, members: [], viewers: [] },
        ]}
        archivedCount={2}
        roomUnread={{}}
        directPeers={[]}
        mode="readonly"
        onSelectScope={() => {}}
        onExpandArchived={onExpandArchived}
      />,
    );
    expect(view.queryByText('Mailbox')).toBeNull();
    expect(view.queryByText('Inbox')).toBeNull();
    expect(view.getByText('#ops')).toBeTruthy();
    const details = view.container.querySelector('details');
    expect(details).toBeTruthy();
    if (details) {
      details.open = true;
      fireEvent(details, new Event('toggle'));
    }
    expect(onExpandArchived).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('restores focus to the opening trigger when Inspector closes', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open row';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const view = render(
      <Inspector title="Detail" onClose={() => {}}>
        <p>Body</p>
      </Inspector>,
    );
    const closeBtn = view.getByRole('button', { name: 'Close inspector' });
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);

    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('renders ActorName with display name, tone, and full address in title attribute (H2)', () => {
    const view = render(
      <ActorName
        displayName="portable-ui-cli"
        actorKind="agent"
        operator={{ handle: 'ryan', name: 'Ryan Helms' }}
        addressTitle="portable-ui-cli-513dec1e89"
      />,
    );
    const el = view.container.querySelector('.actor-name');
    expect(el?.getAttribute('title')).toBe('portable-ui-cli-513dec1e89');
    expect(view.getByText('portable-ui-cli')).toBeTruthy();
    expect(view.getByText('operator @ryan')).toBeTruthy();
    view.unmount();
  });

  it('supports thread focus URL round-trip, Show thread action, and ViewHeader Clear (Cycle 3 B)', () => {
    const parsed = parseHashRoute('#/trace/room/ops-triage?thread=cycle-1-sync');
    expect(parsed.trace).toEqual({ kind: 'room', name: 'ops-triage' });
    expect(parsed.params['thread']).toBe('cycle-1-sync');
    expect(buildHashRoute(parsed)).toBe('#/trace/room/ops-triage?thread=cycle-1-sync');

    const onShowThread = vi.fn();
    const env: EnvelopeRecord = {
      id: 'env-t1',
      seq: 1,
      ts: '2026-12-10T14:30:00Z',
      from: 'alpha-1111',
      fromAlias: 'alpha',
      actorKind: 'agent',
      operator: null,
      signatureState: 'signed',
      to: 'ops-triage',
      room: 'ops-triage',
      thread: 'cycle-1-sync',
      marker: 'PROGRESS',
      subject: 'Thread test',
      body: 'Body',
      needs: 'none',
      replyTo: null,
      refs: [],
      ttl: null,
      expiresAt: null,
      via: ['nats'],
      protocol: null,
      fields: {},
      handled: false,
      timedOut: false,
    };
    const detail = render(
      <EnvelopeDetail envelope={env} displayName="alpha" onShowThread={onShowThread} />,
    );
    // J2: mono slug + Show thread button shown when inactive; J4: Delivery omitted by default
    expect(detail.getByText('cycle-1-sync')).toBeTruthy();
    expect(detail.queryByText('Delivery')).toBeNull();
    const btn = detail.getByRole('button', { name: 'Show thread' });
    fireEvent.click(btn);
    expect(onShowThread).toHaveBeenCalledWith('cycle-1-sync');
    detail.unmount();

    // J2: Show thread hidden when that thread is already the active filter; J4: Delivery shown when showDelivery=true
    const filteredDetail = render(
      <EnvelopeDetail
        envelope={env}
        displayName="alpha"
        showDelivery={true}
        activeThreadFilter="cycle-1-sync"
        onShowThread={onShowThread}
      />,
    );
    expect(filteredDetail.getByText('cycle-1-sync')).toBeTruthy();
    expect(filteredDetail.queryByRole('button', { name: 'Show thread' })).toBeNull();
    expect(filteredDetail.getByText('Delivery')).toBeTruthy();
    filteredDetail.unmount();

    const onClearThread = vi.fn();
    const activeHeader = render(
      <ViewHeader title="#ops-triage" threadFilter="cycle-1-sync" onClearThread={onClearThread} />,
    );
    expect(activeHeader.container.textContent).toContain('Thread');
    expect(activeHeader.getByText('cycle-1-sync')).toBeTruthy();
    fireEvent.click(activeHeader.getByRole('button', { name: 'Clear' }));
    expect(onClearThread).toHaveBeenCalledTimes(1);
    activeHeader.unmount();

    const inactiveHeader = render(<ViewHeader title="#ops-triage" />);
    expect(inactiveHeader.queryByText('Clear')).toBeNull();
    expect(inactiveHeader.container.querySelector('.view-header__thread')).toBeNull();
    inactiveHeader.unmount();
  });

  it('omits empty detail sections in RoomDetail and ExtensionDetail and resolves actors (Cycle 3 A)', () => {
    const resolved = resolveActors(
      ['alpha-1111', 'ryan-2222'],
      [
        {
          address: 'alpha-1111',
          agentName: 'alpha',
          alias: 'alpha-claude',
          host: 'claude',
          actorKind: 'agent',
          operator: null,
          repository: null,
          active: true,
          leaseUntil: null,
          presence: null,
          viewingRoom: null,
          collisionPolicy: null,
          sessionFingerprint: null,
          metadata: {},
        },
        {
          address: 'ryan-2222',
          agentName: null,
          alias: 'ryan',
          host: 'console',
          actorKind: 'operator',
          operator: { handle: 'ryan', name: 'Ryan' },
          repository: null,
          active: true,
          leaseUntil: null,
          presence: null,
          viewingRoom: null,
          collisionPolicy: null,
          sessionFingerprint: null,
          metadata: {},
        },
      ],
    );
    expect(resolved.get('alpha-1111')?.displayName).toBe('alpha-claude');
    expect(resolved.get('ryan-2222')?.displayName).toBe('@ryan');

    const emptyRoom: RoomRecord = {
      name: 'quiet',
      owner: 'alpha-1111',
      purpose: 'Quiet room',
      isPrivate: true,
      state: 'open',
      archivedAt: null,
      refs: [],
      membersKnown: false,
      members: [],
      viewers: [],
    };
    const rView = render(<RoomDetail room={emptyRoom} identities={[]} mode="readonly" />);
    expect(rView.queryByText('Members')).toBeNull();
    expect(rView.queryByText('Viewers')).toBeNull();
    rView.unmount();

    const extView = render(
      <ExtensionDetail
        extension={{ name: 'tap', type: 'wiretap', mode: 'tap', state: 'running', checkpoint: 4, lag: 0, dlqCount: 0 }}
        detailStatus="ready"
        detail={{ name: 'tap', health: { 'Events written': '4' }, dlq: [] }}
        detailError={null}
        mode="readonly"
        busy={false}
        onRetry={() => {}}
        onPause={() => {}}
        onResume={() => {}}
      />,
    );
    expect(extView.getByText('Health')).toBeTruthy();
    expect(extView.queryByText('Dead letter queue')).toBeNull();
    extView.unmount();

    // Cycle 4: healthy extension with zero health keys and empty DLQ displays factual quiet line
    const quietExtView = render(
      <ExtensionDetail
        extension={{ name: 'slack', type: 'slack', mode: 'bridge', state: 'running', checkpoint: 12, lag: 0, dlqCount: 0 }}
        detailStatus="ready"
        detail={{ name: 'slack', health: {}, dlq: [] }}
        detailError={null}
        mode="readonly"
        busy={false}
        onRetry={() => {}}
        onPause={() => {}}
        onResume={() => {}}
      />,
    );
    expect(quietExtView.getByText('No faults or dead letters.')).toBeTruthy();
    quietExtView.unmount();
  });

  it('renders EnrollmentPage with non-prefilled approve template and RecordsPage without fabricated sink (Cycle 4)', () => {
    const prevSnap = snapshotSignal.value;
    const prevStatus = loadStatusSignal.value;
    const prevRoute = routeSignal.value;
    try {
      loadStatusSignal.value = 'ready';
      snapshotSignal.value = {
        ts: '2026-12-11T00:25:00Z',
        ready: true,
        connected: true,
        lastSyncAt: '2026-12-11T00:25:00Z',
        lastError: null,
        mode: 'readonly',
        actingOperator: null,
        sourceKind: 'mcp',
        wiretapConfigured: false,
        archivedRoomsCount: 0,
        status: { version: '2.3.6', busMode: 'nats', routes: ['nats'], endpointHost: '127.0.0.1:4222', identity: null },
        adapters: [],
        service: { state: 'running', startedAt: '2026-12-11T00:00:00Z', uptime: null, healthy: true },
        updates: { currentVersion: '2.3.6', latestVersion: null, updateAvailable: false },
        identities: [
          {
            address: 'alpha-1111',
            agentName: 'alpha',
            alias: 'alpha',
            host: 'claude',
            actorKind: 'agent',
            operator: null,
            repository: null,
            active: true,
            leaseUntil: null,
            presence: null,
            viewingRoom: null,
            collisionPolicy: null,
            sessionFingerprint: null,
            metadata: {},
          },
        ],
        rooms: [],
        envelopes: [],
        openRequestIds: [],
        timeoutIds: [],
        records: [
          {
            id: 'rec-uuid-7777',
            marker: 'HANDOFF',
            subject: 'Handoff schema check',
            from: 'alpha-1111',
            targetIssue: 'item-77',
            targetFrom: 'subject',
            state: 'claimed',
            claimedBy: 'alpha-1111',
            leaseUntil: '2026-12-11T01:00:00Z',
            updatedAt: '2026-12-11T00:20:00Z',
            refs: ['doc:web-ui'],
            attempts: 1,
            lastError: null,
          },
        ],
        protocol: { head: null, versions: [], adoption: [] },
        extensions: [],
        enrollment: {
          autoApprove: { state: 'on', ruleCount: 2 },
          pending: [
            {
              id: 'req-uuid-8888',
              requester: 'worker-delta',
              host: null,
              fingerprint: 'amber-cedar-delta-echo-frost-grove-haven-ivory',
              adapters: ['nats'],
              requestedAt: '2026-12-11T00:10:00Z',
              expiresAt: null,
            },
          ],
        },
        doctor: null,
      };

      routeSignal.value = {
        tab: 'enrollment',
        trace: { kind: 'inbox' },
        selection: { kind: 'enroll', id: 'req-uuid-8888' },
        params: {},
      };
      const enrollView = render(<EnrollmentPage />);
      expect(enrollView.getByText('Auto-approve on')).toBeTruthy();
      expect(enrollView.getByText('2 rules')).toBeTruthy();
      expect(enrollView.container.textContent?.toLowerCase()).not.toContain('release');
      expect(enrollView.queryByText('Host')).toBeNull();
      expect(enrollView.getByText('agent-bus enroll approve <words the requester read to you>')).toBeTruthy();
      expect(enrollView.container.textContent).not.toContain('enroll approve req-uuid-8888');
      expect(enrollView.container.textContent).not.toContain('enroll approve amber-cedar');
      expect(enrollView.getByText('Adapters')).toBeTruthy();
      enrollView.unmount();

      // K4: <Time> / formatAbsoluteTime shows HH:MM for today and "Mon D, HH:MM" for other dates
      const todayRef = new Date(2026, 11, 10, 15, 0, 0);
      const sameDayTs = new Date(2026, 11, 10, 9, 5, 0).toISOString();
      const prevDayTs = new Date(2026, 11, 9, 19, 0, 0).toISOString();
      expect(formatAbsoluteTime(sameDayTs, todayRef)).toBe('09:05');
      expect(formatAbsoluteTime(prevDayTs, todayRef)).toBe('Dec 9, 19:00');

      routeSignal.value = {
        tab: 'records',
        trace: { kind: 'inbox' },
        selection: { kind: 'record', id: 'rec-uuid-7777' },
        params: {},
      };
      const recView = render(<RecordsPage />);
      expect(recView.queryByText('Sink')).toBeNull();
      expect(recView.getAllByText('Handoff schema check').length).toBeGreaterThanOrEqual(1);
      expect(recView.getByText('HANDOFF')).toBeTruthy();
      expect(recView.getByText('item-77')).toBeTruthy();
      expect(recView.getByText('From')).toBeTruthy();
      expect(recView.getByText('Target from')).toBeTruthy();
      recView.unmount();
    } finally {
      snapshotSignal.value = prevSnap;
      loadStatusSignal.value = prevStatus;
      routeSignal.value = prevRoute;
    }
  });

  it('middle-truncates rail labels preserving tails, sorts by activity, and caps Direct at 8 with Show all disclosure (S1 + S2)', () => {
    const mkEnv = (id: string, ts: string, from: string, room: string | null, fromAlias = from): EnvelopeRecord => ({
      id,
      seq: 1,
      ts,
      from,
      fromAlias,
      actorKind: 'agent',
      operator: null,
      signatureState: 'signed',
      to: room ?? 'ryan',
      room,
      thread: null,
      marker: 'PROGRESS',
      subject: 'Sub',
      body: 'Body',
      needs: 'none',
      replyTo: null,
      refs: [],
      ttl: null,
      expiresAt: null,
      via: ['nats'],
      protocol: null,
      fields: {},
      handled: false,
      timedOut: false,
    });

    const mkRoom = (name: string): RoomRecord => ({
      name,
      owner: 'alpha',
      purpose: null,
      isPrivate: false,
      state: 'open',
      archivedAt: null,
      refs: [],
      membersKnown: false,
      members: [],
      viewers: [],
    });

    const rooms = [
      mkRoom('arch-chat'),
      mkRoom('debate-cycle-1796935142'),
      mkRoom('debate-cycle-1796935889'),
    ];
    const envelopes: EnvelopeRecord[] = [
      mkEnv('r1', '2026-12-10T10:00:00Z', 'alpha', 'arch-chat'),
      mkEnv('r2', '2026-12-10T12:00:00Z', 'alpha', 'debate-cycle-1796935889'),
      mkEnv('r3', '2026-12-10T11:00:00Z', 'alpha', 'debate-cycle-1796935142'),
    ];
    // 10 distinct direct peers with timestamps ascending (peer-09 is most recent)
    for (let i = 0; i < 10; i++) {
      const hex = String(1000 + i);
      envelopes.push(
        mkEnv(
          `d-${i}`,
          `2026-12-10T10:${String(i).padStart(2, '0')}:00Z`,
          `agent-bus-antigravity-aaaa00${hex}`,
          null,
          'agent-bus-antigravity',
        ),
      );
    }

    const sorted = sortRoomsByActivity(rooms, envelopes);
    expect(sorted.map((r) => r.name)).toEqual([
      'debate-cycle-1796935889',
      'debate-cycle-1796935142',
      'arch-chat',
    ]);

    const directs = directPeers(envelopes, []);
    expect(directs).toHaveLength(10);
    // Most recently active direct peer is first
    expect(directs[0]?.peer).toBe('agent-bus-antigravity-aaaa001009');

    const railView = render(
      <RoomRail
        open={true}
        hasIdentity={false}
        scope={{ kind: 'room', name: 'debate-cycle-1796935889' }}
        inboxUnread={0}
        openRequestsCount={0}
        timeoutsCount={0}
        rooms={sorted}
        archivedCount={0}
        roomUnread={{}}
        directPeers={directs}
        mode="readonly"
        onSelectScope={() => {}}
      />,
    );

    // S1: middle-truncated room names preserve distinct numeric suffixes + full title
    const roomBtn = railView.container.querySelector('button[title="#debate-cycle-1796935889"]');
    expect(roomBtn).toBeTruthy();
    expect(roomBtn?.textContent).toContain('5889');
    expect(roomBtn?.textContent).toContain('…');

    // S1: middle-truncated suffixed direct peer preserves G3 collision suffix
    const directBtn = railView.container.querySelector('button[title="agent-bus-antigravity 1009"]');
    expect(directBtn).toBeTruthy();
    expect(directBtn?.textContent).toContain('1009');

    // S2: Direct capped at 8 visible outside disclosure, plus Show all (10) disclosure with remaining 2
    const directSection = railView.container.querySelector('section[aria-label="Direct"]');
    const topLevelDirectBtns = directSection?.querySelectorAll(':scope > button.rail-item');
    expect(topLevelDirectBtns?.length).toBe(8);
    expect(directSection?.querySelector('summary')?.textContent).toContain('Show all (10)');
    expect(directSection?.querySelectorAll('details button.rail-item').length).toBe(2);
    railView.unmount();
  });
});
