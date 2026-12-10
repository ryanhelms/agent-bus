/**
 * Zero-dependency pure-ESM Protobuf v3 binary wire codec for `agentbus.v2`.
 *
 * Implements bit-identical wire encoding/decoding compatible with the Go
 * `vtprotobuf` generated types in `proto/agentbus/v2/*.proto`, plus `AB2\x00`
 * framing and verify-before-parse Ed25519 `SignedFrame` helpers.
 */
import crypto from 'node:crypto';

/** 4-byte magic prefix (`AB2\x00`) identifying framed Protobuf v2 payloads. */
export const MAGIC_V2 = Buffer.from([0x41, 0x42, 0x32, 0x00]);

/** Canonical MIME content-type for legacy JSON v1 wire payloads. */
export const CONTENT_TYPE_JSON_V1 = 'application/json';

/** Canonical MIME content-type for Protobuf v2 wire payloads. */
export const CONTENT_TYPE_PROTOBUF_V2 = 'application/x-agent-bus-v2+protobuf';

/** Default wire format version carried by v2 frames. */
export const WIRE_VERSION_V2 = 2;

/** Protobuf v3 wire types. */
export const WIRE_TYPE = Object.freeze({
  VARINT: 0,
  FIXED64: 1,
  LEN: 2,
  FIXED32: 5,
});

/** `agentbus.v2.Needs` enum values. */
export const NEEDS = Object.freeze({
  UNSPECIFIED: 0,
  NONE: 1,
  ACK: 2,
  ANSWER: 3,
  NEEDS_UNSPECIFIED: 0,
  NEEDS_NONE: 1,
  NEEDS_ACK: 2,
  NEEDS_ANSWER: 3,
});

/** `agentbus.v2.RoomState` enum values. */
export const ROOM_STATE = Object.freeze({
  UNSPECIFIED: 0,
  OPEN: 1,
  ARCHIVED: 2,
  ROOM_STATE_UNSPECIFIED: 0,
  ROOM_STATE_OPEN: 1,
  ROOM_STATE_ARCHIVED: 2,
});

/** `agentbus.v2.WireCodecKind` enum values. */
export const WIRE_CODEC_KIND = Object.freeze({
  UNSPECIFIED: 0,
  JSON_V1: 1,
  PROTOBUF_V2: 2,
  WIRE_CODEC_KIND_UNSPECIFIED: 0,
  WIRE_CODEC_KIND_JSON_V1: 1,
  WIRE_CODEC_KIND_PROTOBUF_V2: 2,
});

const MAX_FIELD_NUMBER = 0x1fffffff;
const MAX_NESTING_DEPTH = 64;
const MAX_UINT32 = 0xffffffff;
const MIN_INT32 = -0x80000000;
const MAX_INT32 = 0x7fffffff;
const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;
const MAX_UINT64 = (1n << 64n) - 1n;
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const HEX64_RE = /^[0-9a-f]{64}$/i;
const UNSAFE_MAP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const NEEDS_FROM_STR = Object.freeze({
  unspecified: NEEDS.UNSPECIFIED,
  needs_unspecified: NEEDS.UNSPECIFIED,
  none: NEEDS.NONE,
  needs_none: NEEDS.NONE,
  ack: NEEDS.ACK,
  needs_ack: NEEDS.ACK,
  answer: NEEDS.ANSWER,
  needs_answer: NEEDS.ANSWER,
});

const NEEDS_TO_STR = Object.freeze({
  [NEEDS.UNSPECIFIED]: 'unspecified',
  [NEEDS.NONE]: 'none',
  [NEEDS.ACK]: 'ack',
  [NEEDS.ANSWER]: 'answer',
});

const ROOM_STATE_FROM_STR = Object.freeze({
  unspecified: ROOM_STATE.UNSPECIFIED,
  room_state_unspecified: ROOM_STATE.UNSPECIFIED,
  open: ROOM_STATE.OPEN,
  room_state_open: ROOM_STATE.OPEN,
  archived: ROOM_STATE.ARCHIVED,
  room_state_archived: ROOM_STATE.ARCHIVED,
});

const ROOM_STATE_TO_STR = Object.freeze({
  [ROOM_STATE.UNSPECIFIED]: 'unspecified',
  [ROOM_STATE.OPEN]: 'open',
  [ROOM_STATE.ARCHIVED]: 'archived',
});

const WIRE_CODEC_FROM_STR = Object.freeze({
  unspecified: WIRE_CODEC_KIND.UNSPECIFIED,
  wire_codec_kind_unspecified: WIRE_CODEC_KIND.UNSPECIFIED,
  json: WIRE_CODEC_KIND.JSON_V1,
  'json-v1': WIRE_CODEC_KIND.JSON_V1,
  json_v1: WIRE_CODEC_KIND.JSON_V1,
  wire_codec_kind_json_v1: WIRE_CODEC_KIND.JSON_V1,
  protobuf: WIRE_CODEC_KIND.PROTOBUF_V2,
  'protobuf-v2': WIRE_CODEC_KIND.PROTOBUF_V2,
  protobuf_v2: WIRE_CODEC_KIND.PROTOBUF_V2,
  wire_codec_kind_protobuf_v2: WIRE_CODEC_KIND.PROTOBUF_V2,
});

const WIRE_CODEC_TO_STR = Object.freeze({
  [WIRE_CODEC_KIND.UNSPECIFIED]: 'unspecified',
  [WIRE_CODEC_KIND.JSON_V1]: 'json-v1',
  [WIRE_CODEC_KIND.PROTOBUF_V2]: 'protobuf-v2',
});

/** Convert a `Needs` enum value to its canonical lowercase string. */
export function needsToString(value) {
  return NEEDS_TO_STR[value] ?? 'unspecified';
}

/** Convert a string or integer to a `Needs` enum number. */
export function needsFromString(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string') {
    const mapped = NEEDS_FROM_STR[value.trim().toLowerCase()];
    if (mapped !== undefined) return mapped;
  }
  throw new RangeError(`Invalid Needs value: ${String(value)}`);
}

/** Convert a `RoomState` enum value to its canonical lowercase string. */
export function roomStateToString(value) {
  return ROOM_STATE_TO_STR[value] ?? 'unspecified';
}

/** Convert a string or integer to a `RoomState` enum number. */
export function roomStateFromString(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string') {
    const mapped = ROOM_STATE_FROM_STR[value.trim().toLowerCase()];
    if (mapped !== undefined) return mapped;
  }
  throw new RangeError(`Invalid RoomState value: ${String(value)}`);
}

/** Convert a `WireCodecKind` enum value to its canonical lowercase string. */
export function wireCodecKindToString(value) {
  return WIRE_CODEC_TO_STR[value] ?? 'unspecified';
}

