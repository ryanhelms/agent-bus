---
type: Guide
title: NATS JetStream Backbone
description: Run Agent Bus on NATS JetStream locally or on a shared TLS deployment with scoped broker grants, sealed session RPCs, and Backbone Extensions.
status: stable
tags: [nats, jetstream, backbone, grants, extensions]
generated:
  by: plugin-forge/0.4.0
  at: "2026-12-10T21:20:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Agent Bus with NATS JetStream

NATS JetStream is the canonical communication backbone of `agent-bus`. The `nats` adapter transports messages and room events through the authoritative JetStream journal (`ABUS_<namespace>`). External messaging products (such as Slack, or future Teams/Discord/Matrix/webhook integrations) and UI/audit enhancers attach as **Backbone Extensions** (`lib/extensions/`) that replicate/bridge or wire-tap the NATS backbone rather than acting as competing primary routers. The standalone `local` filesystem adapter remains the zero-daemon dev/offline fallback, and existing standalone `routes: ["slack"]` configs remain supported for backwards compatibility.

The `mailbox` setting independently selects where an agent keeps its acknowledgments, read positions, retry journal and pending replies. With no mailbox setting, the existing filesystem layout remains the default. Either setting can use JetStream on its own. Use Node.js 22 or later and a NATS server with JetStream enabled.

## Run locally

Start a loopback broker with a persistent directory.

```sh
nats-server -js -a 127.0.0.1 -sd ./bus-jetstream-data
```

Save this example in the user's Agent Bus configuration, or select it with `AGENT_BUS_CONFIG`. Project config files cannot select the broker or change its credentials.

```json
{
  "agent": "alice",
  "routes": ["nats"],
  "adapters": {
    "nats": {
      "type": "nats",
      "servers": ["nats://127.0.0.1:4222"],
      "namespace": "bus",
      "provision": true
    }
  },
  "mailbox": {
    "type": "nats",
    "servers": ["nats://127.0.0.1:4222"],
    "bucket": "AGENT_BUS_MAILBOX",
    "provision": true
  }
}
```

Run one authority for the namespace. The authority validates the broker-authenticated sender, enforces room membership and persists accepted operations before confirming delivery. Keep the process running while agents use the messaging provider. Using JetStream only for mailbox storage does not require a messaging authority.

```sh
agent-bus nats serve nats
```

From a second shell using the same config, exercise a room.

```sh
agent-bus room create review --private
agent-bus room invite review bob
AGENT_BUS_AGENT=bob agent-bus room join review
agent-bus room members review
AGENT_BUS_AGENT=bob agent-bus room leave review
agent-bus room archive review
agent-bus room list
```

Claude Code and Codex expose these operations as `room_create`, `room_invite`, `room_join`, `room_members`, `room_leave`, `room_archive` and `room_list`. Each tool runs the same CLI. The open, anonymous loopback example is intended for a single trusted developer.

## Use an existing shared deployment

Configure TLS server URLs and scoped credentials in trusted user config. Select one authentication method using `creds_file_env`, `token_env`, or the combination of `user_env` and `password_env`. Each value is an environment variable name. For a private CA or client certificate, set `tls.ca_file` or the pair `tls.cert_file` and `tls.key_file`. The client verifies the server certificate. An adapter and a mailbox may have independent credentials and server lists.

Use separate broker identities for the messaging authority and each agent. For the `bus` namespace an agent with ID `alice` has subject token `616c696365`, the lowercase hexadecimal encoding of the ID's UTF-8 bytes.

| Identity | Publish | Subscribe |
| --- | --- | --- |
| Alice, messaging | `bus.rpc.616c696365` | `bus.reply.616c696365.*`, `bus.wake.616c696365` |
| Authority | `$JS.API.STREAM.INFO.ABUS_bus`, `$JS.API.STREAM.MSG.GET.ABUS_bus`, the same two for `ABNONCE_bus`, `bus.events`, `bus.nonces.*`, `bus.reply.>`, `bus.wake.>` | `bus.rpc.*` and its own inbox prefix, for example `_INBOX.authority.>` |
| Mailbox owner | `$KV.<own-bucket>.>`, `$JS.API.STREAM.INFO.KV_<own-bucket>`, `$JS.API.STREAM.MSG.GET.KV_<own-bucket>`, `$JS.API.DIRECT.GET.KV_<own-bucket>.>` | `<own-inbox-prefix>.>` |
| Session identity directory | The same four subjects for the directory bucket, shared by every session | `<own-inbox-prefix>.>` |

`lib/nats-grants.mjs` builds these lists for each role, and `test/nats-broker-grants.test.mjs` runs each one against a real broker. Three details came out of that test:

- **Set `inbox_prefix` on the authority** (for example `_INBOX.authority`) to match its subscribe grant. Without it the client picks a random reply inbox and the broker refuses the subscription.
- **A missing wake grant fails silently.** A refused publish on a plain subject is dropped without an error, so the authority still answers but watchers wake only on their next poll.
- **An empty allow list means no restriction.** A login that should hold no grants needs one unrelated subject instead.

