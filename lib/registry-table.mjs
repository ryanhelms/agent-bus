import { BusError } from './errors.mjs';
import { UNSAFE_KEYS, isPlainObject } from './util.mjs';

function cleanFactoryMap(name, entries, errorCode) {
  if (!isPlainObject(entries)) {
    throw new BusError(errorCode, `${name} registry entries must be a plain object`);
  }
  const table = Object.create(null);
  for (const key of Object.keys(entries)) {
    if (!key || UNSAFE_KEYS.includes(key)) {
      throw new BusError(errorCode, `Invalid ${name} type name "${String(key)}"`);
    }
    const factory = entries[key];
    if (typeof factory !== 'function') {
      throw new BusError(errorCode, `${name} type "${key}" must register a factory function`);
    }
    table[key] = factory;
  }
  return Object.freeze(table);
}

function cleanSchemaMap(name, schemas, errorCode) {
  if (schemas === undefined || schemas === null) return Object.freeze(Object.create(null));
  if (!isPlainObject(schemas)) {
    throw new BusError(errorCode, `${name} configSchemas must be a plain object`);
  }
  const table = Object.create(null);
  for (const key of Object.keys(schemas)) {
    if (!key || UNSAFE_KEYS.includes(key)) {
      throw new BusError(errorCode, `Invalid ${name} config schema key "${String(key)}"`);
    }
    const schema = schemas[key];
    table[key] = schema && typeof schema === 'object' ? Object.freeze({ ...schema }) : schema;
  }
  return Object.freeze(table);
}

/**
 * Immutable fixed-table Factory registry (GoF Factory) with prototype-pollution immunity
 * and scoped programmatic overlays via `extend()`.
 */
export class TypeRegistry {
  #name;
  #entries;
  #validate;
  #errorCode;
  #configSchemas;
  #plainObject;

  constructor(name, entries, { validate = null, errorCode = 'bad_config', configSchemas = {} } = {}) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new BusError(errorCode, 'Registry name must be a non-empty string');
    }
    if (validate !== null && validate !== undefined && typeof validate !== 'function') {
      throw new BusError(errorCode, `${name} registry validate hook must be a function`);
    }
    this.#name = name;
    this.#errorCode = errorCode;
    this.#validate = validate ?? null;
    this.#entries = cleanFactoryMap(name, entries, errorCode);
    this.#configSchemas = cleanSchemaMap(name, configSchemas, errorCode);
    this.#plainObject = Object.freeze({ ...this.#entries });
    Object.freeze(this);
  }

  get name() {
    return this.#name;
  }

  get size() {
    return Object.keys(this.#entries).length;
  }

  /** Return true only when `type` is an own registered type name (prototype-safe). */
  has(type) {
    return typeof type === 'string' && Object.hasOwn(this.#entries, type);
  }

  /** Return the list of registered type names. */
  types() {
    return Object.keys(this.#entries);
  }

  /** Return the factory function registered for `type`, or undefined. */
  get(type) {
    return this.has(type) ? this.#entries[type] : undefined;
  }

  /** Return the optional config schema metadata registered for `type`, or undefined. */
  getConfigSchema(type) {
    return typeof type === 'string' && Object.hasOwn(this.#configSchemas, type)
      ? this.#configSchemas[type]
      : undefined;
  }

  /** Instantiate and optionally validate a registered type by name. */
  create(type, ...args) {
    const factory = this.get(type);
    if (!factory) {
      throw new BusError(
        this.#errorCode,
        `Unknown ${this.#name} type "${String(type)}" (known: ${this.types().join(', ')})`,
      );
    }
    const instance = factory(...args);
    if (!this.#validate) return instance;
    const validated = this.#validate(instance, type, ...args);
    return validated === undefined ? instance : validated;
  }

  /** Return a frozen plain object mapping type names to factories (backwards-compatible view). */
  asObject() {
    return this.#plainObject;
  }

  /**
   * Return a new immutable child TypeRegistry layering programmatic custom types on top
   * of this registry without mutating the parent table.
   */
  extend(extraEntries, { configSchemas = {} } = {}) {
    const overlay = cleanFactoryMap(this.#name, extraEntries, this.#errorCode);
    const mergedEntries = { ...this.#entries, ...overlay };
    const overlaySchemas = cleanSchemaMap(this.#name, configSchemas, this.#errorCode);
    const mergedSchemas = { ...this.#configSchemas, ...overlaySchemas };
    return new TypeRegistry(this.#name, mergedEntries, {
      validate: this.#validate,
      errorCode: this.#errorCode,
      configSchemas: mergedSchemas,
    });
  }
}

/**
 * Factory helper to build an immutable TypeRegistry.
 */
export function createTypeRegistry(name, entries, { validate, errorCode = 'bad_config', configSchemas = {} } = {}) {
  return new TypeRegistry(name, entries, { validate, errorCode, configSchemas });
}
