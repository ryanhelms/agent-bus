import assert from 'node:assert/strict';
import * as nodeTest from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { PROTOCOL_KEY, PROTOCOL_RECORD_LIMIT, checkProtocolStore } from '../../lib/protocol-store.mjs';
import { checkProtocolSource, SOURCE_ERROR_CODES } from '../../lib/protocol-source.mjs';
import { validateBundle } from '../../lib/protocol-bundle.mjs';
import { canonical } from '../../lib/protocol-keys.mjs';

// One suite per contract. A backend or a source is done when it passes its suite.

const hex = (n) => String(n).repeat(64).slice(0, 64);
const seq = (n) => String(n).padStart(12, '0');
const rejects = (promise, code) => assert.rejects(promise, (e) => e.code === code, `expected ${code}`);

async function eventually(check, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail('timed out waiting for the store');
    await delay(10);
  }
}

/**
 * Stores. `factory()` returns `{open, cleanup}`. `open()` returns a new store on the same backing
 * data every time it is called, as a second process would.
 */
export function protocolStoreConformance(label, factory, { describe = nodeTest.describe, it = nodeTest.it } = {}) {
  describe(`protocol store conformance: ${label}`, () => {
    let world;
    let stores;
    const open = () => {
      const s = world.open();
      stores.push(s);
      return s;
    };
    nodeTest.beforeEach(async () => {
      world = await factory();
      stores = [];
    });
    nodeTest.afterEach(async () => {
      for (const s of stores) await s.close();
      await world.cleanup();
    });

    it('extends ProtocolStore, implements every method and names its type', () => {
      checkProtocolStore(open());
    });

    it('reads null for an absent key and refuses a key outside the grammar', async () => {
      const s = open();
      assert.equal(await s.read(`versions.${seq(1)}`), null);
      assert.equal(await s.read(`receipts.${hex('a')}.${seq(1)}`), null);
      for (const bad of [`versions.1`, `versions.${seq(1)}.json`, `../versions.${seq(1)}`, `receipts.short.${seq(1)}`, `other.${seq(1)}`, '']) {
        await rejects(s.read(bad), 'protocol_invalid');
        await rejects(s.create(bad, { x: 1 }), 'protocol_invalid');
        await rejects(s.receipt(bad, { x: 1 }, () => false), 'protocol_invalid');
      }
    });

    it('creates once: the first writer wins and the stored value never changes', async () => {
      const s = open();
      const key = `versions.${seq(1)}`;
      assert.equal(await s.create(key, { n: 1 }), true);
      assert.equal(await s.create(key, { n: 2 }), false);
      assert.deepEqual(await s.read(key), { n: 1 });
      assert.equal(await s.create(`stages.${seq(1)}`, { n: 3 }), true, 'versions and stages are separate keys');
    });

    it('lets exactly one of many concurrent creates win, across two connections', async () => {
      const a = open();
      const b = open();
      const key = `versions.${seq(2)}`;
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).create(key, { writer: i })));
      assert.equal(results.filter(Boolean).length, 1);
      const stored = await a.read(key);
      assert.equal(results[stored.writer], true, 'the winner is the stored record');
      assert.deepEqual(await b.read(key), stored, 'both connections see it');
    });

    it('keeps records across a new connection', async () => {
      const key = `versions.${seq(3)}`;
      await open().create(key, { kept: true });
      assert.deepEqual(await open().read(key), { kept: true });
    });

    it('refuses a record over the size limit', async () => {
      const s = open();
      const big = { pad: 'x'.repeat(PROTOCOL_RECORD_LIMIT) };
      await rejects(s.create(`versions.${seq(4)}`, big), 'protocol_too_large');
      await rejects(s.receipt(`receipts.${hex('b')}.${seq(4)}`, big, () => false), 'protocol_too_large');
      assert.equal(await s.read(`versions.${seq(4)}`), null);
    });

    it('appends receipt generations unless keep() says the newest still stands', async () => {
      const s = open();
      const key = `receipts.${hex('c')}.${seq(1)}`;
      const same = (old, next) => old.status === next.status;
      assert.deepEqual(await s.receipt(key, { status: 'loaded' }, same), { status: 'loaded' });
      assert.deepEqual(await s.receipt(key, { status: 'loaded', extra: 1 }, same), { status: 'loaded' }, 'kept: the old one is returned');
      assert.deepEqual(await s.read(key), { status: 'loaded' });
      assert.deepEqual(await s.receipt(key, { status: 'delivered' }, same), { status: 'delivered' });
      assert.deepEqual(await open().read(key), { status: 'delivered' }, 'read returns the newest generation');
    });

    it('does not lose a receipt when two connections write at once', async () => {
      const a = open();
      const b = open();
      const key = `receipts.${hex('d')}.${seq(1)}`;
      const never = () => false;
      await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).receipt(key, { n: i }, never)));
      const newest = await a.read(key);
      assert.ok(Number.isInteger(newest.n));
    });

    it('lists receipt keys and only receipt keys', async () => {
      const s = open();
      const one = `receipts.${hex('e')}.${seq(1)}`;
      const two = `receipts.${hex('f')}.${seq(2)}`;
      assert.deepEqual(await s.receiptKeys(), []);
      await s.create(`versions.${seq(5)}`, { n: 5 });
      await s.receipt(one, { status: 'loaded' }, () => false);
      await s.receipt(two, { status: 'loaded' }, () => false);
      await s.receipt(two, { status: 'delivered' }, () => false);
      const keys = (await open().receiptKeys()).sort();
      assert.deepEqual(keys, [one, two].sort());
      assert.ok(keys.every((k) => PROTOCOL_KEY.test(k)));
    });

    it('wakes a subscriber when a version is written and stops after it is closed', async () => {
      const reader = open();
      const writer = open();
      let wakes = 0;
      const stop = await reader.subscribe(() => { wakes++; });
      assert.equal(typeof stop, 'function');
      await delay(100);
      await writer.create(`versions.${seq(6)}`, { n: 6 });
      await eventually(() => wakes > 0);
      await stop();
      const seen = wakes;
      await writer.create(`versions.${seq(7)}`, { n: 7 });
      await delay(150);
      assert.equal(wakes, seen, 'no wake after stop');
    });
  });
}

