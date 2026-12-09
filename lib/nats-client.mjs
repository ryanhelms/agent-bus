import fs from 'node:fs';
import { BusError } from './errors.mjs';
import { registerSecret } from './secrets.mjs';

const AUTH_FIELDS = ['token_env', 'user_env', 'password_env', 'creds_file_env'];
const error = (message) => new BusError('bad_config', message);

export function validateNatsConfig(cfg) {
  const servers = cfg.servers ?? ['nats://127.0.0.1:4222'];
  if (!Array.isArray(servers) || !servers.length || servers.length > 32) {
    throw error('NATS servers must be a nonempty list of URLs');
  }
  for (const s of servers) {
    let url;
    try {
      url = new URL(s);
    } catch {
      throw error('Invalid NATS server URL');
    }
    if (
      typeof s !== 'string' ||
      !['nats:', 'tls:'].includes(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password ||
      !['', '/'].includes(url.pathname) ||
      url.search ||
      url.hash
    ) {
      throw error('Use a nats:// or tls:// server URL and configure credentials separately');
    }
  }
  for (const k of AUTH_FIELDS) {
    if (cfg[k] !== undefined && (typeof cfg[k] !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cfg[k]))) {
      throw error('Invalid NATS environment variable name');
    }
  }
  if (
    Boolean(cfg.user_env) !== Boolean(cfg.password_env) ||
    [cfg.user_env, cfg.creds_file_env, cfg.token_env].filter(Boolean).length > 1
  ) {
    throw error('Choose one NATS authentication method and supply both username and password environment names for user authentication');
  }
  if (cfg.provision !== undefined && typeof cfg.provision !== 'boolean') {
    throw error('NATS provision must be a boolean');
  }
  if (cfg.namespace !== undefined && (typeof cfg.namespace !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(cfg.namespace))) {
    throw error('Invalid Agent Bus NATS namespace');
  }
  if (cfg.bucket !== undefined && (typeof cfg.bucket !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(cfg.bucket))) {
    throw error('Invalid JetStream bucket name');
  }
  if (cfg.tls !== undefined) {
    if (
      !cfg.tls ||
      typeof cfg.tls !== 'object' ||
      Array.isArray(cfg.tls) ||
      Object.entries(cfg.tls).some(([k, v]) => !['ca_file', 'cert_file', 'key_file'].includes(k) || typeof v !== 'string' || !v.length) ||
      Boolean(cfg.tls.cert_file) !== Boolean(cfg.tls.key_file)
    ) {
      throw error('Invalid NATS TLS certificate configuration');
    }
  }
  for (const k of ['timeout_ms', 'rpc_timeout_ms']) {
    if (cfg[k] !== undefined && (!Number.isSafeInteger(cfg[k]) || cfg[k] < 1 || cfg[k] > 120000)) {
      throw error('NATS timeout must be 1–120000 ms');
    }
  }
  if (cfg.replicas !== undefined && (!Number.isInteger(cfg.replicas) || cfg.replicas < 1 || cfg.replicas > 5)) {
    throw error('JetStream replicas must be 1–5');
  }
  return cfg;
}

/** Open a core NATS connection without eager JetStream/KVM setup. */
export async function openNats(cfg, { env = process.env, name = 'agent-bus' } = {}) {
  validateNatsConfig(cfg);
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw error('The NATS provider requires Node.js 22 or later');
  }
  const { connect, credsAuthenticator } = await import('./vendor/nats-sdk.mjs');
  const readEnv = (varName) => {
    const v = env[varName];
    if (!v) throw new BusError('credential_missing', 'Missing NATS credential in ' + varName);
    if (varName !== cfg.user_env) registerSecret(v);
    return v;
  };
  const servers = cfg.servers ?? ['nats://127.0.0.1:4222'];
  const opts = {
    name,
    servers,
    timeout: cfg.timeout_ms ?? 5000,
    reconnect: true,
    maxReconnectAttempts: -1,
    reconnectTimeWait: 300,
    waitOnFirstConnect: false,
  };
  if (cfg.token_env) {
    const value = readEnv(cfg.token_env);
    opts.token = value;
  }
  if (cfg.user_env) {
    opts.user = readEnv(cfg.user_env);
    opts.pass = readEnv(cfg.password_env);
  }
  if (cfg.creds_file_env) {
    opts.authenticator = credsAuthenticator(fs.readFileSync(readEnv(cfg.creds_file_env)));
  }
  if (cfg.tls || servers.some((s) => new URL(s).protocol === 'tls:')) {
    opts.tls = { caFile: cfg.tls?.ca_file, certFile: cfg.tls?.cert_file, keyFile: cfg.tls?.key_file };
  }
  if (cfg.inbox_prefix) {
    if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(cfg.inbox_prefix)) {
      throw error('Invalid NATS reply inbox prefix');
    }
    opts.inboxPrefix = cfg.inbox_prefix;
  }
  const nc = await connect(opts);
  return {
    nc,
    close() {
      return nc.close();
    },
  };
}

/** Keep the SDK lazy so filesystem and Slack users do not load a NATS client. */
export async function openJetStream(cfg, { env = process.env, name = 'agent-bus' } = {}) {
  const { nc } = await openNats(cfg, { env, name });
  try {
    const { jetstream, jetstreamManager, Kvm } = await import('./vendor/nats-sdk.mjs');
    const jsOpts = { checkAPI: false, timeout: cfg.timeout_ms ?? 5000 };
    const js = jetstream(nc, jsOpts);
    const jsm = await jetstreamManager(nc, jsOpts);
    const buckets = new Kvm(js);
    return {
      nc,
      js,
      jsm,
      kv(bucket, { create = false, history = 1 } = {}) {
        return create ? buckets.create(bucket, { history, replicas: cfg.replicas ?? 1 }) : buckets.open(bucket);
      },
      close() {
        return nc.close();
      },
    };
  } catch (err) {
    await nc.close();
    throw err;
  }
}