/** Convert a string or integer to a `WireCodecKind` enum number. */
export function wireCodecKindFromString(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string') {
    const mapped = WIRE_CODEC_FROM_STR[value.trim().toLowerCase()];
    if (mapped !== undefined) return mapped;
  }
  throw new RangeError(`Invalid WireCodecKind value: ${String(value)}`);
}

// ---------- Framing helpers ----------

function toBuffer(input, label = 'bytes') {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError(`Expected Buffer or Uint8Array for ${label}`);
}

/** Return true if `buf` begins with the 4-byte `AB2\x00` Protobuf v2 magic prefix. */
export function isProtobufV2(buf) {
  if (!(buf instanceof Uint8Array) || buf.byteLength < MAGIC_V2.length) return false;
  return (
    buf[0] === MAGIC_V2[0] &&
    buf[1] === MAGIC_V2[1] &&
    buf[2] === MAGIC_V2[2] &&
    buf[3] === MAGIC_V2[3]
  );
}

/** Prepend the `AB2\x00` Protobuf v2 magic header to raw serialized Protobuf bytes. */
export function frameV2(buf) {
  const raw = toBuffer(buf, 'payload');
  return Buffer.concat([MAGIC_V2, raw]);
}

/** Strip and verify the `AB2\x00` Protobuf v2 magic header, returning raw Protobuf bytes. */
export function unframeV2(buf) {
  const raw = toBuffer(buf, 'framed payload');
  if (!isProtobufV2(raw)) {
    throw new Error('Invalid Protobuf v2 frame: missing AB2\\x00 magic prefix');
  }
  return Buffer.from(raw.subarray(MAGIC_V2.length));
}

function unwrapPayload(buf, allowFramed = true) {
  const raw = toBuffer(buf, 'protobuf buffer');
  if (allowFramed && isProtobufV2(raw)) {
    return raw.subarray(MAGIC_V2.length);
  }
  return raw;
}

// ---------- Integer conversion helpers ----------

function toBigIntValue(val, label) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number' && Number.isInteger(val) && Number.isFinite(val)) {
    return BigInt(val);
  }
  throw new RangeError(`Expected integer or bigint for ${label}, got ${String(val)}`);
}

function toSafeNumberOrBigInt(val) {
  if (val >= MIN_SAFE_BIGINT && val <= MAX_SAFE_BIGINT) return Number(val);
  return val;
}

function expectWireType(actual, expected, fieldLabel) {
  if (actual !== expected) {
    throw new Error(
      `Protobuf wire type mismatch for ${fieldLabel}: expected ${expected}, got ${actual}`,
    );
  }
}

// ---------- Low-level Protobuf v3 Wire Writer & Reader ----------

/**
 * Pure-ESM Protobuf v3 binary wire writer.
 */
export class ProtoWriter {
  constructor(initialCapacity = 256) {
    this.buf = Buffer.allocUnsafe(initialCapacity);
    this.pos = 0;
  }

  ensure(extra) {
    const needed = this.pos + extra;
    if (needed <= this.buf.length) return;
    let nextLen = this.buf.length;
    while (nextLen < needed) nextLen *= 2;
    const grown = Buffer.allocUnsafe(nextLen);
    this.buf.copy(grown, 0, 0, this.pos);
    this.buf = grown;
  }

  writeRawVarintUint32(value) {
    let v = value >>> 0;
    this.ensure(5);
    while (v >= 0x80) {
      this.buf[this.pos++] = (v & 0x7f) | 0x80;
      v >>>= 7;
    }
    this.buf[this.pos++] = v;
    return this;
  }

  writeRawVarintBigInt(value) {
    let v = BigInt.asUintN(64, value);
    this.ensure(10);
    while (v >= 0x80n) {
      this.buf[this.pos++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    this.buf[this.pos++] = Number(v);
    return this;
  }

  writeTag(fieldNumber, wireType) {
    if (!Number.isInteger(fieldNumber) || fieldNumber < 1 || fieldNumber > MAX_FIELD_NUMBER) {
      throw new RangeError(`Invalid protobuf field number: ${fieldNumber}`);
    }
    const tag = (BigInt(fieldNumber) << 3n) | BigInt(wireType & 7);
    if (tag <= 0xffffffffn) {
      return this.writeRawVarintUint32(Number(tag));
    }
    return this.writeRawVarintBigInt(tag);
  }

  writeUint32(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
      throw new RangeError(`Invalid uint32 value for field ${fieldNumber}: ${String(value)}`);
    }
    if (!explicit && value === 0) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.VARINT);
    return this.writeRawVarintUint32(value);
  }

