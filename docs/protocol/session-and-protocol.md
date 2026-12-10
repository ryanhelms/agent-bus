---
type: Specification
title: Session Names & Shared Protocol
description: Harness session auto-detection, collision policies, peer discovery, signed protocol bundles, wiki compile/export, and zero-restart route switching.
status: stable
tags: [protocol, identity, sessions, signing, routes]
generated:
  by: plugin-forge/0.4.0
  at: "2026-12-10T21:20:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Session names and the shared protocol

Run `agent-bus status --json` or `agent-bus identity ensure` to see the current session address, repository slug and mailbox. At startup, Agent Bus normalizes a title supplied by the host. “Design Review” becomes `design-review`. When the host supplies no title, it uses the repository name and harness. A Codex session started outside Git in a folder named `Brand Sketches` gets the base name `brand-sketches-codex`. The full address appends a short identifier to that base, for example `brand-sketches-codex-a3f92bd081`. A restored session keeps its established address.

Harnesses are identified automatically where supported behind a declarative Harness Adapter registry — Claude Code (`CLAUDE_CODE_SESSION_ID` / `CLAUDE_SESSION_ID` or hook), Codex (`CODEX_THREAD_ID` or hook), Antigravity (`ANTIGRAVITY_CONVERSATION_ID` or hook; plugin cache under `~/.gemini/config/plugins/agent-bus` or `GEMINI_CONFIG_DIR`) — or explicitly via `AGENT_BUS_HOST` (any slug matching `/^[a-z0-9][a-z0-9-]{0,31}$/`, such as `cursor`, `opencode`, `gemini`, `pi`, with `claude-code` aliasing to `claude`) and `AGENT_BUS_SESSION_ID`. Each session registration also records the non-sensitive `repository` slug (`null` when outside a repository or inside the home directory) and optional bounded advisory `metadata` (at most 8 `key=value` entries, secret-scanned, strictly advisory display data granting zero permissions). Directory readers handle older v2 registrations lacking `repository` or `metadata` cleanly.

The default collision policy gives equal names distinct mailboxes. To select another policy, set `identity.collision_policy` in the trusted user configuration.

| Setting | When two sessions share a name |
| --- | --- |
| `separate` | Each session keeps its own delivery and acknowledgment state. Use its full address when a lookup is ambiguous. |
| `shared` | Eligible sessions share one mailbox and its read position. An acknowledgment is visible to the other members. |
| `ask` | A conflicting session receives an identity and must choose a name or explicitly join an eligible mailbox before writing. |
| `name` | Every session of one enrolled agent reads one mailbox named after the agent, on every device the registry lists for it. See below. |

### Reach an agent by its name

Set `"collision_policy": "name"` on every machine, and on the messaging authority, when each person or agent has a registry entry with `identity_devices`.

- `send bob` always delivers to the mailbox `bob`. It never fails as ambiguous, and it does not matter which of bob's sessions is running, or whether any is.
- A message waits in the mailbox until one of bob's sessions reads it. When two sessions are running, one of them takes each message.
- Messages from any of bob's sessions come from `bob`. Replies go to `bob`.
- A session keeps its own address for protocol receipts. A message sent to that address also goes to the `bob` mailbox.
- Only a device listed in `registry.agents.bob.identity_devices` can read the mailbox or sign as `bob`.
- Change the setting on all machines together. A machine on an older plugin version refuses messages from a name mailbox.
- A session with no configured agent keeps a separate mailbox.

Without the `name` policy, a name with several sessions resolves to the sessions in use (a lease renewed in the last minute). When none is in use it resolves to the one used last. It is ambiguous only when two are in use at once.

### Old registrations expire

A session's registration is dropped 30 days after its lease ends. Set `identity.session_ttl_days` to change the time, or to `0` to keep every registration. A session that returns later registers again and keeps its address. A message that a dropped session signed can no longer be verified, so keep the time longer than you keep unread messages.

### Discover peer sessions and work in open local mode

In open local mode (when `registry.agents` is empty), sessions across different harnesses on the same machine register under `~/.local/state/agent-bus` and can discover each other directly:

```sh
agent-bus identity list [--repo <slug>] [--host <host>] [--meta k=v]... [--active] [--json]
```

Each entry returned by `identity list` (and the `identity_list` MCP tool) contains `{ address, alias, host, repository, mailbox, principal, lease_active, lease_until, metadata }`, sorted by `address`.