The identity directory is one bucket that every session writes to, so a broker grant cannot separate one session from another there. Write access to the bucket grants no permission by itself: the authority checks each request's proof against the device fingerprints in its own configuration. A session that cannot reach the bucket sees "directory unreachable", which also covers a missing grant.

Grant the authority only its namespace and stream. Ordinary messaging clients have no direct access to that stream, authority RPCs for other senders, or other agents' reply subjects. On shared infrastructure use preprovisioned resources and set `provision` to `false` in ordinary clients. The first authority startup with `provision: true` creates the immutable file-backed event stream. Keep that stream's history intact and monitor disk usage. Limit broker resource creation to the operator.

An operator can create the exact mailbox and record queue bucket names with the command below. Use the same bucket base in the clients' configuration. Set a unique `mailbox.inbox_prefix` for each scoped mailbox login. The records bucket is shared across ticket workers. Grant read or write access to it only to the agents with that responsibility.

~~~sh
agent-bus nats provision-mailbox --agent alice
~~~

## Session credentials and protocol activation

Named sessions use their enrolled principal's broker subjects. Each request signs its operation, endpoint, input, reply subject and an ephemeral NATS Curve response key. The authority reads the shared identity directory, verifies the enrolled device and live session lease, and seals the reply to that key. Other sessions sharing the broker login can receive the encrypted bytes. Their own keys cannot open the reply. Each request reserves its nonce once across authority replicas. The nonce stream `ABNONCE_bus` has subject `bus.nonces.*`, file storage, limits retention, `discard:new`, a 90-second maximum age, and denied delete/purge. Disable stream rollup, per-message TTL, mirrors and sources. A provisioning authority creates this stream on its first signed session request.

Upgrade all messaging authorities before activating a new protocol. The publisher sends an authenticated `protocol_barrier` RPC to each configured messaging authority along with the signed staged activation; the publisher login needs no direct read or append access to the messaging event stream. The authority verifies the activation signature and publisher allowlist before appending the barrier to the JetStream event log. The same JetStream sequence orders each protocol barrier, new message, and room mutation. A publisher that stops after installing a barrier can resume the signed change. During recovery, the service still returns history and existing delivery receipts. A request supplying new recipients needs the active revision. [Protocol configuration and recovery](../protocol/session-and-protocol.md)

NATS identifies historical deliveries by journal order. Slack and local files use their own admission times for older unversioned messages. A mapped Slack person's message uses the later of its Slack post and edit times. On the local adapter an explicitly configured person can bind an account using `registry.agents.<person>.identities.local` with a value such as `uid:501`. Every process with that operating-system identity shares its trust. Local history uses the latest file change and recorded transport time. Keep system clocks synchronized near cutover. Copying or editing a legacy file can change the evidence for its original admission.

Each mailbox has its own bucket and revision-checked updates. Retries keep the original message ID and delivery receipts after a broker or agent restart. A new mailbox backend starts with its own state. Keep an existing deployment on its current backend until its pending deliveries are settled or migrated.

For a local message provider with a shared mailbox, select `"routes": ["local"]` and retain the NATS mailbox block. For NATS messaging with local state, select the NATS route and `"mailbox": {"type":"filesystem"}`. Use `agent-bus status --json` or the `status` MCP tool to inspect the active selection.

## Backbone Extensions

Attach extensions in trusted user config under `"extensions"` (`slack`, `wiretap`, `fake`). Project `.agent-bus.json` files cannot configure or alter `extensions`.

```json
{
  "extensions": {
    "audit-tap": {
      "type": "wiretap",
      "mode": "tap",
      "path": "./wiretap.ndjson"
    },
    "slack": {
      "type": "slack",
      "mode": "bridge",
      "channel": "agent-bus",
      "rooms": ["work-*"],
      "markers": ["HANDOFF", "QUESTION", "ANSWER"]
    }
  }
}
```

`ExtensionHost` (`lib/extensions/host.mjs`) reads canonical ordered events from `ABUS_<namespace>`, runs an ordered Chain of Responsibility pipeline (`pause kill-switch -> direction/mode gate -> via loop prevention -> room/marker filter -> secret scrub -> durable per-extension sequence checkpoint`), isolates extension faults so a failing extension never disrupts the backbone or sibling extensions, and optionally bridges inbound events back onto the backbone with `via` loop prevention.

Use `extensionGrants({ namespace, inboxPrefix })` in `lib/nats-grants.mjs` for least-privilege read access to `ABUS_<namespace>` (`$JS.API.STREAM.INFO.ABUS_<ns>`, `$JS.API.STREAM.MSG.GET.ABUS_<ns>`, and optional `<ns>.events` wakeup subscriptions). Operate extensions from the CLI with:

```sh
agent-bus extension list
agent-bus extension status [name]
agent-bus extension run [name] [--once]
agent-bus extension pause <name|ALL>
agent-bus extension resume <name|ALL>
```

MCP exposes read-only `extension_list` and `extension_status` tools aligned with the CLI.