  writeInt32(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_INT32 || value > MAX_INT32) {
      throw new RangeError(`Invalid int32 value for field ${fieldNumber}: ${String(value)}`);
    }
    if (!explicit && value === 0) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.VARINT);
    if (value >= 0) return this.writeRawVarintUint32(value);
    return this.writeRawVarintBigInt(BigInt.asUintN(64, BigInt(value)));
  }

  writeUint64(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    const big = toBigIntValue(value, `uint64 field ${fieldNumber}`);
    if (big < 0n || big > MAX_UINT64) {
      throw new RangeError(`uint64 out of range for field ${fieldNumber}: ${big}`);
    }
    if (!explicit && big === 0n) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.VARINT);
    return this.writeRawVarintBigInt(big);
  }

  writeInt64(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    const big = toBigIntValue(value, `int64 field ${fieldNumber}`);
    if (big < MIN_INT64 || big > MAX_INT64) {
      throw new RangeError(`int64 out of range for field ${fieldNumber}: ${big}`);
    }
    if (!explicit && big === 0n) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.VARINT);
    return this.writeRawVarintBigInt(BigInt.asUintN(64, big));
  }

  writeBool(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    const b = Boolean(value);
    if (!explicit && !b) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.VARINT);
    this.ensure(1);
    this.buf[this.pos++] = b ? 1 : 0;
    return this;
  }

  writeEnum(fieldNumber, value, { explicit = false } = {}) {
    return this.writeInt32(fieldNumber, value, { explicit });
  }

  writeDouble(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    if (typeof value !== 'number') {
      throw new TypeError(`Invalid double value for field ${fieldNumber}: ${String(value)}`);
    }
    if (!explicit && Object.is(value, 0)) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.FIXED64);
    this.ensure(8);
    this.buf.writeDoubleLE(value, this.pos);
    this.pos += 8;
    return this;
  }

  writeFixed64(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    const big = toBigIntValue(value, `fixed64 field ${fieldNumber}`);
    if (big < 0n || big > MAX_UINT64) {
      throw new RangeError(`fixed64 out of range for field ${fieldNumber}: ${big}`);
    }
    if (!explicit && big === 0n) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.FIXED64);
    this.ensure(8);
    this.buf.writeBigUInt64LE(big, this.pos);
    this.pos += 8;
    return this;
  }

  writeFixed32(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
      throw new RangeError(`Invalid fixed32 value for field ${fieldNumber}: ${String(value)}`);
    }
    if (!explicit && value === 0) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.FIXED32);
    this.ensure(4);
    this.buf.writeUInt32LE(value, this.pos);
    this.pos += 4;
    return this;
  }

  writeString(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    if (typeof value !== 'string') {
      throw new TypeError(`Expected string for field ${fieldNumber}`);
    }
    if (!explicit && value.length === 0) return this;
    const byteLen = Buffer.byteLength(value, 'utf8');
    this.writeTag(fieldNumber, WIRE_TYPE.LEN);
    this.writeRawVarintUint32(byteLen);
    this.ensure(byteLen);
    this.buf.write(value, this.pos, byteLen, 'utf8');
    this.pos += byteLen;
    return this;
  }

  writeBytes(fieldNumber, value, { explicit = false } = {}) {
    if (value === undefined || value === null) return this;
    const raw = toBuffer(value, `bytes field ${fieldNumber}`);
    if (!explicit && raw.length === 0) return this;
    this.writeTag(fieldNumber, WIRE_TYPE.LEN);
    this.writeRawVarintUint32(raw.length);
    this.ensure(raw.length);
    raw.copy(this.buf, this.pos);
    this.pos += raw.length;
    return this;
  }

  writeMessage(fieldNumber, subBytes) {
    const raw = toBuffer(subBytes, `message field ${fieldNumber}`);
    this.writeTag(fieldNumber, WIRE_TYPE.LEN);
    this.writeRawVarintUint32(raw.length);
    this.ensure(raw.length);
    raw.copy(this.buf, this.pos);
    this.pos += raw.length;
    return this;
  }

  writePackedVarints(fieldNumber, values, toUnsigned64 = (v) => BigInt.asUintN(64, BigInt(v))) {
    if (!values || values.length === 0) return this;
    const sub = new ProtoWriter(values.length * 4);
    for (const item of values) {
      sub.writeRawVarintBigInt(toUnsigned64(item));
    }
    return this.writeMessage(fieldNumber, sub.finish());
  }

  writePackedDoubles(fieldNumber, values) {
    if (!values || values.length === 0) return this;
    const raw = Buffer.allocUnsafe(values.length * 8);
    for (let idx = 0; idx < values.length; idx += 1) {
      raw.writeDoubleLE(values[idx], idx * 8);
    }
    return this.writeMessage(fieldNumber, raw);
  }

  finish() {
    return Buffer.from(this.buf.subarray(0, this.pos));
  }
}

/**
 * Pure-ESM Protobuf v3 binary wire reader with strict bounds and recursion guards.
 */
export class ProtoReader {
  constructor(buf, start = 0, end = buf.length, depth = 0) {
    this.buf = toBuffer(buf, 'protobuf input');
    this.pos = start;
    this.end = end;
    this.depth = depth;
  }

  eof() {
    return this.pos >= this.end;
  }

  readVarintBigInt() {
    let result = 0n;
    let shift = 0n;
    for (let count = 0; count < 10; count += 1) {
      if (this.pos >= this.end) {
        throw new Error('Truncated protobuf varint');
      }
      const byte = this.buf[this.pos++];
      if (count === 9 && byte > 0x01) {
        throw new Error('Protobuf varint overflow (exceeds 64 bits)');
      }
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new Error('Protobuf varint exceeds maximum 10-byte length');
  }

  readTag() {
    const raw = this.readVarintBigInt();
    const fieldNumber = Number(raw >> 3n);
    const wireType = Number(raw & 7n);
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber < 1 || fieldNumber > MAX_FIELD_NUMBER) {
      throw new Error(`Invalid protobuf field number: ${fieldNumber}`);
    }
    if (
      wireType !== WIRE_TYPE.VARINT &&
      wireType !== WIRE_TYPE.FIXED64 &&
      wireType !== WIRE_TYPE.LEN &&
      wireType !== WIRE_TYPE.FIXED32
    ) {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }
    return { fieldNumber, wireType };
  }

  readLength() {
    const raw = this.readVarintBigInt();
    const len = Number(raw);
    if (!Number.isSafeInteger(len) || len < 0 || this.pos + len > this.end) {
      throw new Error(`Invalid or truncated length-delimited field (length=${raw})`);
    }
    return len;
  }

  readUint32() {
    return Number(BigInt.asUintN(32, this.readVarintBigInt()));
  }

  readInt32() {
    return Number(BigInt.asIntN(32, this.readVarintBigInt()));
  }

  readUint64() {
    return BigInt.asUintN(64, this.readVarintBigInt());
  }

  readInt64() {
    return BigInt.asIntN(64, this.readVarintBigInt());
  }

  readBool() {
    return this.readVarintBigInt() !== 0n;
  }

  readDouble() {
    if (this.pos + 8 > this.end) {
      throw new Error('Truncated protobuf fixed64/double');
    }
    const val = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return val;
  }

  readFixed64() {
    if (this.pos + 8 > this.end) {
      throw new Error('Truncated protobuf fixed64');
    }
    const val = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return val;
  }

  readFixed32() {
    if (this.pos + 4 > this.end) {
      throw new Error('Truncated protobuf fixed32');
    }
    const val = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return val;
  }

