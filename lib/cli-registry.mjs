import { BusError } from './errors.mjs';

const COMMAND_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

function freezeLines(val) {
  if (val === undefined || val === null) return Object.freeze([]);
  const list = Array.isArray(val) ? val : [val];
  return Object.freeze(list.map((line) => String(line)));
}

/**
 * Declarative CLI Command Registry (GoF Command + Fixed Registry Table).
 *
 * Centralizes command metadata, usage/help formatting (global and per-command),
 * flag documentation, and programmatic extension without monolithic switch sprawl.
 */
export class CommandRegistry {
  #commands = new Map();
  #aliases = new Map();
  #header;
  #footer;

  constructor({
    header = 'agent-bus: a local message bus for agents',
    footer = 'Global: --agent ID  --profile NAME  --json  --help.  Exit codes: 0 ok, 1 error, 2 usage, 3 wait timed out, 4 partly done.',
  } = {}) {
    this.#header = header;
    this.#footer = footer;
  }

  /**
   * Register a declarative CLI command descriptor.
   * `{ name, summary, usage, details?, flags?, aliases?, requires?, run? }`
   */
  register(descriptor) {
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
      throw new BusError('bad_config', 'Command descriptor must be an object');
    }
    const { name, summary, usage, details, flags, aliases = [], requires = {}, run = null } = descriptor;
    if (typeof name !== 'string' || !COMMAND_NAME_RE.test(name)) {
      throw new BusError('bad_config', `Invalid command name "${String(name)}"`);
    }
    if (typeof summary !== 'string' || !summary.trim()) {
      throw new BusError('bad_config', `Command "${name}" requires a non-empty summary`);
    }
    if (run !== null && run !== undefined && typeof run !== 'function') {
      throw new BusError('bad_config', `Command "${name}" run handler must be a function`);
    }
    if (!Array.isArray(aliases)) {
      throw new BusError('bad_config', `Command "${name}" aliases must be an array`);
    }
    for (const alias of aliases) {
      if (typeof alias !== 'string' || !COMMAND_NAME_RE.test(alias)) {
        throw new BusError('bad_config', `Command "${name}" has invalid alias "${String(alias)}"`);
      }
    }

    const entry = Object.freeze({
      name,
      summary: summary.trim(),
      usage: freezeLines(usage ?? [name]),
      details: freezeLines(details),
      flags: freezeLines(flags),
      aliases: Object.freeze([...aliases]),
      requires: Object.freeze({
        config: requires.config !== false,
        identity: requires.identity ?? 'default',
        context: requires.context !== false,
      }),
      run: run ?? null,
    });

    this.#commands.set(name, entry);
    for (const alias of entry.aliases) {
      this.#aliases.set(alias, name);
    }
    return this;
  }

  /** Return true when `name` matches a registered command or alias. */
  has(name) {
    if (typeof name !== 'string') return false;
    return this.#commands.has(name) || this.#aliases.has(name);
  }

  /** Resolve a command descriptor by primary name or alias. */
  get(name) {
    if (typeof name !== 'string') return undefined;
    if (this.#commands.has(name)) return this.#commands.get(name);
    const primary = this.#aliases.get(name);
    return primary ? this.#commands.get(primary) : undefined;
  }

  /** Return all registered primary command descriptors in registration order. */
  list() {
    return [...this.#commands.values()];
  }

  /**
   * Format focused per-command help for `name`, or full global help when omitted.
   * Returns `null` if `name` is provided and not registered.
   */
  helpFor(name) {
    if (!name) return this.formatGlobalHelp();
    const cmd = this.get(name);
    if (!cmd) return null;
    const sections = [`agent-bus ${cmd.name} — ${cmd.summary}`];
    if (cmd.usage.length) {
      sections.push('', 'Usage:', ...cmd.usage.map((line) => `  agent-bus ${line}`));
    }
    if (cmd.flags.length) {
      sections.push('', 'Options:', ...cmd.flags.map((line) => `  ${line}`));
    }
    if (cmd.details.length) {
      sections.push('', ...cmd.details.map((line) => `  ${line}`));
    }
    if (cmd.aliases.length) {
      sections.push('', `Aliases: ${cmd.aliases.join(', ')}`);
    }
    sections.push('', this.#footer);
    return sections.join('\n');
  }

  /** Format global help listing all registered commands. */
  formatGlobalHelp() {
    const lines = [this.#header, ''];
    for (const cmd of this.#commands.values()) {
      for (const line of cmd.usage) {
        lines.push(`  ${line}`);
      }
      for (const detail of cmd.details) {
        lines.push(`    ${detail}`);
      }
    }
    lines.push(this.#footer);
    return lines.join('\n');
  }

  /**
   * Return a new child CommandRegistry containing all current commands plus `extraCommands`
   * without mutating the parent registry.
   */
  extend(extraCommands = []) {
    const next = new CommandRegistry({ header: this.#header, footer: this.#footer });
    for (const cmd of this.#commands.values()) next.register(cmd);
    for (const cmd of extraCommands) next.register(cmd);
    return next;
  }
}
