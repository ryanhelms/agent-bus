import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AskCollisionPolicy,
  COLLISION_POLICIES,
  COLLISION_POLICY_NAMES,
  IdentityCollisionPolicy,
  NameCollisionPolicy,
  SeparateCollisionPolicy,
  SharedCollisionPolicy,
  getCollisionPolicy,
} from '../lib/identity-policy.mjs';

describe('COLLISION_POLICIES registry & getCollisionPolicy', () => {
  it('exposes a frozen table of all 4 strategies and rejects unknown or prototype names', () => {
    assert.ok(Object.isFrozen(COLLISION_POLICIES));
    assert.deepEqual(COLLISION_POLICY_NAMES, ['separate', 'shared', 'ask', 'name']);

    assert.ok(getCollisionPolicy() instanceof SeparateCollisionPolicy);
    assert.ok(getCollisionPolicy(undefined) instanceof SeparateCollisionPolicy);
    assert.ok(getCollisionPolicy('separate') instanceof SeparateCollisionPolicy);
    assert.ok(getCollisionPolicy('shared') instanceof SharedCollisionPolicy);
    assert.ok(getCollisionPolicy('ask') instanceof AskCollisionPolicy);
    assert.ok(getCollisionPolicy('name') instanceof NameCollisionPolicy);

    for (const policy of Object.values(COLLISION_POLICIES)) {
      assert.ok(policy instanceof IdentityCollisionPolicy);
      assert.ok(Object.isFrozen(policy));
    }

    for (const bad of ['unknown', 'toString', 'constructor', '__proto__', 'valueOf', 123]) {
      assert.throws(() => getCollisionPolicy(bad), { code: 'bad_config' });
    }
  });

  it('base IdentityCollisionPolicy throws bad_config for abstract methods', () => {
    const base = new IdentityCollisionPolicy();
    assert.throws(() => base.name, { code: 'bad_config' });
    assert.throws(() => base.resolveCandidate({}), { code: 'bad_config' });
    assert.throws(() => base.validMailbox('a', 'b'), { code: 'bad_config' });
  });
});

describe('SeparateCollisionPolicy', () => {
  const policy = getCollisionPolicy('separate');

  it('reports capability flags accurately', () => {
    assert.equal(policy.name, 'separate');
    assert.equal(policy.requiresAckClaims(), false);
    assert.equal(policy.allowsNamedJoin(), false);
    assert.equal(policy.allowsTakeover(), true);
  });

  it('allocates independent mailboxes, preserves first standalone legacy flag, and refuses named join', () => {
    const first = policy.resolveCandidate({
      principal: 'operator',
      sessionId: 'sess-1',
      address: 'work-cli-1111111111',
      alias: 'work-cli',
      active: [],
      standalone: true,
    });
    assert.deepEqual(first, {
      policy: 'separate',
      address: 'work-cli-1111111111',
      alias: 'work-cli',
      mailbox: 'work-cli-1111111111',
      needs_name: false,
      legacy: true,
    });

    // Second standalone session for same principal does not become legacy
    const second = policy.resolveCandidate({
      principal: 'operator',
      sessionId: 'sess-2',
      address: 'work-cli-2222222222',
      alias: 'work-cli',
      active: [{ id: 'sess-1', ...first, principal: 'operator' }],
      standalone: true,
    });
    assert.equal(second.legacy, false);
    assert.equal(second.needs_name, false);
    assert.equal(second.mailbox, 'work-cli-2222222222');

    // Leaving a previous `name` policy returns to the session's own address mailbox
    const leftName = policy.resolveCandidate({
      principal: 'bob',
      sessionId: 'sess-3',
      existing: { address: 'bob-3333333333', alias: 'bob', mailbox: 'bob', policy: 'name' },
      active: [],
    });
    assert.equal(leftName.mailbox, 'bob-3333333333');
    assert.equal(leftName.policy, 'separate');

    assert.throws(
      () => policy.resolveCandidate({ sessionId: 'sess-4', explicitJoin: 'other' }),
      { code: 'shared_forbidden' },
    );
  });

  it('validates only the session own address as its mailbox', () => {
    assert.equal(policy.validMailbox('alice', 'alice-111', { address: 'alice-111' }), true);
    assert.equal(policy.validMailbox('alice', 'alice-222', { address: 'alice-111', sameGroup: true }), false);
    assert.equal(policy.validMailbox('alice', 'alice', { sameGroup: true }), false);
    assert.equal(policy.validMailbox('alice', '', { address: '' }), false);
  });

  it('resolves lookup matches with live lease precedence, MRU fallback, and legacy principal priority', () => {
    const now = 100_000;
    const entries = [
      { address: 'dev-1', alias: 'dev', mailbox: 'dev-1', principal: 'bob', policy: 'separate', lease: { until: now + 5000 } },
      { address: 'dev-2', alias: 'dev', mailbox: 'dev-2', principal: 'bob', policy: 'separate', lease: { until: now + 8000 } },
    ];
    // Exact address match
    assert.deepEqual(policy.lookupMatches('dev-1', entries, { time: now }), [entries[0]]);
    // Two live sessions both returned (caller detects ambiguity)
    assert.equal(policy.lookupMatches('dev', entries, { time: now }).length, 2);
    // One live, one expired -> live wins
    const oneLive = [
      { ...entries[0], lease: { until: now - 1000 } },
      { ...entries[1], lease: { until: now + 5000 } },
    ];
    assert.deepEqual(policy.lookupMatches('dev', oneLive, { time: now }), [oneLive[1]]);
    // Both expired -> most recently used wins
    const bothExpired = [
      { ...entries[0], lease: { until: now - 5000 } },
      { ...entries[1], lease: { until: now - 1000 } },
    ];
    assert.deepEqual(policy.lookupMatches('dev', bothExpired, { time: now }), [bothExpired[1]]);
    // Role name returns empty
    assert.deepEqual(policy.lookupMatches('reviewers', entries, { isRole: (n) => n === 'reviewers' }), []);
    // Legacy principal entry wins
    const withLegacy = [
      { address: 'op-1', alias: 'op', mailbox: 'op-1', principal: 'operator', policy: 'separate', legacy: true, lease: { until: now - 1000 } },
      { address: 'op-2', alias: 'op', mailbox: 'op-2', principal: 'operator', policy: 'separate', legacy: false, lease: { until: now + 5000 } },
    ];
    assert.deepEqual(policy.lookupMatches('operator', withLegacy, { time: now }), [withLegacy[0]]);
  });
});