  readBytes() {
    const len = this.readLength();
    const out = Buffer.from(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return out;
  }

  readString() {
    const len = this.readLength();
    const out = this.buf.toString('utf8', this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  subReader() {
    if (this.depth >= MAX_NESTING_DEPTH) {
      throw new Error(`Protobuf message nesting exceeds max depth (${MAX_NESTING_DEPTH})`);
    }
    const len = this.readLength();
    const start = this.pos;
    this.pos += len;
    return new ProtoReader(this.buf, start, start + len, this.depth + 1);
  }

  readPacked(readItem) {
    const sub = this.subReader();
    const out = [];
    while (!sub.eof()) {
      out.push(readItem(sub));
    }
    return out;
  }

  skipField(wireType) {
    switch (wireType) {
      case WIRE_TYPE.VARINT:
        this.readVarintBigInt();
        return;
      case WIRE_TYPE.FIXED64:
        if (this.pos + 8 > this.end) throw new Error('Truncated fixed64 field');
        this.pos += 8;
        return;
      case WIRE_TYPE.LEN: {
        const len = this.readLength();
        this.pos += len;
        return;
      }
      case WIRE_TYPE.FIXED32:
        if (this.pos + 4 > this.end) throw new Error('Truncated fixed32 field');
        this.pos += 4;
        return;
      default:
        throw new Error(`Cannot skip unsupported wire type: ${wireType}`);
    }
  }
}

// ---------- FieldValue, ProtocolRef, SessionAuth ----------

/**
 * Encode an `agentbus.v2.FieldValue` message.
 * Accepts either a plain primitive (`string`, `boolean`, safe integer `number`, `bigint`)
 * or a typed `FieldValue` object (`{ value: { kind, ... } }` or `{ string_value | int_value | bool_value }`).
 */
export function encodeFieldValue(val) {
  const w = new ProtoWriter(32);
  if (val === undefined || val === null) {
    return w.finish();
  }
  if (typeof val === 'string') {
    w.writeString(1, val, { explicit: true });
    return w.finish();
  }
  if (typeof val === 'boolean') {
    w.writeBool(3, val, { explicit: true });
    return w.finish();
  }
  if (typeof val === 'bigint' || (typeof val === 'number' && Number.isInteger(val))) {
    w.writeInt64(2, val, { explicit: true });
    return w.finish();
  }
  if (typeof val === 'object') {
    if (val.value && typeof val.value === 'object') {
      const inner = val.value;
      if (inner.kind === 'string_value') {
        w.writeString(1, inner.string_value, { explicit: true });
        return w.finish();
      }
      if (inner.kind === 'int_value') {
        w.writeInt64(2, inner.int_value, { explicit: true });
        return w.finish();
      }
      if (inner.kind === 'bool_value') {
        w.writeBool(3, inner.bool_value, { explicit: true });
        return w.finish();
      }
      throw new TypeError(`Unsupported FieldValue oneof kind: ${String(inner.kind)}`);
    }
    if (Object.hasOwn(val, 'string_value') && val.string_value !== undefined) {
      w.writeString(1, val.string_value, { explicit: true });
      return w.finish();
    }
    if (Object.hasOwn(val, 'int_value') && val.int_value !== undefined) {
      w.writeInt64(2, val.int_value, { explicit: true });
      return w.finish();
    }
    if (Object.hasOwn(val, 'bool_value') && val.bool_value !== undefined) {
      w.writeBool(3, val.bool_value, { explicit: true });
      return w.finish();
    }
    if (Object.keys(val).length === 0) {
      return w.finish();
    }
  }
  throw new TypeError(`Unsupported FieldValue: ${String(val)}`);
}

function readFieldValue(reader) {
  let value;
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'FieldValue.string_value');
        value = { kind: 'string_value', string_value: reader.readString() };
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'FieldValue.int_value');
        value = { kind: 'int_value', int_value: toSafeNumberOrBigInt(reader.readInt64()) };
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'FieldValue.bool_value');
        value = { kind: 'bool_value', bool_value: reader.readBool() };
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return value ? { value } : {};
}

function unwrapFieldValue(fv) {
  if (!fv || !fv.value) return null;
  switch (fv.value.kind) {
    case 'string_value':
      return fv.value.string_value;
    case 'int_value':
      return fv.value.int_value;
    case 'bool_value':
      return fv.value.bool_value;
    default:
      return null;
  }
}

/** Decode an `agentbus.v2.FieldValue` message from raw bytes. */
export function decodeFieldValue(buf) {
  return readFieldValue(new ProtoReader(toBuffer(buf, 'FieldValue')));
}

function encodeProtocolRef(ref) {
  const w = new ProtoWriter(128);
  if (!ref || typeof ref !== 'object') return w.finish();
  if (ref.id !== undefined) w.writeString(1, ref.id);
  if (ref.sequence !== undefined) w.writeUint64(2, ref.sequence);
  if (ref.revision !== undefined) w.writeString(3, ref.revision);
  if (ref.digest !== undefined) w.writeString(4, ref.digest);
  return w.finish();
}

function readProtocolRef(reader, target = { id: '', sequence: 0, revision: '', digest: '' }) {
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'ProtocolRef.id');
        target.id = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'ProtocolRef.sequence');
        target.sequence = toSafeNumberOrBigInt(reader.readUint64());
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'ProtocolRef.revision');
        target.revision = reader.readString();
        break;
      case 4:
        expectWireType(wireType, WIRE_TYPE.LEN, 'ProtocolRef.digest');
        target.digest = reader.readString();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return target;
}

function encodeSessionAuth(sa) {
  const w = new ProtoWriter(160);
  if (!sa || typeof sa !== 'object') return w.finish();
  if (sa.id !== undefined) w.writeString(1, sa.id);
  const sigB64 = sa.signature_b64 !== undefined ? sa.signature_b64 : sa.sig;
  let sigBytes = sa.signature;
  if (sigBytes === undefined && typeof sa.sig === 'string' && sa.sig.length > 0) {
    sigBytes = Buffer.from(sa.sig, 'base64');
  }
  if (sigBytes !== undefined) w.writeBytes(2, sigBytes);
  if (sigB64 !== undefined) w.writeString(3, sigB64);
  return w.finish();
}

function readSessionAuth(
  reader,
  target = { id: '', signature: Buffer.alloc(0), signature_b64: '' },
) {
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SessionAuth.id');
        target.id = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SessionAuth.signature');
        target.signature = reader.readBytes();
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SessionAuth.signature_b64');
        target.signature_b64 = reader.readString();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return target;
}

// ---------- Envelope ----------

/**
 * Encode an `agentbus.v2.Envelope` to raw Protobuf v3 binary bytes.
 */
export function encodeEnvelope(env) {
  if (!env || typeof env !== 'object') {
    throw new TypeError('Envelope must be an object');
  }
  const w = new ProtoWriter(256);
  if (env.id !== undefined) w.writeString(1, env.id);
  if (env.room !== undefined && env.room !== null) {
    w.writeString(2, env.room, { explicit: true });
  }
  if (env.thread !== undefined) w.writeString(3, env.thread);
  if (env.from !== undefined) w.writeString(4, env.from);
  if (env.to !== undefined) w.writeString(5, env.to);
  if (env.marker !== undefined) w.writeString(6, env.marker);
  if (env.subject !== undefined) w.writeString(7, env.subject);
  if (env.body !== undefined) w.writeString(8, env.body);
  if (Array.isArray(env.refs)) {
    for (const ref of env.refs) w.writeString(9, ref, { explicit: true });
  }
  if (env.reply_to !== undefined && env.reply_to !== null) {
    w.writeString(10, env.reply_to, { explicit: true });
  }
  if (env.needs !== undefined && env.needs !== null) {
    w.writeEnum(11, needsFromString(env.needs));
  }
  if (env.ts !== undefined) w.writeString(12, env.ts);
  if (env.ts_unix_ns !== undefined && env.ts_unix_ns !== null) {
    w.writeInt64(13, env.ts_unix_ns);
  }
  if (env.ttl !== undefined && env.ttl !== null) {
    w.writeDouble(14, env.ttl, { explicit: true });
  }
  if (Array.isArray(env.via)) {
    for (const hop of env.via) w.writeString(15, hop, { explicit: true });
  }
  if (env.v !== undefined && env.v !== null) {
    w.writeString(16, env.v, { explicit: true });
  }
  if (env.protocol !== undefined && env.protocol !== null) {
    w.writeMessage(17, encodeProtocolRef(env.protocol));
  }
  if (env.protocol_fields && typeof env.protocol_fields === 'object') {
    const keys = Object.keys(env.protocol_fields).sort();
    for (const key of keys) {
      if (UNSAFE_MAP_KEYS.has(key)) continue;
      const val = env.protocol_fields[key];
      if (val === undefined) continue;
      const entry = new ProtoWriter(64);
      entry.writeString(1, key);
      entry.writeMessage(2, encodeFieldValue(val));
      w.writeMessage(18, entry.finish());
    }
  }
  if (env.session_auth !== undefined && env.session_auth !== null) {
    w.writeMessage(19, encodeSessionAuth(env.session_auth));
  }
  return w.finish();
}

