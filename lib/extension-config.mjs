import path from 'node:path';
import { checkApiBase } from './adapters/slack.mjs';
import { ADAPTER_NAME_RE, AGENT_RE, MARKER_RE } from './envelope.mjs';
import { BusError } from './errors.mjs';
import { EXTENSION_MODES } from './extensions/base.mjs';
import { EXTENSION_TYPES } from './extensions/index.mjs';
import { WIRETAP_KINDS } from './extensions/wiretap.mjs';
import { isPlainObject } from './util.mjs';

const COMMON_KEYS = ['type', 'mode', 'enabled', 'rooms', 'markers', 'backbone', 'agent'];
const TYPE_KEYS = {
  slack: [...COMMON_KEYS, 'channel', 'users', 'display_names', 'icon_emoji', 'human_to', 'max_size', 'poll_ms', 'min_interval_ms', 'lookback_hours', 'api_base', 'watch_agents', 'debug'],
  wiretap: [...COMMON_KEYS, 'path', 'include_kinds', 'max_events'],
  fake: [...COMMON_KEYS, 'max_events', 'label'],
};
const SECRET_KEY_RE = /^(?:token|bot_token|app_token|password|secret|private_key|credentials)$/i;
const SLACK_USER_RE = /^[UW][A-Z0-9]{8,12}$/;
const ROOM_FILTER_RE = /^[a-z0-9*?_-]{1,80}$/;

