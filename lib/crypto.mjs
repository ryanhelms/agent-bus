import crypto from 'node:crypto';
import { BusError } from './errors.mjs';
import { canonicalJson } from './util.mjs';

const HEX64_RE = /^[0-9a-f]{64}$/i;
const HEX128_RE = /^[0-9a-f]{128}$/i;
const VALID_ENCODINGS = new Set(['base64', 'hex', 'buffer']);

/** Compute SHA-256 digest of a string or byte buffer, returned as lowercase hex. */
export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Compute SHA-256 digest of a string or byte buffer, returned as standard base64. */
export function sha256Base64(input) {
  return crypto.createHash('sha256').update(input).digest('base64');
}

/**
 * Serialize a value into deterministic UTF-8 canonical JSON bytes.
 * With `strict: true` (default), rejects non-JSON values (`undefined`, `NaN`, `Infinity`, functions, symbols).
 */
export function canonicalBytes(value, { strict = true } = {}) {
  try {
    return Buffer.from(canonicalJson(value, { strict }), 'utf8');
  } catch (err) {
    if (err?.nonJson) {
      const wrapped = new BusError('invalid_canonical', 'Value cannot be serialized as canonical JSON');
      wrapped.nonJson = true;
      throw wrapped;
    }
    throw err;
  }
}

/** Generate an Ed25519 keypair in Node KeyObject, PEM, raw hex, and SPKI DER base64 forms. */
export function generateEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const rawPublic = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const publicHex = rawPublic.toString('hex');
  const publicDerBase64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  return {
    publicKey,
    privateKey,
    publicPem,
    privatePem,
    publicHex,
    publicDerBase64,
  };
}

function toEd25519PrivateKey(key) {
  let obj;
  if (key instanceof crypto.KeyObject) {
    obj = key;
  } else if (typeof key === 'string') {
    obj = key.startsWith('-----BEGIN ')
      ? crypto.createPrivateKey(key)
      : crypto.createPrivateKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'pkcs8' });
  } else if (Buffer.isBuffer(key) || key instanceof Uint8Array) {
    const buf = Buffer.from(key);
    obj = buf.subarray(0, 11).toString('utf8') === '-----BEGIN '
      ? crypto.createPrivateKey(buf)
      : crypto.createPrivateKey({ key: buf, format: 'der', type: 'pkcs8' });
  } else {
    throw new BusError('bad_key', 'Unsupported Ed25519 private key format');
  }
  if (obj.type !== 'private' || obj.asymmetricKeyType !== 'ed25519') {
    throw new BusError('bad_key', 'Expected an Ed25519 private key');
  }
  return obj;
}

function toEd25519PublicKey(key) {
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
  } else if (Buffer.isBuffer(key) || key instanceof Uint8Array) {
    const buf = Buffer.from(key);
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
    throw new BusError('bad_key', 'Unsupported Ed25519 public key format');
  }
  if (obj.type !== 'public' || obj.asymmetricKeyType !== 'ed25519') {
    throw new BusError('bad_key', 'Expected an Ed25519 public key');
  }
  return obj;
}

function domainPayloadBytes(domainTag, payload, { strict = true } = {}) {
  if (typeof domainTag !== 'string' || !domainTag.length) {
    throw new BusError('bad_signature_domain', 'Domain separation tag must be a non-empty string');
  }
  if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
    return Buffer.concat([Buffer.from(domainTag, 'utf8'), Buffer.from([0]), Buffer.from(payload)]);
  }
  return canonicalBytes([domainTag, payload], { strict });
}

/**
 * Produce a domain-separated Ed25519 signature over `[domainTag, payload]` canonical bytes
 * (or `domainTag || 0x00 || bytes` when `payload` is raw bytes).
 */
export function signDomain(domainTag, payload, privateKey, { encoding = 'base64', strict = true } = {}) {
  if (!VALID_ENCODINGS.has(encoding)) {
    throw new BusError('bad_config', `Unsupported signature encoding "${String(encoding)}"`);
  }
  const keyObj = toEd25519PrivateKey(privateKey);
  const bytes = domainPayloadBytes(domainTag, payload, { strict });
  const rawSig = crypto.sign(null, bytes, keyObj);
  return encoding === 'buffer' ? rawSig : rawSig.toString(encoding);
}

/**
 * Verify a domain-separated Ed25519 signature. Returns false on any format, key, or verification failure.
 */
export function verifyDomain(
  domainTag,
  payload,
  sig,
  publicKey,
  { encoding = 'base64', strictBase64 = false, strict = true } = {},
) {
  if (!VALID_ENCODINGS.has(encoding)) return false;
  if (typeof domainTag !== 'string' || !domainTag.length) return false;
  let sigBytes;
  try {
    if (encoding === 'buffer') {
      if (!Buffer.isBuffer(sig) && !(sig instanceof Uint8Array)) return false;
      sigBytes = Buffer.from(sig);
    } else if (encoding === 'base64') {
      if (typeof sig !== 'string') return false;
      if (strictBase64) {
        if (sig.length !== 88) return false;
        if (Buffer.from(sig, 'base64').toString('base64') !== sig) return false;
      }
      sigBytes = Buffer.from(sig, 'base64');
    } else if (encoding === 'hex') {
      if (typeof sig !== 'string' || !HEX128_RE.test(sig)) return false;
      sigBytes = Buffer.from(sig, 'hex');
    }
    if (!sigBytes || sigBytes.length !== 64) return false;
    const keyObj = toEd25519PublicKey(publicKey);
    const bytes = domainPayloadBytes(domainTag, payload, { strict });
    return crypto.verify(null, bytes, keyObj, sigBytes);
  } catch {
    return false;
  }
}
