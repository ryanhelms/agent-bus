import { BusError } from './errors.mjs';
import { UNSAFE_KEYS, isPlainObject } from './util.mjs';

function freezeSlots(defs) {
  return Object.freeze(defs.map((slot) => Object.freeze({ ...slot })));
}

/**
 * Standard named-slot presets for Router and ExtensionHost pipelines.
 *
 * Immutable (`mutable: false`) slots host mandatory security, protocol, and
 * transport invariants that custom interceptors cannot override, remove, or bypass.
 */
export const ROUTER_OUTBOUND_SLOTS = freezeSlots([
  { name: 'before_validate', mutable: true },
  { name: 'core_validate', mutable: false },
  { name: 'core_secret_scan', mutable: false },
  { name: 'core_protocol', mutable: false },
  { name: 'after_validate', mutable: true },
  { name: 'before_deliver', mutable: true },
  { name: 'core_deliver', mutable: false },
  { name: 'after_deliver', mutable: true },
]);

export const ROUTER_INBOUND_SLOTS = freezeSlots([
  { name: 'before_accept', mutable: true },
  { name: 'core_validate', mutable: false },
  { name: 'core_auth', mutable: false },
  { name: 'core_protocol', mutable: false },
  { name: 'after_accept', mutable: true },
]);

export const EXTENSION_OUTBOUND_SLOTS = freezeSlots([
  { name: 'core_pause', mutable: false },
  { name: 'core_gate', mutable: false },
  { name: 'core_loop', mutable: false },
  { name: 'before_filter', mutable: true },
  { name: 'core_filter', mutable: false },
  { name: 'core_scrub', mutable: false },
  { name: 'before_deliver', mutable: true },
  { name: 'core_deliver', mutable: false },
  { name: 'after_deliver', mutable: true },
]);

export const EXTENSION_INBOUND_SLOTS = freezeSlots([
  { name: 'core_pause', mutable: false },
  { name: 'core_gate', mutable: false },
  { name: 'core_validate', mutable: false },
  { name: 'core_loop', mutable: false },
  { name: 'core_filter', mutable: false },
  { name: 'core_scrub', mutable: false },
  { name: 'before_publish', mutable: true },
  { name: 'core_publish', mutable: false },
  { name: 'after_publish', mutable: true },
]);

const SLOT_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;

function isVetoResult(value) {
  return Boolean(value && typeof value === 'object' && value.veto === true);
}

function normalizeCoreEntries(slotName, raw) {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  return items.map((entry, idx) => {
    if (typeof entry === 'function') {
      return Object.freeze({
        name: entry.name || `${slotName}#${idx + 1}`,
        handler: entry,
      });
    }
    if (isPlainObject(entry) && typeof entry.handler === 'function') {
      const label = typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : (entry.handler.name || `${slotName}#${idx + 1}`);
      return Object.freeze({ name: label, handler: entry.handler });
    }
    throw new BusError('bad_config', `core handler for slot "${slotName}" must be a function`);
  });
}

/**
 * Composable Named-Slot InterceptorPipeline (GoF Chain of Responsibility).
 *
 * Executes handlers in fixed slot order and ascending priority order within each
 * mutable slot while enforcing two security invariants:
 *   1. Immutable slots can only be populated at construction via `coreHandlers`
 *      and can never be added to, overridden, removed, or reordered via `use()`.
 *   2. Custom interceptors in mutable slots cannot bypass subsequent immutable
 *      security stages: returning early without calling `next()` is permitted ONLY
 *      for explicit rejection/veto (throwing or returning `{ veto: true, reason }`),
 *      and swallowing an error or short-circuit from a downstream stage is blocked.
 */
export class InterceptorPipeline {
  #name;
  #slots;
  #slotByName = new Map();
  #immutableSlots;
  #coreHandlers = new Map();
  #mutableHandlers = new Map();
  #seq = 0;