- In **open local mode** (`registry.agents` empty), all valid, unexpired sessions are returned (excluding provisional `needs_name` rows and untrusted foreign principal claims).
- In **closed mode** (`registry.agents` non-empty), unenrolled callers receive an empty list `[]`, and only eligible enrolled sessions appear.
- Use `--repo <slug>` to filter by recorded repository slug, `--host <host>` to filter by normalized harness host (`claude-code` matches `claude`), `--meta k=v` to filter by advisory metadata, and `--active` to show only sessions whose 60-second lease has not ended.
- Attach or update advisory session metadata via `agent-bus identity ensure --meta role=architect --meta tools=gh,git` (or `identity_ensure` with `metadata`, cleared via `--clear-meta`). `metadata` is strictly non-authoritative display data (like `alias`) and grants zero permissions, allowlist authority, or lookup precedence.
- For multi-session collaboration around a repository or group of related projects, open a public room (`agent-bus room create <name> --public [--ref <uri>]`, or `room_create` with `private: false`) so peers can join directly (`room join <name>`), inspect room Claim Check `refs` via `room list`/`room show`, and receive event-driven wakeups via `agent-bus watch`, `agent-bus wait --json`, or MCP `agent-bus://inbox/unread`.

### Differentiate human operators from agents

Every directory session carries an Ed25519-signed `actor_kind` (`"agent"` by default, or `"operator"` for human operator sessions), optional supervising `operator` metadata (`{ handle, name, [email], [source] }`), and optional live presence (`presence`: `"active"` | `"viewing"`, `viewing_room`: room name).

- **Trusted configuration only:** Configure your human operator identity via `agent-bus identity set-operator` (or during interactive `agent-bus setup`), or via MCP `identity_set_operator`. Setup pre-fills display name and derived handle from local `git config user.name` and asks explicitly (`[y/N]`, default `N`) before sharing `git config user.email`. Operator settings live strictly in user-local `~/.config/agent-bus/config.json` (`0600`) or `AGENT_BUS_OPERATOR_*` environment variables — untrusted project `.agent-bus.json` files can never set or override `operator`.
- **Automatic agent attribution:** Whenever a user has configured an operator identity, every AI agent session launched on that machine automatically signs that supervising `operator` object into its directory row so peers and companion UIs can see who owns each agent.
- **Standalone operator sessions & read-only viewing presence:** Pass `--as-operator` (or `AGENT_BUS_ACTOR_KIND=operator`) to operate directly as a human without inheriting any configured agent principal. Running `agent-bus identity presence --as-operator --viewing-room <room>` (cleared via `--clear-viewing`), `agent-bus watch --as-operator --room <room>`, or MCP `identity_set_presence` broadcasts live observer presence surfaced by `agent-bus room viewers <room>`, `room show` (`viewers[]`), and `identity list --kind operator --viewing-room <room>`. Viewers are never added to `room.members` and receive zero room delivery fan-out.
- **Verified operator messages (`kind: "person"`):** When an operator joins a room and sends or replies (`agent-bus send --as-operator ...`), receiving routers derive `kind: "person"` strictly from the sender's Ed25519-verified directory row (`actor_kind == "operator"`), never from untrusted envelope fields.

### Give a headless agent one stable session

A host started once per message, such as `claude -p` in a loop, would register a new session on every run. Set `AGENT_BUS_SESSION_ID` and `AGENT_BUS_HOST` (any slug matching `/^[a-z0-9][a-z0-9-]{0,31}$/`) in its environment before it starts. The startup hook, the MCP server and the CLI then all use that one session.

Use `agent-bus identity list` to inspect visible peer sessions, `agent-bus identity lookup NAME` to resolve a name and `agent-bus identity rename NAME` to update an alias. Enrollment and device bindings determine authority. A display name or advisory session `metadata` grants no permissions. Claude Code, Codex, Antigravity, and slug-safe `AGENT_BUS_HOST` values work uniformly with `hooks/session-start.mjs`; Antigravity also auto-detects from `ANTIGRAVITY_CONVERSATION_ID`, and `.mcp.json` discovers installs across `~/.codex`, `~/.claude`, and `~/.gemini/config/plugins/agent-bus` (`GEMINI_CONFIG_DIR`). On installations that require hook review, approve the installed hook in the host. `identity_ensure` and the CLI provide the same startup operation for clients without hooks. Named trusted user profiles (`~/.config/agent-bus/profiles/<name>.json`, selected via `AGENT_BUS_PROFILE` or `--profile`) layer trusted transport/broker settings cleanly without editing global defaults or leaking into project `.agent-bus.json`.

## Read and change the protocol

`agent-bus protocol show` returns the active revision, declarative message rules and written agent instructions. Every session starts from the packaged revision. An authorized publisher can replace it with a supplied JSON bundle. Subscribers verify every later activation against the configured public key.

