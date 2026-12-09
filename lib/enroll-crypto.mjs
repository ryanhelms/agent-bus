import crypto from 'node:crypto';
import { BusError } from './errors.mjs';
import { WORDS } from './enroll-words.mjs';

/**
 * Enrollment cryptography: Node `crypto` only, and nothing here knows a provider.
 *
 * A requester makes an X25519 key pair and publishes the public half. An approver seals a bundle to
 * that public key:
 *
 *   shared = X25519(ephemeral private, requester public)
 *   key    = HKDF-SHA256(shared, salt = SHA-256(header), info = label || ephemeral public || requester public)
 *   sealed = AES-256-GCM(key, random 96-bit nonce, aad = header, plaintext = bundle)
 *
 * The approver also signs the exact grant envelope (header + epk + nonce + ct + tag) with its Ed25519
 * signing key under domain tag `agent-bus-enroll-grant-v2`. The requester verifies that signature against
 * its pinned approver public key(s) before decrypting or applying the grant.
 */
export const LABEL = 'agent-bus enroll v1';
export const GRANT_SIGN_LABEL = 'agent-bus-enroll-grant-v2';
export const GRANT_LIFETIME_S = 900;
export const FINGERPRINT_WORDS = 8; // one word per byte of the hash: 8 words is 64 bits
const HEX = /^[0-9a-f]*$/;

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

/** An X25519 key pair: the raw 32-byte public key and the private key as PKCS#8 PEM. */
export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { publicKey: rawPublic(publicKey), privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** An Ed25519 approver signing key pair: raw 32-byte public key, 64-hex string, and PKCS#8 PEM. */
export function generateSigningKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = rawPublic(publicKey);
  return {
    publicKey: raw,
    publicHex: raw.toString('hex'),
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

export function rawPublic(keyObject) {
  return Buffer.from(keyObject.export({ format: 'jwk' }).x, 'base64url');
}

export function publicKeyObject(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new BusError('bad_key', 'a public key is 32 bytes');
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw.toString('base64url') }, format: 'jwk' });
}

export function signingPublicKeyObject(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new BusError('bad_key', 'a signing public key is 32 bytes');
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
}

/** The raw public key that goes with a private PEM (X25519 or Ed25519). */
export function publicFromPrivate(privatePem) {
  return rawPublic(crypto.createPublicKey(crypto.createPrivateKey(privatePem)));
}

/** SHA-256 of the public key, as hex: the full fingerprint that grants bind to. */
export const fingerprintHash = (publicRaw) => sha256(publicRaw).toString('hex');

/** The short, human-checkable form of a fingerprint: eight words, joined with hyphens. */
export function fingerprintWords(hash) {
  const bytes = Buffer.from(hash, 'hex');
  return Array.from(bytes.subarray(0, FINGERPRINT_WORDS), (b) => WORDS[b]).join('-');
}

/** Words typed by a person (any case, spaces or hyphens) as the canonical hyphenated form. */
export const normalizeWords = (typed) => String(typed).toLowerCase().split(/[\s-]+/).filter(Boolean).join('-');

function deriveKey(shared, header, ephemeralPublic, recipientPublic) {
  if (shared.every((b) => b === 0)) throw new BusError('grant_undecryptable', 'the key agreement failed');
  const info = Buffer.concat([Buffer.from(`${LABEL}\0`), ephemeralPublic, recipientPublic]);
  return Buffer.from(crypto.hkdfSync('sha256', shared, sha256(Buffer.from(header, 'utf8')), info, 32));
}

const agree = (privatePem, publicRaw) =>
  crypto.diffieHellman({ privateKey: crypto.createPrivateKey(privatePem), publicKey: publicKeyObject(publicRaw) });

/**
 * Seal `plaintext` (a Buffer) to `recipientPublic` (raw 32 bytes), binding `header` (a string).
 * `ephemeral` is for tests that recompute the keys; leave it out otherwise.
 * Returns hex strings: { epk, nonce, ct, tag }.
 */
export function seal({ recipientPublic, header, plaintext, ephemeral = generateKeyPair() }) {
  const key = deriveKey(agree(ephemeral.privatePem, recipientPublic), header, ephemeral.publicKey, recipientPublic);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(header, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    epk: ephemeral.publicKey.toString('hex'),
    nonce: nonce.toString('hex'),
    ct: ct.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
  };
}

/** The AES key a seal would use, for a test that proves it never appears in any traffic. */
export function sealKey({ recipientPublic, header, ephemeral }) {
  return deriveKey(agree(ephemeral.privatePem, recipientPublic), header, ephemeral.publicKey, recipientPublic);
}

/** Sign a sealed enrollment grant payload with the approver's Ed25519 private PEM. Returns 128-char hex. */
export function signGrant({ privatePem, header, sealed }) {
  const payload = Buffer.from(JSON.stringify([GRANT_SIGN_LABEL, header, sealed.epk, sealed.nonce, sealed.ct, sealed.tag]), 'utf8');
  return crypto.sign(null, payload, crypto.createPrivateKey(privatePem)).toString('hex');
}

/** Verify an enrollment grant Ed25519 signature (128-char hex) against a 64-char hex Ed25519 public key. */
export function verifyGrant({ publicHex, header, sealed, sig }) {
  if (typeof publicHex !== 'string' || publicHex.length !== 64 || !HEX.test(publicHex)) return false;
  if (typeof sig !== 'string' || sig.length !== 128 || !HEX.test(sig)) return false;
  try {
    const payload = Buffer.from(JSON.stringify([GRANT_SIGN_LABEL, header, sealed.epk, sealed.nonce, sealed.ct, sealed.tag]), 'utf8');
    return crypto.verify(null, payload, signingPublicKeyObject(Buffer.from(publicHex, 'hex')), Buffer.from(sig, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Open a sealed bundle with the private key. A wrong key, a changed header and a changed
 * ciphertext all fail the same way (`grant_undecryptable`): the caller learns nothing about which.
 */
export function open({ privatePem, header, sealed }) {
  const fail = () => new BusError('grant_undecryptable', 'the grant cannot be decrypted with this key (wrong key, or it was changed)');
  try {
    const { epk, nonce, ct, tag } = sealed;
    for (const [v, n] of [
      [epk, 64],
      [nonce, 24],
      [tag, 32],
    ]) {
      if (typeof v !== 'string' || v.length !== n || !HEX.test(v)) throw fail();
    }
    if (typeof ct !== 'string' || ct.length % 2 || !HEX.test(ct)) throw fail();
    const publicRaw = publicFromPrivate(privatePem);
    const key = deriveKey(agree(privatePem, Buffer.from(epk, 'hex')), header, Buffer.from(epk, 'hex'), publicRaw);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'hex'));
    decipher.setAAD(Buffer.from(header, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'hex')), decipher.final()]);
  } catch (err) {
    throw err instanceof BusError ? err : fail();
  }
}