  constructor(slotsOrOptions, opts = {}) {
    let rawSlots;
    let rawCoreHandlers;
    let pipelineName;

    if (Array.isArray(slotsOrOptions)) {
      rawSlots = slotsOrOptions;
      rawCoreHandlers = opts?.coreHandlers ?? {};
      pipelineName = opts?.name ?? 'pipeline';
    } else if (isPlainObject(slotsOrOptions)) {
      rawSlots = slotsOrOptions.slots;
      rawCoreHandlers = slotsOrOptions.coreHandlers ?? opts?.coreHandlers ?? {};
      pipelineName = slotsOrOptions.name ?? opts?.name ?? 'pipeline';
    } else {
      throw new BusError('bad_config', 'InterceptorPipeline requires a non-empty slots array');
    }

    if (!Array.isArray(rawSlots) || rawSlots.length === 0) {
      throw new BusError('bad_config', 'InterceptorPipeline requires a non-empty slots array');
    }
    if (!isPlainObject(rawCoreHandlers)) {
      throw new BusError('bad_config', 'coreHandlers must be a plain object');
    }

    this.#name = typeof pipelineName === 'string' && pipelineName.trim() ? pipelineName.trim() : 'pipeline';
    const normalized = [];
    const immutable = [];

    for (const def of rawSlots) {
      if (!isPlainObject(def) || typeof def.name !== 'string' || !SLOT_NAME_RE.test(def.name) || UNSAFE_KEYS.includes(def.name)) {
        throw new BusError('bad_config', `invalid slot name "${String(def?.name)}"`);
      }
      if (typeof def.mutable !== 'boolean') {
        throw new BusError('bad_config', `slot "${def.name}" must declare a boolean "mutable" flag`);
      }
      if (this.#slotByName.has(def.name)) {
        throw new BusError('bad_config', `duplicate interceptor slot "${def.name}"`);
      }
      const frozen = Object.freeze({ name: def.name, mutable: def.mutable });
      normalized.push(frozen);
      this.#slotByName.set(def.name, frozen);
      if (def.mutable) {
        this.#mutableHandlers.set(def.name, []);
      } else {
        immutable.push(def.name);
        this.#coreHandlers.set(def.name, Object.freeze([]));
      }
    }

    for (const [slotName, handlerSpec] of Object.entries(rawCoreHandlers)) {
      if (UNSAFE_KEYS.includes(slotName)) continue;
      const slot = this.#slotByName.get(slotName);
      if (!slot) {
        throw new BusError('bad_config', `coreHandlers references unknown slot "${slotName}"`);
      }
      if (slot.mutable) {
        throw new BusError('bad_config', `coreHandlers cannot populate mutable slot "${slotName}"; use pipeline.use()`);
      }
      this.#coreHandlers.set(slotName, Object.freeze(normalizeCoreEntries(slotName, handlerSpec)));
    }

    this.#slots = Object.freeze(normalized);
    this.#immutableSlots = Object.freeze(immutable);
  }

  get name() {
    return this.#name;
  }

  /**
   * Register a custom interceptor `(ctx, next) => Promise<result>` into a mutable slot.
   * Lower numeric `priority` runs earlier; equal priorities run in registration order.
   * Returns `{ close() }` to idempotently unregister this interceptor.
   */
  use(slot, handler, { name = null, priority = 0 } = {}) {
    if (typeof slot !== 'string' || !this.#slotByName.has(slot)) {
      throw new BusError('bad_config', `unknown interceptor slot "${String(slot)}"`);
    }
    const slotDef = this.#slotByName.get(slot);
    if (!slotDef.mutable) {
      throw new BusError('bad_config', `slot "${slot}" is immutable and cannot accept custom interceptors`);
    }
    if (typeof handler !== 'function') {
      throw new BusError('bad_config', `interceptor handler for slot "${slot}" must be a function`);
    }
    if (typeof priority !== 'number' || !Number.isFinite(priority)) {
      throw new BusError('bad_config', `interceptor priority for slot "${slot}" must be a finite number`);
    }

    const order = ++this.#seq;
    const label = typeof name === 'string' && name.trim()
      ? name.trim()
      : (handler.name || `interceptor-${order}`);
    const entry = Object.freeze({ id: order, name: label, priority, order, handler });
    const list = this.#mutableHandlers.get(slot);
    list.push(entry);

    let closed = false;
    return {
      close: () => {
        if (closed) return;
        closed = true;
        const idx = list.indexOf(entry);
        if (idx !== -1) list.splice(idx, 1);
      },
    };
  }