describe('SharedCollisionPolicy', () => {
  const policy = getCollisionPolicy('shared');

  it('reports capability flags accurately', () => {
    assert.equal(policy.name, 'shared');
    assert.equal(policy.requiresAckClaims(), true);
    assert.equal(policy.allowsNamedJoin(), true);
    assert.equal(policy.allowsTakeover(), true);
  });

  it('pools authorized same-group sessions, enforces group boundary, and supports explicit join', () => {
    const anchor = {
      id: 'sess-1',
      address: 'coord-1111111111',
      alias: 'coordination',
      mailbox: 'coord-1111111111',
      policy: 'shared',
      principal: 'owner',
      needs_name: false,
    };

    // First session with no colliding peer starts its own mailbox
    const solo = policy.resolveCandidate({
      principal: 'owner',
      sessionId: 'sess-1',
      address: 'coord-1111111111',
      alias: 'coordination',
      active: [],
    });
    assert.equal(solo.mailbox, 'coord-1111111111');
    assert.equal(solo.needs_name, false);

    // Same-group second session with colliding alias joins anchor mailbox
    const pooled = policy.resolveCandidate({
      principal: 'owner',
      sessionId: 'sess-2',
      address: 'coord-2222222222',
      alias: 'coordination',
      active: [anchor],
    });
    assert.equal(pooled.mailbox, 'coord-1111111111');
    assert.equal(pooled.needs_name, false);

    // Different-group session colliding on alias is forced to rename (`needs_name: true`)
    const outsider = policy.resolveCandidate({
      principal: 'mallory',
      sessionId: 'sess-3',
      address: 'coord-3333333333',
      alias: 'coordination',
      active: [anchor],
    });
    assert.equal(outsider.mailbox, 'coord-3333333333');
    assert.equal(outsider.needs_name, true);

    // Existing `needs_name: true` persists until explicit rename
    const stillNeedsName = policy.resolveCandidate({
      principal: 'mallory',
      sessionId: 'sess-3',
      existing: outsider,
      active: [anchor],
    });
    assert.equal(stillNeedsName.needs_name, true);

    const renamed = policy.resolveCandidate({
      principal: 'mallory',
      sessionId: 'sess-3',
      existing: outsider,
      explicitName: 'Distinct Room',
      active: [anchor],
    });
    assert.equal(renamed.alias, 'distinct-room');
    assert.equal(renamed.needs_name, false);

    // Explicit join by alias and by exact address succeed for authorized principal
    const byAlias = policy.resolveCandidate({
      principal: 'owner',
      sessionId: 'sess-4',
      address: 'other-4444444444',
      explicitJoin: 'Coordination',
      active: [anchor],
    });
    assert.equal(byAlias.mailbox, 'coord-1111111111');
    assert.equal(byAlias.alias, 'coordination');

    const byAddress = policy.resolveCandidate({
      principal: 'owner',
      sessionId: 'sess-4',
      address: 'other-4444444444',
      explicitJoin: 'coord-1111111111',
      active: [anchor],
    });
    assert.equal(byAddress.mailbox, 'coord-1111111111');

    // Explicit join refuses unauthorized group and nonexistent target
    assert.throws(
      () => policy.resolveCandidate({
        principal: 'mallory',
        sessionId: 'sess-5',
        explicitJoin: 'Coordination',
        active: [anchor],
      }),
      { code: 'shared_forbidden' },
    );
    assert.throws(
      () => policy.resolveCandidate({
        principal: 'owner',
        sessionId: 'sess-5',
        explicitJoin: 'nonexistent',
        active: [anchor],
      }),
      { code: 'unknown_recipient' },
    );

    // Non-shared peer cannot be explicitly joined
    const separatePeer = { ...anchor, id: 'sess-6', address: 'sep-6', alias: 'solo', mailbox: 'sep-6', policy: 'separate' };
    assert.throws(
      () => policy.resolveCandidate({
        principal: 'owner',
        sessionId: 'sess-7',
        explicitJoin: 'solo',
        active: [separatePeer],
      }),
      { code: 'shared_forbidden' },
    );
  });

  it('validates shared mailboxes strictly within the same group and shared anchor policy', () => {
    assert.equal(policy.validMailbox('owner', 'coord-1', { sameGroup: true }), true);
    assert.equal(policy.validMailbox('owner', 'coord-1', { sameGroup: true, anchorPolicy: 'shared' }), true);
    assert.equal(policy.validMailbox('owner', 'coord-1', { sameGroup: true, anchorPolicy: 'separate' }), false);
    assert.equal(policy.validMailbox('owner', 'coord-1', { sameGroup: false }), false);
    assert.equal(policy.validMailbox('owner', 'coord-2', { address: 'coord-2', sameGroup: false }), true);
  });

  it('returns all pooled members sharing the same mailbox on lookup', () => {
    const now = 50_000;
    const entries = [
      { address: 'coord-1', alias: 'coord', mailbox: 'coord-1', policy: 'shared', lease: { until: now + 1000 } },
      { address: 'coord-2', alias: 'coord', mailbox: 'coord-1', policy: 'shared', lease: { until: now + 2000 } },
    ];
    const matches = policy.lookupMatches('coord', entries, { time: now });
    assert.equal(matches.length, 2);
    assert.deepEqual([...new Set(matches.map((m) => m.mailbox))], ['coord-1']);
  });
});