function readEnvelope(reader, opts = {}, target = null) {
  const out = target ?? {
    id: '',
    thread: '',
    from: '',
    to: '',
    marker: '',
    subject: '',
    body: '',
    refs: [],
    needs: NEEDS.UNSPECIFIED,
    ts: '',
    ts_unix_ns: 0n,
    via: [],
    protocol_fields: {},
  };
  const rawFieldValues = Boolean(opts.rawFieldValues);

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.id');
        out.id = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.room');
        out.room = reader.readString();
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.thread');
        out.thread = reader.readString();
        break;
      case 4:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.from');
        out.from = reader.readString();
        break;
      case 5:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.to');
        out.to = reader.readString();
        break;
      case 6:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.marker');
        out.marker = reader.readString();
        break;
      case 7:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.subject');
        out.subject = reader.readString();
        break;
      case 8:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.body');
        out.body = reader.readString();
        break;
      case 9:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.refs');
        out.refs.push(reader.readString());
        break;
      case 10:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.reply_to');
        out.reply_to = reader.readString();
        break;
      case 11:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'Envelope.needs');
        out.needs = reader.readInt32();
        break;
      case 12:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.ts');
        out.ts = reader.readString();
        break;
      case 13:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'Envelope.ts_unix_ns');
        out.ts_unix_ns = reader.readInt64();
        break;
      case 14:
        expectWireType(wireType, WIRE_TYPE.FIXED64, 'Envelope.ttl');
        out.ttl = reader.readDouble();
        break;
      case 15:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.via');
        out.via.push(reader.readString());
        break;
      case 16:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.v');
        out.v = reader.readString();
        break;
      case 17:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.protocol');
        out.protocol = readProtocolRef(reader.subReader(), out.protocol);
        break;
      case 18: {
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.protocol_fields');
        const entryReader = reader.subReader();
        let mapKey = '';
        let mapVal = {};
        while (!entryReader.eof()) {
          const entryTag = entryReader.readTag();
          if (entryTag.fieldNumber === 1) {
            expectWireType(entryTag.wireType, WIRE_TYPE.LEN, 'Envelope.protocol_fields.key');
            mapKey = entryReader.readString();
          } else if (entryTag.fieldNumber === 2) {
            expectWireType(entryTag.wireType, WIRE_TYPE.LEN, 'Envelope.protocol_fields.value');
            mapVal = readFieldValue(entryReader.subReader());
          } else {
            entryReader.skipField(entryTag.wireType);
          }
        }
        if (!UNSAFE_MAP_KEYS.has(mapKey)) {
          out.protocol_fields[mapKey] = rawFieldValues ? mapVal : unwrapFieldValue(mapVal);
        }
        break;
      }
      case 19:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Envelope.session_auth');
        out.session_auth = readSessionAuth(reader.subReader(), out.session_auth);
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

/**
 * Decode an `agentbus.v2.Envelope` from raw or `AB2\x00`-framed Protobuf v3 bytes.
 */
export function decodeEnvelope(buf, opts = {}) {
  const payload = unwrapPayload(buf, opts.allowFramed !== false);
  return readEnvelope(new ProtoReader(payload), opts);
}

// ---------- BackboneEvent and nested events ----------

function encodeRoom(room) {
  const w = new ProtoWriter(192);
  if (!room || typeof room !== 'object') return w.finish();
  if (room.name !== undefined) w.writeString(1, room.name);
  if (room.owner !== undefined) w.writeString(2, room.owner);
  if (room.purpose !== undefined) w.writeString(3, room.purpose);
  if (room.subject !== undefined && room.subject !== null) {
    w.writeString(4, room.subject, { explicit: true });
  }
  if (room.private !== undefined) w.writeBool(5, room.private);
  if (room.state !== undefined && room.state !== null) {
    w.writeEnum(6, roomStateFromString(room.state));
  }
  if (Array.isArray(room.refs)) {
    for (const ref of room.refs) w.writeString(7, ref, { explicit: true });
  }
  if (room.created_at !== undefined) w.writeString(8, room.created_at);
  if (room.archived_at !== undefined && room.archived_at !== null) {
    w.writeString(9, room.archived_at, { explicit: true });
  }
  if (room.created_unix_ns !== undefined && room.created_unix_ns !== null) {
    w.writeInt64(10, room.created_unix_ns);
  }
  if (room.archived_unix_ns !== undefined && room.archived_unix_ns !== null) {
    w.writeInt64(11, room.archived_unix_ns);
  }
  return w.finish();
}

function readRoom(reader, target = null) {
  const out = target ?? {
    name: '',
    owner: '',
    purpose: '',
    private: false,
    state: ROOM_STATE.UNSPECIFIED,
    refs: [],
    created_at: '',
    created_unix_ns: 0n,
    archived_unix_ns: 0n,
  };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Room.name');
        out.name = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Room.owner');
        out.owner = reader.readString();
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Room.purpose');
        out.purpose = reader.readString();
        break;
      case 4:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Room.subject');
        out.subject = reader.readString();
        break;
      case 5:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'Room.private');
        out.private = reader.readBool();
        break;
      case 6:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'Room.state');
        out.state = reader.readInt32();
        break;
      case 7:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Room.refs');
        out.refs.push(reader.readString());
        break;
      case 8:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Room.created_at');
        out.created_at = reader.readString();
        break;
      case 9:
        expectWireType(wireType, WIRE_TYPE.LEN, 'Room.archived_at');
        out.archived_at = reader.readString();
        break;
      case 10:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'Room.created_unix_ns');
        out.created_unix_ns = reader.readInt64();
        break;
      case 11:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'Room.archived_unix_ns');
        out.archived_unix_ns = reader.readInt64();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeRoomUpdateChanges(changes) {
  const w = new ProtoWriter(128);
  if (!changes || typeof changes !== 'object') return w.finish();
  if (changes.purpose !== undefined && changes.purpose !== null) {
    w.writeString(1, changes.purpose, { explicit: true });
  }
  if (changes.clear_subject !== undefined) w.writeBool(2, changes.clear_subject);
  if (changes.subject !== undefined && changes.subject !== null) {
    w.writeString(3, changes.subject, { explicit: true });
  }
  if (changes.replace_refs !== undefined) w.writeBool(4, changes.replace_refs);
  if (Array.isArray(changes.refs)) {
    for (const ref of changes.refs) w.writeString(5, ref, { explicit: true });
  }
  return w.finish();
}

