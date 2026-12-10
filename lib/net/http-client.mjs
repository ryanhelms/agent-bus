import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { BusError } from '../errors.mjs';
import { scrubText } from '../secrets.mjs';
import { isPlainObject } from '../util.mjs';

const RETRYABLE_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
]);

const MAX_RETRY_AFTER_MS = 30_000;

function stripBracketsAndZone(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zoneIdx = s.indexOf('%');
  if (zoneIdx !== -1) s = s.slice(0, zoneIdx);
  return s.toLowerCase();
}

function parseIpv4(ip) {
  if (net.isIPv4(ip) !== true) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function parseIpv6Hextets(raw) {
  const ip = stripBracketsAndZone(raw);
  if (!ip || !ip.includes(':')) return null;

  // Handle trailing dotted-quad IPv4 segment (e.g., ::ffff:127.0.0.1).
  let work = ip;
  const lastColon = work.lastIndexOf(':');
  const tail = work.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleParts = work.split('::');
  if (doubleParts.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const groups = part.split(':');
    const out = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };

  if (doubleParts.length === 1) {
    const groups = parsePart(doubleParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(doubleParts[0]);
  const right = parsePart(doubleParts[1]);
  if (!left || !right) return null;
  const fill = 8 - (left.length + right.length);
  if (fill < 1) return null;
  return [...left, ...Array(fill).fill(0), ...right];
}

function isPrivateIpv4Parts(p) {
  const [a, b] = p;
  if (a === 0) return true; // 0.0.0.0/8 (unspecified / this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function isLoopbackIpv4Parts(p) {
  return p[0] === 127;
}

function embeddedIpv4FromHextets(h) {
  return [(h[6] >> 8) & 0xff, h[6] & 0xff, (h[7] >> 8) & 0xff, h[7] & 0xff];
}

/**
 * Return true if `ip` is a loopback IPv4, IPv6 (`::1`), or IPv4-mapped loopback address.
 */
export function isLoopbackIp(ip) {
  const cleaned = stripBracketsAndZone(ip);
  const v4 = parseIpv4(cleaned);
  if (v4) return isLoopbackIpv4Parts(v4);
  const h = parseIpv6Hextets(cleaned);
  if (!h) return false;
  // ::1
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return true;
  }
  // ::ffff:127.0.0.0/104
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isLoopbackIpv4Parts(embeddedIpv4FromHextets(h));
  }
  return false;
}

/**
 * Return true if `ip` is a private, loopback, link-local, metadata, ULA, unspecified,
 * multicast, or non-publicly-routable IPv4 or IPv6 address (including IPv4-mapped IPv6).
 */
export function isPrivateIp(ip) {
  const cleaned = stripBracketsAndZone(ip);
  if (!cleaned) return false;

  const v4 = parseIpv4(cleaned);
  if (v4) return isPrivateIpv4Parts(v4);

  const h = parseIpv6Hextets(cleaned);
  if (!h) return false;

  const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
  // :: (unspecified) or ::1 (loopback) or deprecated IPv4-compatible ::/96
  if (allZeroPrefix6) {
    if (h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    return isPrivateIpv4Parts(embeddedIpv4FromHextets(h));
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isPrivateIpv4Parts(embeddedIpv4FromHextets(h));
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return isPrivateIpv4Parts(embeddedIpv4FromHextets(h));
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPrivateIpv4Parts(embeddedIpv4FromHextets(h));
  }
  // fc00::/7 (Unique Local Address)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local) and fec0::/10 (deprecated site-local)
  if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

function isLoopbackHost(hostname) {
  const host = stripBracketsAndZone(hostname);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  return isLoopbackIp(host);
}

/**
 * Validate an outbound HTTP(S) endpoint URL against transport and SSRF rules.
 *
 * Rules:
 *   - Must be a valid `https:` URL (or `http:` ONLY when `allowHttp` is true AND the host
 *     is loopback `127.0.0.1`/`::1`/`localhost`, unless `allowPrivate` explicitly opts in).
 *   - Rejects embedded credentials (`username`/`password` in URL).
 *   - Blocks private, link-local, metadata, and non-routable IP literals unless `allowPrivate`
 *     is true (with loopback allowed for explicit `allowHttp` loopback endpoints).
 */
export function validateEndpointUrl(rawUrl, { allowHttp = false, allowPrivate = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new BusError('invalid_url', 'endpoint URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BusError('invalid_url', 'endpoint URL is not a valid URL');
  }

  if (parsed.username || parsed.password) {
    throw new BusError('invalid_url', 'endpoint URL must not contain embedded credentials');
  }

  const proto = parsed.protocol;
  if (proto !== 'https:' && proto !== 'http:') {
    throw new BusError('invalid_url', `unsupported URL scheme "${proto}" (expected https:)`);
  }

  const host = stripBracketsAndZone(parsed.hostname);
  if (!host) {
    throw new BusError('invalid_url', 'endpoint URL must include a hostname');
  }

  const loopback = isLoopbackHost(host);

  if (proto === 'http:') {
    if (!allowHttp) {
      throw new BusError('invalid_url', 'plain HTTP endpoints require allowHttp: true');
    }
    if (!loopback && !allowPrivate) {
      throw new BusError('invalid_url', 'plain HTTP is only allowed for loopback hosts unless allowPrivate: true');
    }
  }

  if (!allowPrivate) {
    const allowLoopbackOnly = proto === 'http:' && allowHttp && loopback;
    if (!allowLoopbackOnly) {
      if (loopback) {
        throw new BusError('ssrf_blocked', 'endpoint host targets loopback address');
      }
      if (net.isIP(host) && isPrivateIp(host)) {
        throw new BusError('ssrf_blocked', 'endpoint host targets a private, link-local, or non-routable IP');
      }
    }
  }

  return parsed;
}

function parseRetryAfterMs(headerValue) {
  if (headerValue === undefined || headerValue === null) return null;
  const raw = Array.isArray(headerValue) ? headerValue[0] : String(headerValue);
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Number(trimmed) * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

function abortableSleep(ms, signal, sleepFn) {
  if (sleepFn) {
    if (signal?.aborted) {
      return Promise.reject(new BusError('aborted', 'HTTP request aborted'));
    }
    return Promise.resolve(sleepFn(ms, signal));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BusError('aborted', 'HTTP request aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BusError('aborted', 'HTTP request aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function mergeHeaders(base, extra, userAgent) {
  const out = {};
  const lowerIndex = new Map();
  const apply = (obj) => {
    if (!isPlainObject(obj)) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null) continue;
      const lower = k.toLowerCase();
      const prevKey = lowerIndex.get(lower);
      if (prevKey && prevKey !== k) delete out[prevKey];
      out[k] = String(v);
      lowerIndex.set(lower, k);
    }
  };
  apply(base);
  apply(extra);
  if (!lowerIndex.has('user-agent') && userAgent) {
    out['User-Agent'] = userAgent;
  }
  return out;
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(err) {
  if (!err) return false;
  if (err instanceof BusError) {
    return err.code === 'timeout' || err.code === 'http_error';
  }
  return RETRYABLE_CODES.has(err.code);
}

/**
 * Audited Zero-Dependency HTTP Client Boundary (`lib/net/http-client.mjs`).
 *
 * Centralizes outbound HTTP(S) transport with mandatory URL validation, DNS-rebinding
 * SSRF protection via a custom lookup guard, strict timeouts, response size limits,
 * 429/5xx/socket retries with exponential backoff, and automatic secret scrubbing on errors.
 */
export class HttpClient {
  #timeoutMs;
  #maxResponseBytes;
  #maxRetries;
  #baseBackoffMs;
  #allowHttp;
  #allowPrivate;
  #userAgent;
  #defaultHeaders;
  #lookup;
  #sleepFn;

  constructor({
    timeoutMs = 10_000,
    maxResponseBytes = 1_048_576,
    maxRetries = 2,
    baseBackoffMs = 250,
    allowHttp = false,
    allowPrivate = false,
    userAgent = 'agent-bus',
    defaultHeaders = {},
    lookup = null,
    sleepFn = null,
  } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new BusError('bad_config', 'timeoutMs must be a positive number');
    }
    if (!Number.isInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      throw new BusError('bad_config', 'maxResponseBytes must be a positive integer');
    }
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new BusError('bad_config', 'maxRetries must be a non-negative integer');
    }
    if (!Number.isFinite(baseBackoffMs) || baseBackoffMs < 0) {
      throw new BusError('bad_config', 'baseBackoffMs must be a non-negative number');
    }

    this.#timeoutMs = timeoutMs;
    this.#maxResponseBytes = maxResponseBytes;
    this.#maxRetries = maxRetries;
    this.#baseBackoffMs = baseBackoffMs;
    this.#allowHttp = Boolean(allowHttp);
    this.#allowPrivate = Boolean(allowPrivate);
    this.#userAgent = String(userAgent || 'agent-bus');
    this.#defaultHeaders = isPlainObject(defaultHeaders) ? { ...defaultHeaders } : {};
    this.#lookup = typeof lookup === 'function' ? lookup : null;
    this.#sleepFn = typeof sleepFn === 'function' ? sleepFn : null;
  }

  #createSafeLookup({ allowPrivate, allowLoopbackOnly }) {
    const resolver = this.#lookup;
    return (hostname, options, cb) => {
      const opts = typeof options === 'number' ? { family: options } : (options ?? {});
      const wantAll = Boolean(opts.all);
      const lookupOpts = { ...opts, all: true };

      const done = (err, addresses) => {
        if (err) {
          cb(err);
          return;
        }
        const list = Array.isArray(addresses)
          ? addresses
          : (typeof addresses === 'string' ? [{ address: addresses, family: net.isIP(addresses) || 4 }] : []);

        if (list.length === 0) {
          cb(new BusError('http_error', 'DNS resolution returned no addresses'));
          return;
        }

        if (!allowPrivate) {
          for (const entry of list) {
            const addr = entry?.address;
            if (!addr || !net.isIP(addr)) {
              cb(new BusError('ssrf_blocked', 'DNS resolution returned invalid IP address'));
              return;
            }
            if (allowLoopbackOnly) {
              if (!isLoopbackIp(addr)) {
                cb(new BusError('ssrf_blocked', 'loopback endpoint resolved to non-loopback address'));
                return;
              }
            } else if (isPrivateIp(addr)) {
              cb(new BusError('ssrf_blocked', 'refused request to private or non-routable IP address'));
              return;
            }
          }
        }

        if (wantAll) {
          cb(null, list);
        } else {
          cb(null, list[0].address, list[0].family || net.isIP(list[0].address) || 4);
        }
      };

      if (resolver) {
        try {
          const maybePromise = resolver(hostname, lookupOpts, done);
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then((res) => done(null, res), (err) => done(err));
          }
        } catch (err) {
          done(err);
        }
        return;
      }

      dns.lookup(hostname, lookupOpts, done);
    };
  }

  #sendOnce(parsedUrl, { method, headers, bodyBuf, timeoutMs, maxResponseBytes, signal, allowPrivate, allowLoopbackOnly }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new BusError('aborted', 'HTTP request aborted'));
        return;
      }

      const transport = parsedUrl.protocol === 'https:' ? https : http;
      const reqHeaders = { ...headers };
      if (bodyBuf !== null && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
        reqHeaders['Content-Length'] = String(bodyBuf.length);
      }

      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err instanceof BusError) {
          reject(new BusError(err.code, scrubText(err.message), err.details));
          return;
        }
        const aggMsg = Array.isArray(err?.errors)
          ? err.errors.map((e) => e?.message).filter(Boolean).join('; ')
          : '';
        const rawMsg = err?.message || aggMsg || 'HTTP request failed';
        const code = err?.code === 'ETIMEDOUT' ? 'timeout' : 'http_error';
        reject(new BusError(code, scrubText(rawMsg)));
      };

      const req = transport.request(
        parsedUrl,
        {
          method,
          headers: reqHeaders,
          lookup: this.#createSafeLookup({ allowPrivate, allowLoopbackOnly }),
        },
        (res) => {
          const contentLen = Number(res.headers['content-length']);
          if (Number.isFinite(contentLen) && contentLen > maxResponseBytes) {
            res.destroy();
            fail(new BusError('response_too_large', `response exceeds limit of ${maxResponseBytes} bytes`));
            return;
          }

          const chunks = [];
          let total = 0;

          res.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxResponseBytes) {
              res.destroy();
              req.destroy();
              fail(new BusError('response_too_large', `response exceeds limit of ${maxResponseBytes} bytes`));
              return;
            }
            chunks.push(buf);
          });

          res.on('error', (err) => fail(err));

          res.on('end', () => {
            if (settled) return;
            settled = true;
            cleanup();
            const rawBody = Buffer.concat(chunks, total);
            const text = rawBody.toString('utf8');
            const status = res.statusCode ?? 0;
            resolve({
              status,
              ok: status >= 200 && status < 300,
              headers: { ...res.headers },
              body: text,
              rawBody,
              json() {
                try {
                  return JSON.parse(text);
                } catch (err) {
                  throw new BusError('invalid_json', `response body is not valid JSON: ${scrubText(err.message)}`);
                }
              },
            });
          });
        },
      );

      const onAbort = () => {
        req.destroy();
        fail(new BusError('aborted', 'HTTP request aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      timer = setTimeout(() => {
        req.destroy();
        fail(new BusError('timeout', `HTTP request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      req.on('error', (err) => fail(err));

      if (bodyBuf !== null) req.write(bodyBuf);
      req.end();
    });
  }

  async request(url, {
    method = 'GET',
    headers = {},
    body = undefined,
    timeoutMs = undefined,
    signal = undefined,
    maxResponseBytes = undefined,
    maxRetries = undefined,
    allowHttp = undefined,
    allowPrivate = undefined,
  } = {}) {
    const effAllowHttp = allowHttp ?? this.#allowHttp;
    const effAllowPrivate = allowPrivate ?? this.#allowPrivate;
    const effTimeoutMs = timeoutMs ?? this.#timeoutMs;
    const effMaxBytes = maxResponseBytes ?? this.#maxResponseBytes;
    const effMaxRetries = maxRetries ?? this.#maxRetries;

    const parsedUrl = validateEndpointUrl(url, { allowHttp: effAllowHttp, allowPrivate: effAllowPrivate });
    const allowLoopbackOnly = !effAllowPrivate && parsedUrl.protocol === 'http:' && effAllowHttp && isLoopbackHost(parsedUrl.hostname);

    let bodyBuf = null;
    if (body !== undefined && body !== null) {
      if (Buffer.isBuffer(body)) bodyBuf = body;
      else if (body instanceof Uint8Array) bodyBuf = Buffer.from(body);
      else if (typeof body === 'string') bodyBuf = Buffer.from(body, 'utf8');
      else throw new BusError('bad_request', 'HTTP body must be a string, Buffer, or Uint8Array');
    }

    const reqHeaders = mergeHeaders(this.#defaultHeaders, headers, this.#userAgent);

    let lastResponse = null;
    for (let attempt = 0; attempt <= effMaxRetries; attempt++) {
      try {
        const res = await this.#sendOnce(parsedUrl, {
          method: String(method).toUpperCase(),
          headers: reqHeaders,
          bodyBuf,
          timeoutMs: effTimeoutMs,
          maxResponseBytes: effMaxBytes,
          signal,
          allowPrivate: effAllowPrivate,
          allowLoopbackOnly,
        });
        lastResponse = res;
        if (!isRetryableStatus(res.status) || attempt === effMaxRetries) {
          return res;
        }
        const retryAfter = res.status === 429 ? parseRetryAfterMs(res.headers['retry-after']) : null;
        const delayMs = retryAfter ?? (this.#baseBackoffMs * (2 ** attempt));
        await abortableSleep(delayMs, signal, this.#sleepFn);
      } catch (err) {
        if (!isRetryableError(err) || attempt === effMaxRetries) {
          throw err;
        }
        const delayMs = this.#baseBackoffMs * (2 ** attempt);
        await abortableSleep(delayMs, signal, this.#sleepFn);
      }
    }
    return lastResponse;
  }

  async postJson(url, payload, opts = {}) {
    let serialized;
    try {
      serialized = JSON.stringify(payload);
    } catch (err) {
      throw new BusError('bad_request', `could not serialize JSON body: ${scrubText(err.message)}`);
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(opts.headers ?? {}),
    };
    return this.request(url, {
      ...opts,
      method: 'POST',
      headers,
      body: serialized,
    });
  }
}