describe('AskCollisionPolicy', () => {
  const policy = getCollisionPolicy('ask');

  it('reports capability flags accurately', () => {
    assert.equal(policy.name, 'ask');
    assert.equal(policy.requiresAckClaims(), false);
    assert.equal(policy.allowsNamedJoin(), false);
    assert.equal(policy.allowsTakeover(), true);
  });

  it('flags colliding aliases with needs_name, honors original owner, and clears after distinct rename', () => {
    const first = policy.resolveCandidate({
      sessionId: 'sess-1',
      address: 'same-1111111111',
      alias: 'same',
      active: [],
    });
    assert.equal(first.needs_name, false);

    // Duplicate alias gets needs_name: true
    const dup = policy.resolveCandidate({
      sessionId: 'sess-2',
      address: 'same-2222222222',
      alias: 'same',
      active: [{ id: 'sess-1', ...first }],
    });
    assert.equal(dup.needs_name, true);
    assert.equal(dup.mailbox, 'same-2222222222');

    // Original owner re-checking with no alias change remains writable (`needs_name: false`)
    const ownerAgain = policy.resolveCandidate({
      sessionId: 'sess-1',
      existing: first,
      alias: 'same',
      active: [{ id: 'sess-1', ...first }, { id: 'sess-2', ...dup }],
    });
    assert.equal(ownerAgain.needs_name, false);

    // Duplicate renames to distinct name -> cleared!
    const renamed = policy.resolveCandidate({
      sessionId: 'sess-2',
      existing: dup,
      explicitName: 'Distinct',
      active: [{ id: 'sess-1', ...first }],
    });
    assert.equal(renamed.alias, 'distinct');
    assert.equal(renamed.needs_name, false);

    // Renaming back onto an occupied alias -> needs_name: true again
    const clashAgain = policy.resolveCandidate({
      sessionId: 'sess-2',
      existing: renamed,
      explicitName: 'same',
      active: [{ id: 'sess-1', ...first }],
    });
    assert.equal(clashAgain.needs_name, true);

    assert.throws(
      () => policy.resolveCandidate({ sessionId: 'sess-3', explicitJoin: 'same' }),
      { code: 'shared_forbidden' },
    );
  });

  it('restricts validMailbox to own address and hides needs_name sessions from alias lookups', () => {
    assert.equal(policy.validMailbox(null, 'same-1', { address: 'same-1' }), true);
    assert.equal(policy.validMailbox(null, 'same-2', { address: 'same-1', sameGroup: true }), false);

    const entries = [
      { address: 'same-1', alias: 'same', mailbox: 'same-1', policy: 'ask', needs_name: false },
      { address: 'same-2', alias: 'same', mailbox: 'same-2', policy: 'ask', needs_name: true },
    ];
    assert.deepEqual(policy.lookupMatches('same', entries), [entries[0]]);
    assert.deepEqual(policy.lookupMatches('same-2', entries), [entries[1]]);
  });
});

