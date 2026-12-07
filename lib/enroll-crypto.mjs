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
 * `header` is one string. Its exact bytes are the AAD and are carried as they are, so nothing is
 * re-serialised on the way back: who the grant is for, which key it is for, when it was issued and
 * when it expires cannot change without the tag failing. This gives confidentiality and integrity
 * for a holder of the private key. It does NOT prove who sealed it: the requester's public key is
 * public, so anyone who can post can seal to it (see README, "What the grant does not prove").
 */
export const LABEL = 'agent-bus enroll v1';
export const GRANT_LIFETIME_S = 900;
export const FINGERPRINT_WORDS = 8; // one word per byte of the hash: 8 words is 64 bits
const HEX = /^[0-9a-f]*$/;

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

/** A key pair: the raw 32-byte public key and the private key as PKCS#8 PEM. */
export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { publicKey: rawPublic(publicKey), privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

export function rawPublic(keyObject) {
  return Buffer.from(keyObject.export({ format: 'jwk' }).x, 'base64url');
}

export function publicKeyObject(raw) {
  if (!Buffer.isBuffer(raw) || raw.length !== 32) throw new BusError('bad_key', 'a public key is 32 bytes');
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw.toString('base64url') }, format: 'jwk' });
}

/** The raw public key that goes with a private PEM. */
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

const agree = (privatePem, publicRaw) => crypto.diffieHellman({ privateKey: crypto.createPrivateKey(privatePem), publicKey: publicKeyObject(publicRaw) });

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
  return { epk: ephemeral.publicKey.toString('hex'), nonce: nonce.toString('hex'), ct: ct.toString('hex'), tag: cipher.getAuthTag().toString('hex') };
}

/** The AES key a seal would use, for a test that proves it never appears in any traffic. */
export function sealKey({ recipientPublic, header, ephemeral }) {
  return deriveKey(agree(ephemeral.privatePem, recipientPublic), header, ephemeral.publicKey, recipientPublic);
}

/**
 * Open a sealed bundle with the private key. A wrong key, a changed header and a changed
 * ciphertext all fail the same way (`grant_undecryptable`): the caller learns nothing about which.
 */
export function open({ privatePem, header, sealed }) {
  const fail = () => new BusError('grant_undecryptable', 'the grant cannot be decrypted with this key (wrong key, or it was changed)');
  try {
    const { epk, nonce, ct, tag } = sealed;
    for (const [v, n] of [[epk, 64], [nonce, 24], [tag, 32]]) if (typeof v !== 'string' || v.length !== n || !HEX.test(v)) throw fail();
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