export function validateExtensionsConfig(cfg) {
  if (cfg.extensions === undefined) return;
  const fail = (message) => {
    throw new BusError('bad_config', message);
  };
  if (!isPlainObject(cfg.extensions)) {
    fail('extensions must be an object mapping extension names to configurations');
  }
  for (const [name, ext] of Object.entries(cfg.extensions)) {
    if (!ADAPTER_NAME_RE.test(name)) {
      fail(`extension name "${name}" must be 1-32 lowercase letters, digits, or hyphens`);
    }
    if (!isPlainObject(ext)) {
      fail(`extension "${name}" must be an object`);
    }
    for (const key of Object.keys(ext)) {
      if (SECRET_KEY_RE.test(key)) {
        fail(`extension "${name}" may not put secrets in config (${key}); use environment variables`);
      }
    }
    const type = ext.type ?? name;
    if (typeof type !== 'string' || !Object.hasOwn(EXTENSION_TYPES, type)) {
      fail(`extension "${name}" has unknown type "${String(type)}" (known: ${Object.keys(EXTENSION_TYPES).join(', ')})`);
    }
    const allowedKeys = TYPE_KEYS[type] ?? COMMON_KEYS;
    for (const key of Object.keys(ext)) {
      if (!allowedKeys.includes(key)) {
        fail(`extension "${name}" (${type}) has unknown option "${key}"`);
      }
    }
    if (ext.enabled !== undefined && typeof ext.enabled !== 'boolean') {
      fail(`extension "${name}".enabled must be true or false`);
    }
    if (ext.mode !== undefined) {
      if (!EXTENSION_MODES.includes(ext.mode)) {
        fail(`extension "${name}".mode must be one of ${EXTENSION_MODES.join(', ')}`);
      }
      if (type === 'wiretap' && ext.mode !== 'tap') {
        fail(`wiretap extension "${name}" only supports mode "tap"`);
      }
      if (type === 'slack' && !['replicate', 'bridge'].includes(ext.mode)) {
        fail(`slack extension "${name}" only supports mode "replicate" or "bridge"`);
      }
    }
    if (ext.agent !== undefined && (typeof ext.agent !== 'string' || !AGENT_RE.test(ext.agent))) {
      fail(`extension "${name}".agent must be a valid agent id`);
    }
    if (ext.backbone !== undefined) {
      if (typeof ext.backbone !== 'string' || !ADAPTER_NAME_RE.test(ext.backbone)) {
        fail(`extension "${name}".backbone must be a valid adapter name`);
      }
      const target = cfg.adapters?.[ext.backbone];
      if (!target || (target.type ?? ext.backbone) !== 'nats') {
        fail(`extension "${name}".backbone "${ext.backbone}" must name a configured NATS adapter`);
      }
    }
    if (ext.rooms !== undefined) {
      if (!Array.isArray(ext.rooms) || ext.rooms.length > 256 || ext.rooms.some((r) => typeof r !== 'string' || !ROOM_FILTER_RE.test(r))) {
        fail(`extension "${name}".rooms must be a list of room names or glob patterns`);
      }
    }
    if (ext.markers !== undefined) {
      if (!Array.isArray(ext.markers) || ext.markers.length > 256 || ext.markers.some((m) => typeof m !== 'string' || !MARKER_RE.test(m))) {
        fail(`extension "${name}".markers must be a list of valid upper-case markers`);
      }
    }

    if (type === 'wiretap') {
      if (ext.path !== undefined && (typeof ext.path !== 'string' || !ext.path || !path.isAbsolute(ext.path))) {
        fail(`wiretap extension "${name}".path must be a non-empty file path`);
      }
      if (ext.include_kinds !== undefined) {
        if (!Array.isArray(ext.include_kinds) || ext.include_kinds.some((k) => !WIRETAP_KINDS.includes(k))) {
          fail(`wiretap extension "${name}".include_kinds must be a subset of ${WIRETAP_KINDS.join(', ')}`);
        }
      }
      if (ext.max_events !== undefined && (!Number.isInteger(ext.max_events) || ext.max_events < 0 || ext.max_events > 1_000_000)) {
        fail(`wiretap extension "${name}".max_events must be an integer from 0 to 1000000`);
      }
    } else if (type === 'slack') {
      if (ext.channel !== undefined && ext.channel !== null && (typeof ext.channel !== 'string' || !ext.channel.length)) {
        fail(`slack extension "${name}".channel must be a non-empty string`);
      }
      if (ext.human_to !== undefined && ext.human_to !== null && (typeof ext.human_to !== 'string' || !AGENT_RE.test(ext.human_to))) {
        fail(`slack extension "${name}".human_to must be a valid agent id`);
      }
      if (ext.api_base !== undefined) checkApiBase(ext.api_base);
      if (ext.users !== undefined) {
        if (!isPlainObject(ext.users) || Object.entries(ext.users).some(([k, v]) => !AGENT_RE.test(k) || typeof v !== 'string' || !SLACK_USER_RE.test(v))) {
          fail(`slack extension "${name}".users must map agent ids to Slack user ids`);
        }
      }
      if (ext.display_names !== undefined) {
        if (!isPlainObject(ext.display_names) || Object.entries(ext.display_names).some(([k, v]) => !AGENT_RE.test(k) || typeof v !== 'string')) {
          fail(`slack extension "${name}".display_names must map agent ids to display names`);
        }
      }
      if (ext.icon_emoji !== undefined && ext.icon_emoji !== null && typeof ext.icon_emoji !== 'string') {
        fail(`slack extension "${name}".icon_emoji must be a string`);
      }
      if (ext.watch_agents !== undefined) {
        if (!Array.isArray(ext.watch_agents) || ext.watch_agents.some((a) => typeof a !== 'string' || !AGENT_RE.test(a))) {
          fail(`slack extension "${name}".watch_agents must be a list of valid agent ids`);
        }
      }
      if (ext.max_size !== undefined && (!Number.isInteger(ext.max_size) || ext.max_size < 1 || ext.max_size > 1_048_576)) {
        fail(`slack extension "${name}".max_size must be an integer from 1 to 1048576`);
      }
      if (ext.poll_ms !== undefined && (!Number.isFinite(ext.poll_ms) || ext.poll_ms <= 0 || ext.poll_ms > 3_600_000)) {
        fail(`slack extension "${name}".poll_ms must be positive and at most 3600000`);
      }
      if (ext.min_interval_ms !== undefined && (!Number.isFinite(ext.min_interval_ms) || ext.min_interval_ms < 0 || ext.min_interval_ms > 60_000)) {
        fail(`slack extension "${name}".min_interval_ms must be 0-60000`);
      }
      if (ext.lookback_hours !== undefined && (!Number.isFinite(ext.lookback_hours) || ext.lookback_hours <= 0 || ext.lookback_hours > 8760)) {
        fail(`slack extension "${name}".lookback_hours must be positive and at most 8760`);
      }
      if (ext.debug !== undefined && typeof ext.debug !== 'boolean') {
        fail(`slack extension "${name}".debug must be true or false`);
      }
    } else if (type === 'fake') {
      if (ext.max_events !== undefined && (!Number.isInteger(ext.max_events) || ext.max_events < 0 || ext.max_events > 1_000_000)) {
        fail(`fake extension "${name}".max_events must be an integer from 0 to 1000000`);
      }
      if (ext.label !== undefined && typeof ext.label !== 'string') {
        fail(`fake extension "${name}".label must be a string`);
      }
    }
  }
}
