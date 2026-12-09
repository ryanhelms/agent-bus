import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { BusError } from './errors.mjs';
import { ensureDir } from './util.mjs';
import { initSharedProtocolDirectory } from './protocol-storage.mjs';

export const hash = (data) => createHash('sha256').update(data).digest('hex');

export const canonical = (value) => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonical(value[k]))
        .join(',') +
      '}'
    );
  }
  const text = JSON.stringify(value);
  if (text === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new BusError('protocol_invalid', 'Value cannot be signed as JSON');
  }
  return text;
};

const fail = (msg) => {
  throw new BusError('protocol_keys', msg);
};

export function protocolKeyPaths(config) {
  const base = path.join(config.root, 'protocol-keys');
  const spec = config.protocol ?? {};
  const pub = spec.public_key_file ?? path.join(base, 'public.pem');
  const priv = spec.signing_key_file ?? path.join(base, 'signing.pem');
  if (!path.isAbsolute(pub) || !path.isAbsolute(priv) || path.resolve(pub) === path.resolve(priv)) {
    fail('Protocol keys need distinct absolute paths');
  }
  return { public_key_file: pub, signing_key_file: priv };
}

function keyText(file, secret) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if (e.code === 'ENOENT') {
      fail(secret ? 'Configure the publisher signing key or run agent-bus protocol init.' : 'Configure the trusted protocol public key.');
    }
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 16384) fail('Invalid protocol key file');
    if (secret && process.platform !== 'win32' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) {
      fail('The protocol signing key must be owner-private');
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function verificationKey(config) {
  const pem = keyText(protocolKeyPaths(config).public_key_file, false);
  if (!pem.toString('utf8').startsWith('-----BEGIN PUBLIC KEY-----')) {
    fail('Expected a public Ed25519 verification key');
  }
  const pub = createPublicKey(pem);
  if (pub.asymmetricKeyType !== 'ed25519') fail('Use an Ed25519 protocol verification key');
  return pub;
}

export function publicKeyFingerprint(pub) {
  return hash(pub.export({ type: 'spki', format: 'der' }));
}

export function signingKey(config) {
  const { signing_key_file: file } = protocolKeyPaths(config);
  const priv = createPrivateKey(keyText(file, true));
  const pub = verificationKey(config);
  if (priv.asymmetricKeyType !== 'ed25519' || !createPublicKey(priv).equals(pub)) {
    fail('The signing key does not match the configured trust root');
  }
  return priv;
}

function installExclusive(file, data, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = path.join(path.dirname(file), '.' + randomUUID() + '.tmp');
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode });
    try {
      fs.chmodSync(tmp, mode);
    } catch {}
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function initProtocolKeys({ config }) {
  const storage = config.protocol?.registry;
  if (storage?.directory && (storage.type ?? 'filesystem') === 'filesystem') {
    initSharedProtocolDirectory(storage.directory);
  }
  const paths = protocolKeyPaths(config);
  const pub = paths.public_key_file;
  const priv = paths.signing_key_file;
  if (!fs.existsSync(priv)) {
    if (fs.existsSync(pub)) fail('A public key already exists; supply its matching signing key');
    const pair = generateKeyPairSync('ed25519');
    installExclusive(priv, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), 0o600);
  }
  const expected = createPublicKey(createPrivateKey(keyText(priv, true)));
  if (expected.asymmetricKeyType !== 'ed25519') fail('Use Ed25519 protocol keys');
  installExclusive(pub, expected.export({ type: 'spki', format: 'pem' }), 0o644);
  signingKey(config);
  return { ...paths, fingerprint: publicKeyFingerprint(expected) };
}
