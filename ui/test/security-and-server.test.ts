import { describe, expect, it, vi } from 'vitest';
import { resolveAction } from '../server/actions.js';
import type { BusSource } from '../server/bus-source.js';
import { loadConfig, resolveRequestOperator } from '../server/config.js';
import { BusBridgeFacade } from '../server/facade.js';
import { scrubText } from '../server/scrub.js';

describe('server security & operator attribution', () => {
  it('defaults to readonly mode and refuses operator mode without configured operator identity', () => {
    const ro = loadConfig({});
    expect(ro.mode).toBe('readonly');
    expect(ro.wiretapPath).toBeNull();

    expect(() => loadConfig({ AGENT_BUS_UI_MODE: 'operator' })).toThrow(/requires AGENT_BUS_OPERATOR_HANDLE/);
  });

  it('never trusts Basic auth usernames or request body handles when proxy trust is off', () => {
    const cfg = loadConfig({
      AGENT_BUS_UI_MODE: 'operator',
      AGENT_BUS_OPERATOR_HANDLE: 'configured-op',
      AGENT_BUS_OPERATOR_NAME: 'Configured Operator',
    });

    const spoofedHeaders = {
      authorization: `Basic ${Buffer.from('attacker:pass').toString('base64')}`,
      'x-forwarded-user': 'spoofed-header',
    };
    const resolved = resolveRequestOperator(cfg, spoofedHeaders);
    expect(resolved).toEqual({ handle: 'configured-op', name: 'Configured Operator' });

    const { args } = resolveAction(
      'send',
      'operator',
      { to: 'agent-a', body: 'hello', handle: 'spoofed-body', operator_handle: 'spoofed-body' },
      resolved,
    );
    expect(args).toContain('configured-op');
    expect(args).not.toContain('spoofed-body');
    expect(args).not.toContain('attacker');
  });

  it('honours proxy operator header ONLY when AGENT_BUS_UI_TRUST_PROXY=1', () => {
    const untrusted = loadConfig({
      AGENT_BUS_UI_MODE: 'operator',
      AGENT_BUS_OPERATOR_HANDLE: 'fallback',
      AGENT_BUS_UI_OPERATOR_HEADER: 'x-remote-user',
      AGENT_BUS_UI_TRUST_PROXY: '0',
    });
    expect(resolveRequestOperator(untrusted, { 'x-remote-user': 'alice' })?.handle).toBe('fallback');

    const trusted = loadConfig({
      AGENT_BUS_UI_MODE: 'operator',
      AGENT_BUS_UI_TRUST_PROXY: '1',
      AGENT_BUS_UI_OPERATOR_HEADER: 'x-remote-user',
    });
    expect(resolveRequestOperator(trusted, { 'x-remote-user': 'alice' })).toEqual({
      handle: 'alice',
      name: 'alice',
    });
  });

  it('enforces 403 in readonly mode for all mutating actions and 400 for CLI-only actions', () => {
    const operatorActions = [
      'presence',
      'send',
      'reply',
      'ack',
      'room_create',
      'room_invite',
      'room_archive',
      'adapter_pause',
      'adapter_resume',
      'extension_pause',
      'extension_resume',
      'protocol_reload',
    ];
    for (const action of operatorActions) {
      expect(() => resolveAction(action, 'readonly', {}, null)).toThrow(/requires operator mode/);
    }

    // doctor is allowed in readonly
    const doc = resolveAction('doctor', 'readonly', { offline: true }, null);
    expect(doc.args).toEqual(['doctor', '--offline']);

    // CLI-only actions are rejected even in operator mode
    const op = { handle: 'alice', name: 'Alice' };
    for (const forbidden of ['enroll_approve', 'protocol_publish', 'extension_dlq_purge', 'records_claim']) {
      expect(() => resolveAction(forbidden, 'operator', {}, op)).toThrow(/Unknown action/);
    }
  });

  it('supports v2.3.1 ALL adapter pause/resume kill switch', () => {
    const op = { handle: 'alice', name: 'Alice' };
    expect(resolveAction('adapter_pause', 'operator', { adapter: 'ALL', reason: 'maintenance' }, op).args).toEqual([
      'pause',
      'ALL',
      '--reason',
      'maintenance',
    ]);
    expect(resolveAction('adapter_resume', 'operator', { adapter: 'ALL' }, op).args).toEqual(['resume', 'ALL']);
  });

  it('never calls identity_ensure or mutating tools during readonly refreshAll', async () => {
    const called: string[] = [];
    const mockSource: BusSource = {
      kind: 'mcp',
      start: async () => {},
      stop: async () => {},
      onResourceUpdated: () => () => {},
      callTool: vi.fn(async (name: string) => {
        called.push(name);
        if (name === 'status') return { version: '2.3.1', adapters: { nats: { paused: false } }, routes: ['nats'] };
        return [];
      }) as BusSource['callTool'],
      runCli: vi.fn(async () => ({})) as BusSource['runCli'],
    };

    const cfg = loadConfig({ AGENT_BUS_UI_MODE: 'readonly' });
    const facade = new BusBridgeFacade(cfg, mockSource);
    await facade.refreshAll();

    expect(called).not.toContain('identity_ensure');
    expect(called).toContain('status');
    expect(called).toContain('identity_list');
    expect(facade.getSnapshot().mode).toBe('readonly');
  });

  it('scrubs tokens and auth headers cleanly', () => {
    const fakeTok = ['ab', '_', '0123456789abcdef', '0123456789abcdef'].join('');
    const fakeBearer = ['Bearer ', 'syntheticTokenValue12345'].join('');
    const raw = `Authorization: ${fakeBearer} token=${fakeTok}`;
    const scrubbed = scrubText(raw);
    expect(scrubbed).not.toContain('syntheticTokenValue12345');
    expect(scrubbed).not.toContain(fakeTok);
  });

  it('joins operator attribution dynamically at snapshot read time after identities refresh (G1)', async () => {
    let identitiesLoaded = false;
    const mockSource: BusSource = {
      kind: 'mcp',
      start: async () => {},
      stop: async () => {},
      onResourceUpdated: () => () => {},
      callTool: vi.fn(async (name: string) => {
        if (name === 'status') return { version: '2.3.2', adapters: { local: { paused: false } }, routes: ['local'] };
        if (name === 'inbox') {
          return [
            {
              id: 'env-op-early',
              ts: '2026-12-10T18:00:00Z',
              from: 'ryan-a0532c1405',
              to: 'ops-triage',
              room: 'ops-triage',
              marker: 'PROGRESS',
              subject: 'Status check',
              body: 'Ingested before identity_list loaded',
              session_auth: { id: 'sess1', sig: 'sig123' },
            },
          ];
        }
        if (name === 'identity_list') {
          if (!identitiesLoaded) return [];
          return [
            {
              address: 'ryan-a0532c1405',
              alias: 'ryan',
              host: 'console',
              actor_kind: 'operator',
              operator: { handle: 'ryan', name: 'Ryan Helms' },
              lease_active: true,
            },
          ];
        }
        return [];
      }) as BusSource['callTool'],
      runCli: vi.fn(async () => ({})) as BusSource['runCli'],
    };

    const cfg = loadConfig({ AGENT_BUS_UI_MODE: 'readonly' });
    const facade = new BusBridgeFacade(cfg, mockSource);

    // First refresh: inbox ingested while identity_list is empty
    await facade.refreshAll();
    const before = facade.getSnapshot().envelopes.find((e) => e.id === 'env-op-early');
    expect(before?.actorKind).toBe('agent');

    // Second refresh: identity_list returns operator -> snapshot joins operator dynamically!
    identitiesLoaded = true;
    await facade.refreshAll();
    const after = facade.getSnapshot().envelopes.find((e) => e.id === 'env-op-early');
    expect(after?.actorKind).toBe('operator');
    expect(after?.operator?.handle).toBe('ryan');
  });

  it('reports signed vs verified signatureState truthfully without fabricating verification (G2)', async () => {
    const mockSource: BusSource = {
      kind: 'mcp',
      start: async () => {},
      stop: async () => {},
      onResourceUpdated: () => () => {},
      callTool: vi.fn(async (name: string) => {
        if (name === 'status') return { version: '2.3.2', adapters: { local: { paused: false } }, routes: ['local'] };
        if (name === 'inbox') {
          return [
            { id: 'e-none', ts: '2026-12-10T18:00:00Z', from: 'a', to: 'b', marker: 'NOTE', subject: 'A', body: 'a' },
            {
              id: 'e-signed',
              ts: '2026-12-10T18:00:01Z',
              from: 'a',
              to: 'b',
              marker: 'NOTE',
              subject: 'B',
              body: 'b',
              session_auth: { id: 's1', sig: 'rawsig' },
            },
            {
              id: 'e-verified',
              ts: '2026-12-10T18:00:02Z',
              from: 'a',
              to: 'b',
              marker: 'NOTE',
              subject: 'C',
              body: 'c',
              session_auth: { id: 's1', sig: 'rawsig', verified: true },
            },
          ];
        }
        return [];
      }) as BusSource['callTool'],
      runCli: vi.fn(async () => ({})) as BusSource['runCli'],
    };

    const facade = new BusBridgeFacade(loadConfig({ AGENT_BUS_UI_MODE: 'readonly' }), mockSource);
    await facade.refreshAll();
    const byId = new Map(facade.getSnapshot().envelopes.map((e) => [e.id, e]));
    expect(byId.get('e-none')?.signatureState).toBe('none');
    expect(byId.get('e-signed')?.signatureState).toBe('signed');
    expect(byId.get('e-verified')?.signatureState).toBe('verified');
  });
});
