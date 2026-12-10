import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OperatorAttribution, UiMode } from './types.js';

const OPERATOR_HANDLE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const HEADER_NAME_RE = /^[a-z0-9-]+$/;

export interface UiConfig {
  readonly host: string;
  readonly port: number;
  readonly busBin: string;
  readonly profile: string | null;
  readonly mode: UiMode;
  readonly configuredOperator: OperatorAttribution | null;
  readonly trustProxy: boolean;
  readonly operatorHeader: string | null;
  readonly operatorNameHeader: string | null;
  readonly wiretapPath: string | null;
  readonly publicDir: string;
  readonly pollIntervalMs: number;
  readonly wiretapPollMs: number;
  readonly doctorMinIntervalMs: number;
}

export function parseOperatorHandle(raw: string | undefined | null): string | null {
  const handle = String(raw ?? '').trim().toLowerCase();
  if (!handle || !OPERATOR_HANDLE_RE.test(handle)) return null;
  return handle;
}

export function parseOperatorName(raw: string | undefined | null, fallbackHandle: string): string | null {
  const name = String(raw ?? '').trim() || fallbackHandle;
  if (name.length > 120 || /[\r\n\t\x00]/.test(name)) return null;
  return name;
}

export function loadConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  defaultPublicDir?: string,
): UiConfig {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const modeRaw = (env['AGENT_BUS_UI_MODE'] ?? 'readonly').trim().toLowerCase();
  if (modeRaw !== 'readonly' && modeRaw !== 'operator') {
    throw new Error(`Invalid AGENT_BUS_UI_MODE "${modeRaw}": expected "readonly" or "operator"`);
  }
  const mode: UiMode = modeRaw;

  const port = Number(env['PORT'] ?? '4173');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${env['PORT'] ?? ''}"`);
  }

  const host = (env['HOST'] ?? '127.0.0.1').trim() || '127.0.0.1';
  const busBin = (env['AGENT_BUS_BIN'] ?? 'agent-bus').trim() || 'agent-bus';
  const profile = (env['AGENT_BUS_PROFILE'] ?? '').trim() || null;

  const envHandle = parseOperatorHandle(env['AGENT_BUS_OPERATOR_HANDLE']);
  let configuredOperator: OperatorAttribution | null = null;
  if (envHandle) {
    const envName = parseOperatorName(env['AGENT_BUS_OPERATOR_NAME'], envHandle);
    if (!envName) {
      throw new Error('Invalid AGENT_BUS_OPERATOR_NAME');
    }
    const email = (env['AGENT_BUS_OPERATOR_EMAIL'] ?? '').trim() || undefined;
    configuredOperator = email
      ? { handle: envHandle, name: envName, email }
      : { handle: envHandle, name: envName };
  }

  const trustProxy = (env['AGENT_BUS_UI_TRUST_PROXY'] ?? '').trim() === '1';
  const rawOpHeader = (env['AGENT_BUS_UI_OPERATOR_HEADER'] ?? '').trim().toLowerCase();
  const operatorHeader = rawOpHeader && HEADER_NAME_RE.test(rawOpHeader) ? rawOpHeader : null;
  const rawNameHeader = (env['AGENT_BUS_UI_OPERATOR_NAME_HEADER'] ?? '').trim().toLowerCase();
  const operatorNameHeader = rawNameHeader && HEADER_NAME_RE.test(rawNameHeader) ? rawNameHeader : null;

  if (mode === 'operator' && !configuredOperator && !(trustProxy && operatorHeader)) {
    throw new Error(
      'AGENT_BUS_UI_MODE=operator requires AGENT_BUS_OPERATOR_HANDLE or (AGENT_BUS_UI_TRUST_PROXY=1 and AGENT_BUS_UI_OPERATOR_HEADER)',
    );
  }

  const wiretapPath = (env['AGENT_BUS_UI_WIRETAP'] ?? '').trim() || null;
  const publicDir = path.resolve(
    (env['AGENT_BUS_UI_PUBLIC_DIR'] ?? '').trim() || defaultPublicDir || path.join(dir, '..', 'public'),
  );

  return {
    host,
    port,
    busBin,
    profile,
    mode,
    configuredOperator,
    trustProxy,
    operatorHeader,
    operatorNameHeader,
    wiretapPath,
    publicDir,
    pollIntervalMs: Math.max(1500, Number(env['AGENT_BUS_UI_POLL_MS'] ?? '5000') || 5000),
    wiretapPollMs: Math.max(300, Number(env['AGENT_BUS_UI_WIRETAP_POLL_MS'] ?? '800') || 800),
    doctorMinIntervalMs: Math.max(2000, Number(env['AGENT_BUS_UI_DOCTOR_THROTTLE_MS'] ?? '5000') || 5000),
  };
}

/**
 * Security boundary (Ruling #1 §A defect 1):
 * Operator identity comes ONLY from server config or a reverse-proxy header
 * explicitly enabled via AGENT_BUS_UI_TRUST_PROXY=1 + AGENT_BUS_UI_OPERATOR_HEADER.
 * Request body handles and unverified Basic auth headers are NEVER trusted.
 */
export function resolveRequestOperator(
  config: UiConfig,
  headers: Readonly<Record<string, string | string[] | undefined>>,
): OperatorAttribution | null {
  if (config.mode !== 'operator') return null;

  if (config.trustProxy && config.operatorHeader) {
    const rawHeader = headers[config.operatorHeader];
    const headerStr = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const handle = parseOperatorHandle(headerStr);
    if (handle) {
      const rawName = config.operatorNameHeader ? headers[config.operatorNameHeader] : undefined;
      const nameStr = Array.isArray(rawName) ? rawName[0] : rawName;
      const name = parseOperatorName(nameStr, handle);
      if (name) {
        return { handle, name };
      }
    }
  }

  return config.configuredOperator;
}
