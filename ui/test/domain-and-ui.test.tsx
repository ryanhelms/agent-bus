import { fireEvent, render } from '@testing-library/preact';
import { describe, expect, it, vi } from 'vitest';
import {
  buildActorDisplayMap,
  buildHashRoute,
  canOperatorAck,
  formatRoomPresence,
  isLagging,
  middleTruncate,
  parseHashRoute,
  priorityOf,
} from '../src/domain/selectors';
import type { EnvelopeRecord, RoomRecord } from '../src/domain/types';
import { DataTable, type TableColumn } from '../src/molecules/DataTable';
import { EnvelopeRow } from '../src/molecules/EnvelopeRow';
import { KeyValueList } from '../src/molecules/KeyValueList';
import { StatusBadge } from '../src/molecules/StatusBadge';
import { EnvelopeDetail } from '../src/organisms/EnvelopeDetail';
import { KillSwitchBanner } from '../src/organisms/KillSwitchBanner';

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

  it('requires two-step inline confirmation before resuming ALL adapters', () => {
    const onResume = vi.fn();
    const { getByRole } = render(
      <KillSwitchBanner
        pausedAdapters={[
          { adapter: 'ALL', paused: true, pausedSince: '2026-12-10T14:02:00Z', pausedBy: 'alice', reason: 'test' },
        ]}
        mode="operator"
        busy={false}
        onResume={onResume}
      />,
    );
    fireEvent.click(getByRole('button', { name: 'Resume' }));
    expect(onResume).not.toHaveBeenCalled();
    fireEvent.click(getByRole('button', { name: 'Resume all' }));
    expect(onResume).toHaveBeenCalledWith('ALL');
  });
});