  #sortedMutable(slotName) {
    const list = this.#mutableHandlers.get(slotName) ?? [];
    return [...list].sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  }

  /**
   * Execute all slots in fixed slot order (and priority order within each mutable slot),
   * ending with `terminal(ctx)` unless an earlier stage rejected, vetoed, or short-circuited.
   */
  async execute(ctx, terminal = () => ctx) {
    if (typeof terminal !== 'function') {
      throw new BusError('bad_config', 'pipeline terminal must be a function');
    }

    // Snapshot the execution plan so registrations/unregistrations mid-flight cannot corrupt ordering.
    const stages = [];
    for (const slot of this.#slots) {
      if (slot.mutable) {
        for (const entry of this.#sortedMutable(slot.name)) {
          stages.push({ slot: slot.name, mutable: true, name: entry.name, handler: entry.handler });
        }
      } else {
        const coreList = this.#coreHandlers.get(slot.name);
        if (coreList.length === 0) {
          stages.push({
            slot: slot.name,
            mutable: false,
            name: slot.name,
            handler: (_ctx, next) => next(),
            noop: true,
          });
        } else {
          for (const entry of coreList) {
            stages.push({ slot: slot.name, mutable: false, name: entry.name, handler: entry.handler });
          }
        }
      }
    }

    const executedImmutable = new Set();
    let terminalReached = false;
    let downstreamError = null;
    let downstreamVeto = null;
    let coreShortCircuit = null;
    let coreShortCircuited = false;

    const dispatch = async (index) => {
      if (index === stages.length) {
        // Anti-bypass guard: every immutable security slot must have executed before terminal runs.
        for (const slotName of this.#immutableSlots) {
          if (!executedImmutable.has(slotName)) {
            throw new BusError(
              'interceptor_bypass',
              `immutable security slot "${slotName}" was bypassed before reaching terminal`,
            );
          }
        }
        terminalReached = true;
        return terminal(ctx);
      }

      const stage = stages[index];
      let nextCalled = false;

      const next = async () => {
        if (nextCalled) {
          throw new BusError(
            'interceptor_error',
            `interceptor "${stage.name}" in slot "${stage.slot}" called next() more than once`,
          );
        }
        nextCalled = true;
        return dispatch(index + 1);
      };

      if (!stage.mutable) {
        executedImmutable.add(stage.slot);
        try {
          const result = await stage.handler(ctx, next);
          if (!nextCalled) {
            if (isVetoResult(result)) {
              downstreamVeto = {
                ...result,
                veto: true,
                reason: result.reason ?? 'vetoed',
                slot: result.slot ?? stage.slot,
                interceptor: result.interceptor ?? stage.name,
              };
              return downstreamVeto;
            }
            coreShortCircuited = true;
            coreShortCircuit = result;
          }
          return result;
        } catch (err) {
          if (!downstreamError) downstreamError = err;
          throw err;
        }
      }

      // Mutable custom interceptor execution with strict anti-bypass enforcement.
      let result;
      try {
        result = await stage.handler(ctx, next);
      } catch (err) {
        if (!downstreamError) downstreamError = err;
        throw err;
      }

      // A custom interceptor cannot swallow an error raised by a downstream stage.
      if (downstreamError) {
        throw downstreamError;
      }

      // A custom interceptor cannot hide a downstream veto or immutable short-circuit.
      if (downstreamVeto) {
        return downstreamVeto;
      }
      if (coreShortCircuited && !terminalReached) {
        return coreShortCircuit;
      }

      if (!nextCalled) {
        if (isVetoResult(result)) {
          downstreamVeto = {
            ...result,
            veto: true,
            reason: result.reason ?? 'vetoed',
            slot: result.slot ?? stage.slot,
            interceptor: result.interceptor ?? stage.name,
          };
          return downstreamVeto;
        }
        throw new BusError(
          'interceptor_bypass',
          `custom interceptor "${stage.name}" in slot "${stage.slot}" returned without calling next(); only errors or { veto: true, reason } may short-circuit`,
        );
      }

      return result;
    };

    return dispatch(0);
  }

  /**
   * Return an immutable-safe snapshot of the slot layout and registered interceptor names
   * for `status` and `doctor` observability.
   */
  inspect() {
    return {
      name: this.#name,
      slots: this.#slots.map((slot) => {
        const list = slot.mutable ? this.#sortedMutable(slot.name) : this.#coreHandlers.get(slot.name);
        return {
          name: slot.name,
          mutable: slot.mutable,
          interceptors: list.map((entry) => entry.name),
          handlers: list.map((entry) => (
            slot.mutable
              ? { name: entry.name, priority: entry.priority }
              : { name: entry.name, core: true }
          )),
        };
      }),
    };
  }
}