/**
 * Sources. `source` is a ProtocolSource and `sample` is `{input, expectedSource}`: input the source
 * accepts, and the provenance its bundle must record. `bad` is a list of inputs it must refuse.
 */
export function protocolSourceConformance(label, { source, sample, bad = [] }, { describe = nodeTest.describe, it = nodeTest.it } = {}) {
  describe(`protocol source conformance: ${label}`, () => {
    it('extends ProtocolSource, implements compile and names its type', () => {
      checkProtocolSource(source);
    });

    it('builds a bundle the runtime accepts, with provenance', () => {
      const result = source.compile(structuredClone(sample.input));
      assert.deepEqual(validateBundle(result.bundle), result.bundle);
      assert.deepEqual(result.bundle.source, sample.expectedSource);
      assert.equal(typeof result.digest, 'string');
    });

    it('is deterministic and leaves its input alone', () => {
      const input = structuredClone(sample.input);
      const before = canonical(input);
      const a = source.compile(input);
      const b = source.compile(structuredClone(sample.input));
      assert.equal(a.digest, b.digest);
      assert.equal(canonical(input), before);
    });

    it('renders a backup page that compiles back into the same bundle', () => {
      const made = source.compile(structuredClone(sample.input));
      const head = {
        bundle: made.bundle,
        revision: 'a'.repeat(64),
        sequence: 3,
        digest: made.digest,
        actor: 'publisher',
        at: '2026-12-08T12:00:00.000Z',
      };
      const page = source.render(structuredClone(head));
      assert.equal(typeof page.markdown, 'string');
      assert.equal(page.revision, head.revision);
      const again = source.compile({ ...structuredClone(sample.input), title: made.bundle.title, content: page.markdown });
      const { source: _a, ...original } = made.bundle;
      const { source: _b, ...restored } = again.bundle;
      assert.equal(canonical(restored), canonical(original));
      assert.equal(again.backup?.revision, head.revision, 'the copy says which revision it holds');
    });

    it('refuses bad input with a BusError and builds nothing', () => {
      assert.ok(bad.length > 0, 'list at least one bad input');
      for (const input of bad) {
        assert.throws(
          () => source.compile(structuredClone(input)),
          (e) => SOURCE_ERROR_CODES.includes(e.code),
          'refused with a known code',
        );
      }
    });
  });
}