function readRoomUpdateChanges(reader, target = null) {
  const out = target ?? {
    clear_subject: false,
    replace_refs: false,
    refs: [],
  };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RoomUpdateChanges.purpose');
        out.purpose = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'RoomUpdateChanges.clear_subject');
        out.clear_subject = reader.readBool();
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RoomUpdateChanges.subject');
        out.subject = reader.readString();
        break;
      case 4:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'RoomUpdateChanges.replace_refs');
        out.replace_refs = reader.readBool();
        break;
      case 5:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RoomUpdateChanges.refs');
        out.refs.push(reader.readString());
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeMemberChange(change) {
  const w = new ProtoWriter(64);
  if (!change || typeof change !== 'object') return w.finish();
  if (change.address !== undefined) w.writeString(1, change.address);
  if (change.status !== undefined) w.writeString(2, change.status);
  return w.finish();
}

function readMemberChange(reader) {
  const out = { address: '', status: '' };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'MemberChange.address');
        out.address = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'MemberChange.status');
        out.status = reader.readString();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodePostEvent(post) {
  const w = new ProtoWriter(256);
  if (!post || typeof post !== 'object') return w.finish();
  if (post.envelope !== undefined && post.envelope !== null) {
    w.writeMessage(1, encodeEnvelope(post.envelope));
  }
  if (Array.isArray(post.targets)) {
    for (const target of post.targets) w.writeString(2, target, { explicit: true });
  }
  return w.finish();
}

function readPostEvent(reader, opts, target = null) {
  const out = target ?? { targets: [] };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'PostEvent.envelope');
        out.envelope = readEnvelope(reader.subReader(), opts, out.envelope);
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'PostEvent.targets');
        out.targets.push(reader.readString());
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeCreateRoomEvent(ev) {
  const w = new ProtoWriter(192);
  if (!ev || typeof ev !== 'object') return w.finish();
  if (ev.room !== undefined && ev.room !== null) {
    w.writeMessage(1, encodeRoom(ev.room));
  }
  return w.finish();
}

function readCreateRoomEvent(reader, target = null) {
  const out = target ?? {};
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'CreateRoomEvent.room');
        out.room = readRoom(reader.subReader(), out.room);
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeUpdateRoomEvent(ev) {
  const w = new ProtoWriter(160);
  if (!ev || typeof ev !== 'object') return w.finish();
  if (ev.name !== undefined) w.writeString(1, ev.name);
  if (ev.changes !== undefined && ev.changes !== null) {
    w.writeMessage(2, encodeRoomUpdateChanges(ev.changes));
  }
  return w.finish();
}

function readUpdateRoomEvent(reader, target = null) {
  const out = target ?? { name: '' };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'UpdateRoomEvent.name');
        out.name = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'UpdateRoomEvent.changes');
        out.changes = readRoomUpdateChanges(reader.subReader(), out.changes);
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeMembersEvent(ev) {
  const w = new ProtoWriter(128);
  if (!ev || typeof ev !== 'object') return w.finish();
  if (ev.name !== undefined) w.writeString(1, ev.name);
  if (Array.isArray(ev.changes)) {
    for (const change of ev.changes) w.writeMessage(2, encodeMemberChange(change));
  }
  return w.finish();
}

function readMembersEvent(reader, target = null) {
  const out = target ?? { name: '', changes: [] };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'MembersEvent.name');
        out.name = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'MembersEvent.changes');
        out.changes.push(readMemberChange(reader.subReader()));
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeArchiveRoomEvent(ev) {
  const w = new ProtoWriter(64);
  if (!ev || typeof ev !== 'object') return w.finish();
  if (ev.name !== undefined) w.writeString(1, ev.name);
  if (ev.at !== undefined) w.writeString(2, ev.at);
  return w.finish();
}

function readArchiveRoomEvent(reader, target = null) {
  const out = target ?? { name: '', at: '' };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'ArchiveRoomEvent.name');
        out.name = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'ArchiveRoomEvent.at');
        out.at = reader.readString();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeProtocolBarrierEvent(ev) {
  const w = new ProtoWriter(160);
  if (!ev || typeof ev !== 'object') return w.finish();
  if (ev.previous !== undefined) w.writeString(1, ev.previous);
  if (ev.ref !== undefined && ev.ref !== null) {
    w.writeMessage(2, encodeProtocolRef(ev.ref));
  }
  return w.finish();
}

function readProtocolBarrierEvent(reader, target = null) {
  const out = target ?? { previous: '' };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'ProtocolBarrierEvent.previous');
        out.previous = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'ProtocolBarrierEvent.ref');
        out.ref = readProtocolRef(reader.subReader(), out.ref);
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeBindingEvent(ev) {
  const w = new ProtoWriter(64);
  if (!ev || typeof ev !== 'object') return w.finish();
  if (ev.endpoint !== undefined) w.writeString(1, ev.endpoint);
  if (ev.principal !== undefined) w.writeString(2, ev.principal);
  return w.finish();
}