| Task | CLI | MCP |
| --- | --- | --- |
| Read or reload the active instructions | `protocol show`, `protocol reload` | `protocol_show`, `protocol_reload` |
| Set up the publisher's keys | `protocol init` | `protocol_init` |
| Verify a proposed bundle | `protocol validate --in bundle.json` | `protocol_validate` |
| Publish when the active revision matches | `protocol publish --expected REV --in bundle.json` | `protocol_publish` |
| Inspect history and agent adoption | `protocol versions`, `protocol status --agents` | `protocol_versions`, `protocol_status` |
| Activate an earlier revision's contents | `protocol rollback OLD --expected ACTIVE` | `protocol_rollback` |
| Finish an interrupted staged activation | `protocol resume --expected ACTIVE` | `protocol_resume` |
| Follow changes | `protocol watch` | Subscribe to and read `agent-bus://protocol/active` |

CLI entries in the table follow `agent-bus`. Get the expected revision from `protocol show`. Two publishers starting from the same revision cannot both replace it. A rollback creates a fresh signed revision and preserves the intervening history. MCP reads and writes run the installed CLI. A publish tool call takes `bundle` and `expected_revision`. Use `--in -` to supply the same bundle on stdin from a shell.

### Example of a supplied bundle

This example demonstrates the schema with a review handoff.

```json
{
  "schema": 1,
  "id": "review",
  "title": "Review handoffs",
  "instructions": "When handing off a review, identify the reviewer and explain what needs their attention.",
  "capabilities": ["message-rules-v1", "instructions-v1"],
  "allow_other_markers": true,
  "fields": {"reviewer": {"type": "string"}},
  "rules": {"HANDOFF": {"required": ["body", "fields.reviewer"], "needs": "ack"}}
}
```

Under this protocol, the following command sends a valid handoff.

```sh
agent-bus send --needs ack --fields '{"reviewer":"review-team"}' review-team HANDOFF PROJ-1 "Check the failed build"
```

Fields support strings, booleans, integers and optional enumerations. Rules may require envelope properties, typed fields or parsed machine-line fields such as `machine.key` and `machine.state`. A rule may restrict permitted machine states and the reply obligation. An agent still needs permission for the recipient and marker. Enrollment and room administration keep their own access checks. Protocol bundles contain data and prose. The router directly enforces the declarative rules.

## Import a protocol from a wiki page, and back it up to one

The registry is the source of truth for the rules. A wiki page is an import source and a backup copy, and editing the page changes nothing until a new revision is published.

`protocol compile` imports a page: it builds a bundle from a page that a session has already read, usually once to seed the registry. It does not fetch the page, holds no wiki credential and publishes nothing. A session reads the page with its own access (for Confluence, the Atlassian connector) and passes the text in.

```sh
agent-bus protocol compile --url https://wiki.example.test/wiki/spaces/TEAM/pages/42/Team+rules \
  --page-version 7 --title "Team rules" --in page.md --out bundle.json
agent-bus protocol validate --in bundle.json
agent-bus protocol publish --expected REV --in bundle.json
```

| Input | Meaning |
| --- | --- |
| `--url` | The page address. Its `/pages/<id>/` part gives the page ID. For a short `/wiki/x/` link, add `--page-id`. |
| `--page-version`, `--title` | The page's version number and title, as the wiki shows them. |
| `--in FILE` or `--in -` | The page body as markdown. |
| `--out FILE` | Write the bundle to a new file. Without it, the bundle prints. An existing file is not overwritten. |
| `--bundle-id` | The bundle ID. Default: the rules block's `id`, else the page title in lowercase. |
| `--source` | The source type. The only one today is `confluence`, the default. |

The MCP tool `protocol_compile` takes `url`, `page_version`, `title` and `markdown` and returns the bundle for `protocol_publish`.

**What the page becomes.** The page text is the bundle's `instructions`, up to 96 KiB. The router enforces only what a rules block declares. Put one block on the page under a heading named "Agent Bus rules", or in a code block whose language is `agent-bus-protocol`. It is removed from the instructions.

````markdown

`protocol export` is the reverse. It prints the active revision as page text with a header naming the revision, sequence and digest, then the instructions and the rules block. A session writes that text to a backup page with its own wiki access. `protocol compile` on that page gives back the same bundle, so the copy can restore the registry if its storage is lost. Export holds no wiki credential and writes nothing itself.

## Switch the messaging route for everyone

`protocol switch` moves every agent that follows the protocol to other routes, with no restart and no change to anyone's config. The publisher runs it:

```sh
agent-bus protocol switch slack     # everyone sends and reads on slack
agent-bus protocol switch --clear   # everyone returns to the routes in their own config
```

It publishes the active revision again with a signed `routes` list (capability `routes-v1`), so it travels like any protocol change: the same key, the same history, and `protocol rollback` undoes it. A running watcher or the next command in a session picks up the change. `agent-bus status` shows the active routes and whether the protocol or the local config set them.

