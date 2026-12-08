# Agent Bus with NATS JetStream

The `nats` adapter transports messages and room events. The `mailbox` setting independently selects where an agent keeps its acknowledgments, read positions, retry journal and pending replies. With no mailbox setting, the existing filesystem layout remains the default. Either setting can use JetStream on its own. Use Node.js 22 or later and a NATS server with JetStream enabled.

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
| Authority | Dedicated stream `ABUS_bus` management and reads, `bus.events`, `bus.reply.>`, `bus.wake.>` | `bus.rpc.*` and its own reply inbox |
| Mailbox owner | `$KV.<own-bucket>.>`, `$JS.API.STREAM.INFO.KV_<own-bucket>`, `$JS.API.STREAM.MSG.GET.KV_<own-bucket>`, `$JS.API.DIRECT.GET.KV_<own-bucket>.>` | `<own-inbox-prefix>.>` |

Grant the authority only its namespace and stream. Ordinary messaging clients have no direct access to that stream, authority RPCs for other senders, or other agents' reply subjects. On shared infrastructure use preprovisioned resources and set `provision` to `false` in ordinary clients. The first authority startup with `provision: true` creates the immutable file-backed event stream. Keep that stream's history intact and monitor disk usage. Limit broker resource creation to the operator.

An operator can create the exact mailbox and record queue bucket names with the command below. Use the same bucket base in the clients' configuration. Set a unique `mailbox.inbox_prefix` for each scoped mailbox login. The records bucket is shared across ticket workers. Grant read or write access to it only to the agents with that responsibility.

```sh
agent-bus nats provision-mailbox --agent alice
```

Each mailbox has its own bucket and revision-checked updates. Retries keep the original message ID and delivery receipts after a broker or agent restart. A new mailbox backend starts with its own state. Keep an existing deployment on its current backend until its pending deliveries are settled or migrated.

For a local message provider with a shared mailbox, select `"routes": ["local"]` and retain the NATS mailbox block. For NATS messaging with local state, select the NATS route and `"mailbox": {"type":"filesystem"}`. Use `agent-bus status --json` or the `status` MCP tool to inspect the active selection.