function readBindingEvent(reader, target = null) {
  const out = target ?? { endpoint: '', principal: '' };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BindingEvent.endpoint');
        out.endpoint = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BindingEvent.principal');
        out.principal = reader.readString();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

function encodeRuntimeEvent(ev) {
  const w = new ProtoWriter(128);
  if (!ev || typeof ev !== 'object') return w.finish();
  if (ev.id !== undefined) w.writeString(1, ev.id);
  if (ev.event_type !== undefined) w.writeString(2, ev.event_type);
  if (ev.tier !== undefined) w.writeString(3, ev.tier);
  if (ev.actor !== undefined) w.writeString(4, ev.actor);
  if (ev.data_json !== undefined) w.writeString(5, ev.data_json);
  return w.finish();
}

function readRuntimeEvent(reader, target = null) {
  const out = target ?? { id: '', event_type: '', tier: '', actor: '', data_json: '' };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RuntimeEvent.id');
        out.id = reader.readString();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RuntimeEvent.event_type');
        out.event_type = reader.readString();
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RuntimeEvent.tier');
        out.tier = reader.readString();
        break;
      case 4:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RuntimeEvent.actor');
        out.actor = reader.readString();
        break;
      case 5:
        expectWireType(wireType, WIRE_TYPE.LEN, 'RuntimeEvent.data_json');
        out.data_json = reader.readString();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

const BACKBONE_BODY_ENCODERS = Object.freeze({
  post: { fieldNumber: 10, encode: encodePostEvent },
  create_room: { fieldNumber: 11, encode: encodeCreateRoomEvent },
  update_room: { fieldNumber: 12, encode: encodeUpdateRoomEvent },
  members: { fieldNumber: 13, encode: encodeMembersEvent },
  archive_room: { fieldNumber: 14, encode: encodeArchiveRoomEvent },
  protocol_barrier: { fieldNumber: 15, encode: encodeProtocolBarrierEvent },
  binding: { fieldNumber: 16, encode: encodeBindingEvent },
  runtime: { fieldNumber: 17, encode: encodeRuntimeEvent },
});

function resolveBackboneBody(ev) {
  if (ev.body && typeof ev.body === 'object') {
    const { kind } = ev.body;
    if (typeof kind !== 'string' || !Object.hasOwn(BACKBONE_BODY_ENCODERS, kind)) {
      throw new TypeError(`Unknown BackboneEvent body kind: ${String(kind)}`);
    }
    const payload = ev.body[kind] !== undefined ? ev.body[kind] : ev.body.value;
    return { kind, payload };
  }
  for (const kind of Object.keys(BACKBONE_BODY_ENCODERS)) {
    if (ev[kind] !== undefined && ev[kind] !== null) {
      return { kind, payload: ev[kind] };
    }
  }
  return null;
}

/**
 * Encode an `agentbus.v2.BackboneEvent` to raw Protobuf v3 binary bytes.
 */
export function encodeBackboneEvent(ev) {
  if (!ev || typeof ev !== 'object') {
    throw new TypeError('BackboneEvent must be an object');
  }
  const w = new ProtoWriter(256);
  if (ev.v !== undefined) w.writeUint32(1, ev.v);
  if (ev.seq !== undefined && ev.seq !== null) w.writeUint64(2, ev.seq);
  if (ev.cursor !== undefined) w.writeString(3, ev.cursor);
  if (ev.ts !== undefined) w.writeString(4, ev.ts);
  if (ev.ts_unix_ns !== undefined && ev.ts_unix_ns !== null) {
    w.writeInt64(5, ev.ts_unix_ns);
  }
  if (ev.source !== undefined) w.writeString(6, ev.source);

  const resolved = resolveBackboneBody(ev);
  if (resolved) {
    const spec = BACKBONE_BODY_ENCODERS[resolved.kind];
    w.writeMessage(spec.fieldNumber, spec.encode(resolved.payload));
  }
  return w.finish();
}

/**
 * Decode an `agentbus.v2.BackboneEvent` from raw or `AB2\x00`-framed Protobuf v3 bytes.
 */
export function decodeBackboneEvent(buf, opts = {}) {
  const payload = unwrapPayload(buf, opts.allowFramed !== false);
  const reader = new ProtoReader(payload);
  const out = {
    v: 0,
    seq: 0,
    cursor: '',
    ts: '',
    ts_unix_ns: 0n,
    source: '',
  };

  const mergeBody = (kind, readFn) => {
    const prev = out.body?.kind === kind ? out.body[kind] : null;
    out.body = { kind, [kind]: readFn(reader.subReader(), prev) };
  };

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'BackboneEvent.v');
        out.v = reader.readUint32();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'BackboneEvent.seq');
        out.seq = toSafeNumberOrBigInt(reader.readUint64());
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.cursor');
        out.cursor = reader.readString();
        break;
      case 4:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.ts');
        out.ts = reader.readString();
        break;
      case 5:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'BackboneEvent.ts_unix_ns');
        out.ts_unix_ns = reader.readInt64();
        break;
      case 6:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.source');
        out.source = reader.readString();
        break;
      case 10:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.post');
        mergeBody('post', (sub, prev) => readPostEvent(sub, opts, prev));
        break;
      case 11:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.create_room');
        mergeBody('create_room', readCreateRoomEvent);
        break;
      case 12:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.update_room');
        mergeBody('update_room', readUpdateRoomEvent);
        break;
      case 13:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.members');
        mergeBody('members', readMembersEvent);
        break;
      case 14:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.archive_room');
        mergeBody('archive_room', readArchiveRoomEvent);
        break;
      case 15:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.protocol_barrier');
        mergeBody('protocol_barrier', readProtocolBarrierEvent);
        break;
      case 16:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.binding');
        mergeBody('binding', readBindingEvent);
        break;
      case 17:
        expectWireType(wireType, WIRE_TYPE.LEN, 'BackboneEvent.runtime');
        mergeBody('runtime', readRuntimeEvent);
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

// ---------- SignedFrame & Verify-Before-Parse Ed25519 ----------

function parseEd25519PrivateKey(key) {
  let obj;
  if (key instanceof crypto.KeyObject) {
    obj = key;
  } else if (typeof key === 'string') {
    obj = key.startsWith('-----BEGIN ')
      ? crypto.createPrivateKey(key)
      : crypto.createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' });
  } else if (key instanceof Uint8Array) {
    const buf = toBuffer(key, 'privateKeyPem');
    obj = buf.subarray(0, 11).toString('utf8') === '-----BEGIN '
      ? crypto.createPrivateKey(buf)
      : crypto.createPrivateKey({ key: buf, format: 'der', type: 'pkcs8' });
  } else {
    throw new TypeError('Unsupported Ed25519 private key format');
  }
  if (obj.type !== 'private' || obj.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('Expected an Ed25519 private key');
  }
  return obj;
}

function parseEd25519PublicKey(key) {
  let obj;
  if (key instanceof crypto.KeyObject) {
    obj = key;
  } else if (typeof key === 'string') {
    if (key.startsWith('-----BEGIN ')) {
      obj = crypto.createPublicKey(key);
    } else if (HEX64_RE.test(key)) {
      obj = crypto.createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key, 'hex').toString('base64url') },
        format: 'jwk',
      });
    } else {
      obj = crypto.createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
    }
  } else if (key instanceof Uint8Array) {
    const buf = toBuffer(key, 'publicKeyPem');
    if (buf.length === 32) {
      obj = crypto.createPublicKey({
        key: { kty: 'OKP', crv: 'Ed25519', x: buf.toString('base64url') },
        format: 'jwk',
      });
    } else if (buf.subarray(0, 11).toString('utf8') === '-----BEGIN ') {
      obj = crypto.createPublicKey(buf);
    } else {
      obj = crypto.createPublicKey({ key: buf, format: 'der', type: 'spki' });
    }
  } else {
    throw new TypeError('Unsupported Ed25519 public key format');
  }
  if (obj.type !== 'public' || obj.asymmetricKeyType !== 'ed25519') {
    throw new TypeError('Expected an Ed25519 public key');
  }
  return obj;
}