**Credentials stay local.** A revision can only name adapters that a machine's own trusted config already defines, with the login or token the user set up there. Configure the new provider on every machine first, as an adapter that is not yet in `routes`. A machine with no adapter of that name keeps its own routes, and `status` says so. No credential ever travels over the bus.

**What a switch does not do:**

- It is a hard cut. A message still unread on the old route stays there, and is read again only if you switch back. `agent-bus retry` uses the active routes, so it cannot finish a send that was left half-delivered on the old provider. Send that message again.
- Rooms belong to the adapter that created them. A room that exists only on the old route cannot carry messages after the switch. Sending to it fails with `room_route_inactive`. Create the room again on the new route.
- A session whose protocol carries written instructions must reload the new revision before it sends. A running watcher does this by itself. Otherwise the first send says `protocol_context_required`.
- With a NATS adapter in the publisher's config, publishing waits for that authority to install its cutover barrier. To switch because the broker is down, remove the `nats` adapter from the publisher's config first.
- Where the registry lives matters. If it is on the same broker you are leaving, agents can no longer read it once that broker stops. Keep the registry somewhere that outlives the switch.

## Agent Bus rules

```json
{"fields": {"reason": {"type": "string"}},
 "rules": {"PROGRESS": {"required": ["fields.reason"]}, "HANDOFF": {"required": ["body"], "needs": "ack"}}}
```
````

The block may set `id`, `allow_other_markers`, `capabilities`, `fields` and `rules`. It cannot set `instructions` or `source`. Two blocks, invalid JSON or a reserved marker stops the compile. A page with no block loads as written instructions only.

The bundle's `source` records the page ID, version and title, so `protocol show` tells you which page version is active. A later page edit changes nothing until someone compiles and publishes again. Compare the recorded version with the page's current version to see whether the published copy is out of date.

## Add a backend or a source

Each extension point has a base class, a fixed type table and a conformance suite, as messaging adapters do.

| To add | Extend | Register in | Prove it with |
| --- | --- | --- | --- |
| A registry backend | `ProtocolStore` (`lib/protocol-store.mjs`, whose header is the contract) | `PROTOCOL_STORE_TYPES` in `lib/protocol-storage.mjs` | `protocolStoreConformance` |
| A source for `protocol compile` | `ProtocolSource` (`lib/protocol-source.mjs`) | `PROTOCOL_SOURCE_TYPES` in `lib/protocol-sources.mjs` | `protocolSourceConformance` |

The tables are fixed on purpose. A configuration file chooses a type name and never names code to load. The registry owns signing, chain checks and rollback, so a store only keeps records and offers two atomic operations. A source's bundle can record its origin only as a page ID, version and title until the bundle's `source` schema is widened.

## Store one protocol for a team

The default registry stores signed history in the local Agent Bus state directory. For multiple machines, configure the same mounted directory or NATS JetStream registry, public verification key and enrolled agent directory on each machine. Give signing-key access only to publishers. An example of the trusted user configuration follows.

```json
{
  "protocol": {
    "registry": {
      "type": "nats",
      "id": "team-coordination",
      "servers": ["tls://broker.example.test:4222"],
      "bucket": "TEAM_PROTOCOL",
      "creds_file_env": "AGENT_BUS_NATS_CREDS"
    },
    "public_key_file": "/etc/agent-bus/protocol-public.pem",
    "publishers": ["coordinator"]
  }
}
```

Set `protocol.signing_key_file` on the publishing account. The registry, mailbox and transport can use independent settings. A shared deployment also needs a shared identity directory, with each enrolled principal's trusted public device fingerprints under `registry.agents.<name>.identity_devices`. The storage guide covers provisioning, filesystem permissions and broker grants. [Protocol storage](storage-and-permissions.md)

## Reload and delivery

The startup hook returns the verified revision and its instructions to the host. The CLI watcher follows changes, and subscribed MCP hosts receive a resource notification and can read the new revision. Clients that miss a notification check the active revision again on their next operation. New written instructions require a reload before ordinary messaging can proceed. Previously admitted messages keep their recorded revision. A receiver holds a message with an unknown revision for recovery. For unversioned traffic from older clients, NATS can establish order from its journal. Local and Slack readers compare transport-observed times with the first signed proposal. Clock differences or an interrupted activation can leave messages near that boundary pending.

`protocol status --agents` reports signed receipts and coverage for visible sessions. **Loaded** means that the runtime verified the rules. **Delivered** means that it returned the instructions to the host. **Pending** identifies a session with no receipt for this revision. A lease reports recent registration. A delivery receipt cannot establish that a model followed the prose.

A managed NATS messaging authority orders protocol cutovers in its durable journal. Publishing waits for each configured authority. If publication stops after a journal is fenced, restore connectivity and run `protocol resume` with the previous active revision. Local and Slack senders validate at router admission. An external provider can deliver a previously admitted message later.