describe('NameCollisionPolicy', () => {
  const policy = getCollisionPolicy('name');

  it('reports capability flags accurately', () => {
    assert.equal(policy.name, 'name');
    assert.equal(policy.requiresAckClaims(), true);
    assert.equal(policy.allowsNamedJoin(), false);
    assert.equal(policy.allowsTakeover(), true);
  });

  it('pools principal sessions under the principal name, falls back when anonymous, and detects address collisions', () => {
    const named = policy.resolveCandidate({
      principal: 'bob',
      sessionId: 'sess-1',
      address: 'work-1111111111',
      alias: 'work',
      active: [],
    });
    assert.deepEqual(named, {
      policy: 'name',
      address: 'work-1111111111',
      alias: 'work',
      mailbox: 'bob',
      needs_name: false,
      legacy: false,
    });

    // Without a principal, gracefully falls back to separate
    const anonymous = policy.resolveCandidate({
      principal: null,
      sessionId: 'sess-2',
      address: 'work-2222222222',
      alias: 'work',
      active: [],
    });
    assert.equal(anonymous.policy, 'separate');
    assert.equal(anonymous.mailbox, 'work-2222222222');

    // Colliding session address equals principal name -> throws address_collision
    assert.throws(
      () => policy.resolveCandidate({
        principal: 'bob',
        sessionId: 'sess-3',
        address: 'work-3333333333',
        active: [{ id: 'sess-x', address: 'bob', mailbox: 'bob', policy: 'separate' }],
      }),
      { code: 'address_collision' },
    );

    assert.throws(
      () => policy.resolveCandidate({ principal: 'bob', sessionId: 'sess-4', explicitJoin: 'other' }),
      { code: 'shared_forbidden' },
    );
  });

  it('validates principal name mailboxes and prioritizes name-policy sessions in lookupMatches', () => {
    assert.equal(policy.validMailbox('bob', 'bob', { sameGroup: true }), true);
    assert.equal(policy.validMailbox('bob', 'bob'), true);
    assert.equal(policy.validMailbox('bob', 'bob', { sameGroup: false }), false);
    assert.equal(policy.validMailbox('bob', 'bob', { addressCollides: true }), false);
    assert.equal(policy.validMailbox(null, 'bob', { sameGroup: true }), false);
    assert.equal(policy.validMailbox('bob', 'alice', { sameGroup: true }), false);
    assert.equal(policy.validMailbox('bob', 'work-1', { address: 'work-1' }), true);

    const now = 200_000;
    const entries = [
      { address: 'old-sep-1', alias: 'old', mailbox: 'old-sep-1', principal: 'bob', policy: 'separate', lease: { until: now + 5000 } },
      { address: 'named-1', alias: 'work', mailbox: 'bob', principal: 'bob', policy: 'name', lease: { until: now + 5000 } },
      { address: 'named-2', alias: 'work2', mailbox: 'bob', principal: 'bob', policy: 'name', lease: { until: now + 5000 } },
    ];
    // Name-policy entries win over older separate session of the same principal
    const matches = policy.lookupMatches('bob', entries, { time: now });
    assert.deepEqual(matches, [entries[1], entries[2]]);
    // Exact session address still routes directly
    assert.deepEqual(policy.lookupMatches('named-2', entries, { time: now }), [entries[2]]);
  });
});