function signedFrameSigningInput(domain, payload) {
  if (typeof domain !== 'string' || domain.length === 0) {
    throw new Error('SignedFrame domain must be a non-empty string');
  }
  return Buffer.concat([
    Buffer.from(domain, 'utf8'),
    Buffer.from([0x00]),
    toBuffer(payload, 'SignedFrame.payload'),
  ]);
}

/**
 * Encode an `agentbus.v2.SignedFrame` to raw Protobuf v3 binary bytes.
 */
export function encodeSignedFrame(frame) {
  if (!frame || typeof frame !== 'object') {
    throw new TypeError('SignedFrame must be an object');
  }
  const w = new ProtoWriter(192);
  if (frame.wire_version !== undefined) w.writeUint32(1, frame.wire_version);
  if (frame.domain !== undefined) w.writeString(2, frame.domain);
  const keyId = frame.key_id !== undefined ? frame.key_id : frame.keyId;
  if (keyId !== undefined) w.writeString(3, keyId);
  if (frame.payload !== undefined) w.writeBytes(4, frame.payload);
  if (frame.signature !== undefined) w.writeBytes(5, frame.signature);
  return w.finish();
}

/**
 * Decode an `agentbus.v2.SignedFrame` wrapper without parsing its inner `payload`.
 */
export function decodeSignedFrame(buf, opts = {}) {
  const raw = unwrapPayload(buf, opts.allowFramed !== false);
  const reader = new ProtoReader(raw);
  const out = {
    wire_version: 0,
    domain: '',
    key_id: '',
    payload: Buffer.alloc(0),
    signature: Buffer.alloc(0),
  };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'SignedFrame.wire_version');
        out.wire_version = reader.readUint32();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SignedFrame.domain');
        out.domain = reader.readString();
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SignedFrame.key_id');
        out.key_id = reader.readString();
        break;
      case 4:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SignedFrame.payload');
        out.payload = reader.readBytes();
        break;
      case 5:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SignedFrame.signature');
        out.signature = reader.readBytes();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}

/**
 * Construct and Ed25519-sign a `SignedFrame` over `(domain || 0x00 || payload)`.
 * Returns the signed `SignedFrame` object ready for `encodeSignedFrame`.
 */
export function signFrame({
  domain,
  keyId,
  key_id,
  payload,
  privateKeyPem,
  privateKey,
  wireVersion = WIRE_VERSION_V2,
}) {
  const payloadBuf = Buffer.from(toBuffer(payload, 'payload'));
  const signingInput = signedFrameSigningInput(domain, payloadBuf);
  const privKey = parseEd25519PrivateKey(privateKeyPem ?? privateKey);
  const signature = crypto.sign(null, signingInput, privKey);
  return {
    wire_version: wireVersion,
    domain,
    key_id: keyId ?? key_id ?? '',
    payload: payloadBuf,
    signature,
  };
}

/**
 * Verify-before-parse Ed25519 verification for a `SignedFrame` (wire bytes or decoded object).
 * Checks `expectedDomain` and verifies the signature over `(domain || 0x00 || payload)` without
 * parsing `payload`. Throws on any verification or framing failure; returns the verified frame.
 */
export function verifyFrame(bufOrFrame, { expectedDomain, publicKeyPem, publicKey } = {}) {
  const frame = bufOrFrame instanceof Uint8Array
    ? decodeSignedFrame(bufOrFrame)
    : bufOrFrame;
  if (!frame || typeof frame !== 'object') {
    throw new TypeError('SignedFrame must be a Buffer, Uint8Array, or SignedFrame object');
  }
  if (typeof frame.domain !== 'string' || frame.domain.length === 0) {
    throw new Error('SignedFrame missing domain');
  }
  if (expectedDomain !== undefined) {
    if (typeof expectedDomain !== 'string' || expectedDomain.length === 0) {
      throw new Error('expectedDomain must be a non-empty string');
    }
    if (frame.domain !== expectedDomain) {
      throw new Error(
        `SignedFrame domain mismatch: expected "${expectedDomain}", got "${frame.domain}"`,
      );
    }
  }
  const sig = toBuffer(frame.signature, 'SignedFrame.signature');
  if (sig.length !== 64) {
    throw new Error(`Invalid Ed25519 signature length: expected 64 bytes, got ${sig.length}`);
  }
  const pubKey = parseEd25519PublicKey(publicKeyPem ?? publicKey);
  const payloadBuf = Buffer.from(toBuffer(frame.payload, 'SignedFrame.payload'));
  const signingInput = signedFrameSigningInput(frame.domain, payloadBuf);
  const valid = crypto.verify(null, signingInput, pubKey, sig);
  if (!valid) {
    throw new Error('SignedFrame Ed25519 signature verification failed');
  }
  return {
    wire_version: frame.wire_version ?? 0,
    domain: frame.domain,
    key_id: frame.key_id ?? frame.keyId ?? '',
    payload: payloadBuf,
    signature: Buffer.from(sig),
  };
}

// ---------- SealedFrame ----------

/**
 * Encode an `agentbus.v2.SealedFrame` to raw Protobuf v3 binary bytes.
 */
export function encodeSealedFrame(frame) {
  if (!frame || typeof frame !== 'object') {
    throw new TypeError('SealedFrame must be an object');
  }
  const w = new ProtoWriter(192);
  if (frame.wire_version !== undefined) w.writeUint32(1, frame.wire_version);
  const curvePub = frame.sender_curve_pub !== undefined
    ? frame.sender_curve_pub
    : frame.senderCurvePub;
  if (curvePub !== undefined) w.writeString(2, curvePub);
  if (frame.ciphertext !== undefined) w.writeBytes(3, frame.ciphertext);
  return w.finish();
}

/**
 * Decode an `agentbus.v2.SealedFrame` from raw or `AB2\x00`-framed Protobuf v3 bytes.
 */
export function decodeSealedFrame(buf, opts = {}) {
  const raw = unwrapPayload(buf, opts.allowFramed !== false);
  const reader = new ProtoReader(raw);
  const out = {
    wire_version: 0,
    sender_curve_pub: '',
    ciphertext: Buffer.alloc(0),
  };
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    switch (fieldNumber) {
      case 1:
        expectWireType(wireType, WIRE_TYPE.VARINT, 'SealedFrame.wire_version');
        out.wire_version = reader.readUint32();
        break;
      case 2:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SealedFrame.sender_curve_pub');
        out.sender_curve_pub = reader.readString();
        break;
      case 3:
        expectWireType(wireType, WIRE_TYPE.LEN, 'SealedFrame.ciphertext');
        out.ciphertext = reader.readBytes();
        break;
      default:
        reader.skipField(wireType);
        break;
    }
  }
  return out;
}
