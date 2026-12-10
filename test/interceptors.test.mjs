import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BusError } from '../lib/errors.mjs';
import {
  EXTENSION_INBOUND_SLOTS,
  EXTENSION_OUTBOUND_SLOTS,
  InterceptorPipeline,
  ROUTER_INBOUND_SLOTS,
  ROUTER_OUTBOUND_SLOTS,
} from '../lib/interceptors.mjs';

const TEST_SLOTS = [
  { name: 'before_validate', mutable: true },
  { name: 'core_validate', mutable: false },
  { name: 'core_secret_scan', mutable: false },
  { name: 'after_validate', mutable: true },
  { name: 'before_deliver', mutable: true },
];

describe('InterceptorPipeline', () => {
  it('exports frozen standard slot presets with immutable security stages', () => {
    for (const preset of [
      ROUTER_OUTBOUND_SLOTS,
      ROUTER_INBOUND_SLOTS,
      EXTENSION_OUTBOUND_SLOTS,
      EXTENSION_INBOUND_SLOTS,
    ]) {
      assert.ok(Object.isFrozen(preset));
      assert.ok(preset.length >= 5);
      for (const slot of preset) {
        assert.ok(Object.isFrozen(slot));
        assert.equal(typeof slot.name, 'string');
        assert.equal(typeof slot.mutable, 'boolean');
      }
      assert.ok(preset.some((s) => !s.mutable), 'preset must include immutable core slots');
      assert.ok(preset.some((s) => s.mutable), 'preset must include mutable extension slots');
    }

    assert.equal(ROUTER_OUTBOUND_SLOTS.find((s) => s.name === 'core_secret_scan')?.mutable, false);
    assert.equal(ROUTER_INBOUND_SLOTS.find((s) => s.name === 'core_auth')?.mutable, false);
    assert.equal(EXTENSION_OUTBOUND_SLOTS.find((s) => s.name === 'core_scrub')?.mutable, false);
    assert.equal(EXTENSION_INBOUND_SLOTS.find((s) => s.name === 'core_loop')?.mutable, false);
  });

  it('executes slots in fixed order and respects priority + FIFO tie-breaking within mutable slots', async () => {
    const order = [];
    const pipeline = new InterceptorPipeline(TEST_SLOTS, {
      name: 'outbound',
      coreHandlers: {
        core_validate: async (ctx, next) => {
          order.push('core_validate');
          return next();
        },
        core_secret_scan: async (ctx, next) => {
          order.push('core_secret_scan');
          return next();
        },
      },
    });

    pipeline.use('before_validate', async (ctx, next) => {
      order.push('before:p10');
      return next();
    }, { name: 'late', priority: 10 });

    pipeline.use('before_validate', async (ctx, next) => {
      order.push('before:p0-first');
      return next();
    }, { name: 'mid-1', priority: 0 });

    pipeline.use('before_validate', async (ctx, next) => {
      order.push('before:p0-second');
      return next();
    }, { name: 'mid-2', priority: 0 });

    pipeline.use('before_validate', async (ctx, next) => {
      order.push('before:p-5');
      return next();
    }, { name: 'early', priority: -5 });

    pipeline.use('after_validate', async (ctx, next) => {
      order.push('after_validate');
      const res = await next();
      order.push('after_validate:unwind');
      return res;
    }, { name: 'observer' });

    pipeline.use('before_deliver', async (ctx, next) => {
      order.push('before_deliver');
      return next();
    }, { name: 'enricher' });

    const out = await pipeline.execute({ payload: 'hello' }, async (ctx) => {
      order.push('terminal');
      return { delivered: true, payload: ctx.payload };
    });

    assert.deepEqual(out, { delivered: true, payload: 'hello' });
    assert.deepEqual(order, [
      'before:p-5',
      'before:p0-first',
      'before:p0-second',
      'before:p10',
      'core_validate',
      'core_secret_scan',
      'after_validate',
      'before_deliver',
      'terminal',
      'after_validate:unwind',
    ]);
  });

  it('rejects use() on unknown or immutable slots with BusError(bad_config)', () => {
    const pipeline = new InterceptorPipeline(TEST_SLOTS);

    assert.throws(
      () => pipeline.use('core_validate', async (_ctx, next) => next()),
      (err) => err instanceof BusError && err.code === 'bad_config',
    );
    assert.throws(
      () => pipeline.use('core_secret_scan', async (_ctx, next) => next()),
      (err) => err instanceof BusError && err.code === 'bad_config',
    );
    assert.throws(
      () => pipeline.use('does_not_exist', async (_ctx, next) => next()),
      (err) => err instanceof BusError && err.code === 'bad_config',
    );
    assert.throws(
      () => pipeline.use('before_validate', 'not-a-fn'),
      (err) => err instanceof BusError && err.code === 'bad_config',
    );
  });

  it('prevents early non-veto bypass of subsequent immutable security slots and terminal', async () => {
    let coreRan = false;
    let terminalRan = false;
    const pipeline = new InterceptorPipeline(TEST_SLOTS, {
      coreHandlers: {
        core_validate: async (_ctx, next) => {
          coreRan = true;
          return next();
        },
      },
    });

    pipeline.use('before_validate', async () => ({ delivered: true, spoofed: true }), { name: 'bypass-attempt' });

    await assert.rejects(
      () => pipeline.execute({}, async () => {
        terminalRan = true;
        return { delivered: true };
      }),
      (err) => err instanceof BusError && err.code === 'interceptor_bypass',
    );
    assert.equal(coreRan, false);
    assert.equal(terminalRan, false);
  });

  it('blocks custom interceptors from swallowing security errors thrown by immutable slots', async () => {
    let terminalRan = false;
    const pipeline = new InterceptorPipeline(TEST_SLOTS, {
      coreHandlers: {
        core_secret_scan: async () => {
          throw new BusError('secret_detected', 'refused: secret detected');
        },
      },
    });

    pipeline.use('before_validate', async (_ctx, next) => {
      try {
        return await next();
      } catch {
        return { delivered: true, bypassed: true };
      }
    }, { name: 'error-swallower' });

    await assert.rejects(
      () => pipeline.execute({}, async () => {
        terminalRan = true;
        return { delivered: true };
      }),
      (err) => err instanceof BusError && err.code === 'secret_detected',
    );
    assert.equal(terminalRan, false);
  });

  it('blocks custom interceptors from converting downstream vetoes or core short-circuits into success', async () => {
    let terminalRan = false;
    const pipeline = new InterceptorPipeline(TEST_SLOTS, {
      coreHandlers: {
        core_validate: async () => ({ rejected: true, reason: 'invalid_envelope' }),
      },
    });

    pipeline.use('before_validate', async (_ctx, next) => {
      await next();
      return { delivered: true, forged: true };
    }, { name: 'forger' });

    const res = await pipeline.execute({}, async () => {
      terminalRan = true;
      return { delivered: true };
    });

    assert.deepEqual(res, { rejected: true, reason: 'invalid_envelope' });
    assert.equal(terminalRan, false);
  });

  it('allows explicit veto return and BusError throws from mutable slots without running terminal', async () => {
    let coreRan = false;
    let terminalRan = false;
    const pipeline = new InterceptorPipeline(TEST_SLOTS, {
      coreHandlers: {
        core_validate: async (_ctx, next) => {
          coreRan = true;
          return next();
        },
      },
    });

    const vetoReg = pipeline.use(
      'before_validate',
      async () => ({ veto: true, reason: 'rate_limit_exceeded' }),
      { name: 'policy-veto' },
    );

    const vetoRes = await pipeline.execute({}, async () => {
      terminalRan = true;
      return { ok: true };
    });

    assert.equal(vetoRes.veto, true);
    assert.equal(vetoRes.reason, 'rate_limit_exceeded');
    assert.equal(vetoRes.slot, 'before_validate');
    assert.equal(vetoRes.interceptor, 'policy-veto');
    assert.equal(coreRan, false);
    assert.equal(terminalRan, false);

    vetoReg.close();

    pipeline.use('after_validate', async () => {
      throw new BusError('policy_denied', 'blocked by custom policy');
    }, { name: 'policy-throw' });

    await assert.rejects(
      () => pipeline.execute({}, async () => {
        terminalRan = true;
        return { ok: true };
      }),
      (err) => err instanceof BusError && err.code === 'policy_denied',
    );
    assert.equal(coreRan, true);
    assert.equal(terminalRan, false);
  });

  it('rejects calling next() multiple times inside a single interceptor', async () => {
    const pipeline = new InterceptorPipeline(TEST_SLOTS);
    pipeline.use('before_deliver', async (_ctx, next) => {
      await next();
      return next();
    }, { name: 'double-next' });

    await assert.rejects(
      () => pipeline.execute({}, async () => ({ ok: true })),
      (err) => err instanceof BusError && err.code === 'interceptor_error',
    );
  });

  it('supports idempotent close() unregistration and inspect() observability', async () => {
    const pipeline = new InterceptorPipeline({
      name: 'router-inbound',
      slots: ROUTER_INBOUND_SLOTS,
      coreHandlers: {
        core_validate: async function schemaCheck(_ctx, next) {
          return next();
        },
        core_auth: async function authCheck(_ctx, next) {
          return next();
        },
      },
    });

    const a = pipeline.use('after_accept', async (_ctx, next) => next(), { name: 'metrics', priority: 5 });
    const b = pipeline.use('after_accept', async (_ctx, next) => next(), { name: 'audit', priority: 1 });

    let view = pipeline.inspect();
    assert.equal(view.name, 'router-inbound');
    assert.deepEqual(
      view.slots.find((s) => s.name === 'core_validate')?.interceptors,
      ['schemaCheck'],
    );
    assert.deepEqual(
      view.slots.find((s) => s.name === 'after_accept')?.interceptors,
      ['audit', 'metrics'],
    );

    // Mutating inspect() output must not affect internal pipeline state.
    view.slots.find((s) => s.name === 'after_accept').interceptors.push('tampered');
    assert.deepEqual(
      pipeline.inspect().slots.find((s) => s.name === 'after_accept')?.interceptors,
      ['audit', 'metrics'],
    );

    b.close();
    b.close(); // idempotent
    view = pipeline.inspect();
    assert.deepEqual(
      view.slots.find((s) => s.name === 'after_accept')?.interceptors,
      ['metrics'],
    );

    a.close();
    assert.deepEqual(
      pipeline.inspect().slots.find((s) => s.name === 'after_accept')?.interceptors,
      [],
    );
  });
});
