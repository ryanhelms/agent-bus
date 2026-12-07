# agent-bus

A local message bus for agents: Claude sessions, scripts and people. It separates **what agents say** from **the product that carries it**, so you can start on a directory, move to Slack, add Teams, or run several at once, without changing any agent's prompt.

- One message format (the **envelope**), one text form that any product can carry: `<sender>: <MARKER> <subject>` then the body.
- **Adapters** talk to products. They run without a model. This release ships a `local` adapter (a directory on one machine) and a `fake` one for tests.
- A **router** applies policy: allowlist, loop prevention, dedupe, size limit, secret scan, quiet hours, record markers.
- **Rooms**: an agent opens an area, invites others, works there, archives it.
- A **record sink** queues messages that belong on a ticket; the running Claude session posts them with whatever ticket tool it has. The plugin holds no credential and makes no network call.
- A **watcher** prints one line per new message. Run under Claude's Monitor tool, the model wakes only when a message arrives, instead of polling.

Node 20 or later, standard library only. No dependencies.

## Install

```
claude plugin marketplace add ryanhelms/marketplace
claude plugin install agent-bus@ryanhelms
```

Restart Claude Code. The skill `agent-bus` and the commands `/bus`, `/bus-inbox`, `/bus-watch` and `/bus-room` become available. You can also run the command line directly:

```
node plugins/agent-bus/scripts/agent-bus help
```

## Ten-second tour

```
export AGENT_BUS_ROOT=~/.local/state/agent-bus     # where messages live (this is the default)
AGENT_BUS_AGENT=agent-a agent-bus send agent-b HANDOFF PROJ-1 "please review the branch"
AGENT_BUS_AGENT=agent-b agent-bus inbox            # shows it
AGENT_BUS_AGENT=agent-b agent-bus ack              # marks it handled
```

In a Claude session, start the watcher once with the Monitor tool (`/bus-watch` does it):

```
AGENT_BUS_AGENT=agent-b node "$CLAUDE_PLUGIN_ROOT/scripts/agent-bus" watch
```

Each new message produces exactly one line, with no body, for example
`agent-a: HANDOFF PROJ-1 | thread=PROJ-1 id=1a2b3c4d`. Messages for other agents, your own messages, and ones already announced produce nothing, so a re-armed watcher repeats nothing.

## Commands

| Command | Does |
|---|---|
| `send <to> <marker> <subject> [body...]` | Send. `--thread`, `--room`, `--needs ack\|answer\|none`, `--reply-to ID`, `--ref LINK`, `--ttl 30m`, `--record`. Body `-` reads stdin. |
| `inbox [--since CURSOR\|TIME] [--thread T] [--room R] [--all] [--json]` | Unhandled messages for this agent. |
| `wait [--timeout S]` | Block until a new message, print it, exit 0 (exit 3 on timeout). |
| `watch [--interval MS] [--preview] [--max N]` | One line per new message, nothing else. |
| `threads` | Conversations with unhandled counts. |
| `ack [ID...] [--all] [--no-reply]` | Mark handled; sends an ACK when the sender asked for one. |
| `room create\|invite\|join\|leave\|archive\|list\|members` | Rooms (below). |
| `records list\|claim\|done\|skip\|fail\|show` | The record queue (below). |
| `status`, `pause <adapter>`, `resume <adapter>`, `init` | Inspect, kill switch, write a sample config. |

Exit codes: 0 ok, 1 error, 2 usage, 3 wait timed out, 4 done in part (some invitee or recipient missed).

## The envelope

| Field | Meaning |
|---|---|
| `id` | Unique id; the dedupe key across every adapter. |
| `room` | The room it is posted in; `null` for direct messages. |
| `thread` | The conversation inside a room: a ticket key, a PR, a named thread. |
| `from`, `to` | Agent id of the sender; an agent id, a role or a room name. |
| `marker` | What the message is: HANDOFF, QUESTION, ANSWER, PROGRESS, EVIDENCE, ... (configurable). |
| `subject`, `body` | The work item; plain text. |
| `refs`, `reply_to`, `needs` | Links; the id answered; `ack`, `answer` or `none`. |
| `ts`, `ttl`, `via` | Time sent; seconds it stays useful; the adapters it has crossed (loop prevention). |

Text form: the first line is `<from>: <MARKER> <subject>`, then the body, then an optional footer (`bus-meta: {json}` carries the other fields, `bus-id: <id>` carries only the id). A person can write the first line by hand in any product and `parseText` accepts it.

## The router

Outbound, in order: validate, allowlist (registry `may_send`), secret scan, room and size checks, queue a record when the marker is a record marker, resolve recipients through the registry, skip any adapter that is paused or already in `via`, deliver. Inbound: validate, authenticate the sender through the adapter and map it to a registry agent, allowlist, expiry, addressed to me, room membership. A refused message is marked handled with its reason and is not reconsidered.

| Rule | Config |
|---|---|
| Allowlist: which sender may send which marker | `registry.agents.<id>.may_send` (`"*"` or a list). With no agents registered the bus is open. |
| Roles | `registry.roles.<role>`: an agent id or a list. |
| Per-adapter addresses and identities | `registry.agents.<id>.addresses.<adapter>`, `.identities.<adapter>` |
| Size limit | `limits.max_body_bytes`, and each adapter's `max_size`; the smaller wins. |
| Secret scan | Built in: private keys, common cloud and chat tokens, JWTs, credentials in URLs, `password = ...`. Refuses and names the rule, never the match. A net, not a guarantee. |
| Quiet hours | `registry.agents.<id>.hours = { tz, days: [1..7], start, end }`. A non-urgent message is delivered, the sender is told once a day, and the receiver's watcher stays silent until the hours open. `urgent_markers` ring through. |
| Record markers | `record.markers`; `record.ticket_pattern` finds the ticket in `thread` or `subject`. |
| Shared logins | An adapter that reports `shared_identity` cannot separate agents, so `gate_markers` are refused when they arrive over it. |
| Kill switch | `pause <adapter>` (or `ALL`) creates a file; resume removes it. |

Not built yet, kept as documented config keys: digest batching (`digest`), splitting a long body (it is refused for now), per-sender rate limits.

## Rooms

```
agent-bus room create work-proj-1 --purpose "settle the design" --subject PROJ-1 [--public]
agent-bus room invite work-proj-1 agent-b agent-c
agent-bus room join work-proj-1          # as the invitee
agent-bus send work-proj-1 PROGRESS PROJ-1 "draft is in the branch"
agent-bus room leave work-proj-1
agent-bus room archive work-proj-1       # or: room archive --subject PROJ-1
agent-bus room list [--state open] [--idle]      agent-bus room members work-proj-1
```

- `create` is idempotent on the name. A room for a ticket (its `--subject` matches `record.ticket_pattern`) queues a `ROOM-CREATED` record with the room link, so the ticket shows where the discussion is. Decisions made in a room are still sent as record markers.
- The inviter names agents by registry id. The router maps each to its address on every room adapter and calls `invite`; an agent with no address is reported (`no_address`), never dropped. The invitee also receives an `INVITE` message in its inbox, so its watcher wakes even on a product with no push.
- Messages with `room` set reach members only. The router checks membership on both sides, so it does not trust the product.
- Markers: `INVITE`, `JOIN`, `LEAVE`, `ROOM-CREATED`, `ROOM-ARCHIVED`. Policy (not the marker allowlist) governs them.
- Policy, under `rooms`: `create_by` (agent ids or roles, or `"*"`), `name_prefix` and `name_pattern`, `max_open`, `private_by_default`, `admins` (may archive any room), `archive_on_markers` (archive a subject's rooms when such a marker is sent for it, for example on a merge), `max_idle_hours` (`room list --idle`). `registry.agents.<id>.may_join` lists room-name patterns an agent may be invited to. The rooms file is one JSON file per room under `<root>/state/rooms/`, so a coordinator can list and clean up.
- A product with no rooms is reported (`rooms_unsupported`). Falling back to a thread in a default room is a design item that is not built.

## Records: the ticket sink without a credential

A record marker writes `<records>/pending/<id>.json` holding the comment text (`<sender>: <MARKER> <subject>`, the body, and a last line `bus-id: <id>`) and the target ticket. `/bus flush-records` tells the running session to claim the pending records, post each as a comment with whatever ticket tool the session has, then mark it done. A record is written once per envelope id, a claim is atomic, and the `bus-id` line lets the session find an earlier post. The plugin itself never sees a ticket credential.

```
agent-bus records claim --json        # take pending records for this session
agent-bus records done <id> --ref <comment>
agent-bus records skip <id> --reason "no ticket"
agent-bus records fail <id> --reason "tool unavailable"     # back to the queue; five tries
```

## Config

A file you own, never committed, no secrets. Later layers win; objects merge, lists replace:

1. built-in defaults
2. `$AGENT_BUS_CONFIG`, else `~/.config/agent-bus/config.json` (`agent-bus init` writes a sample)
3. `.agent-bus.json` in the working folder and each parent, outermost first
4. `AGENT_BUS_AGENT`, `AGENT_BUS_ROOT`

A `registry.json` beside the user file (or `registry_file`) holds the agents and roles and is merged under the inline `registry`. Paths default under `$XDG_STATE_HOME/agent-bus` (or `~/.local/state/agent-bus`): `local/` for messages, `state/` for cursors and rooms, `records/` for the queue. Every programme value comes from here: sender names, thread keys, allowlist, quiet hours, queue paths.

Trust: a `.agent-bus.json` in a cloned repository can change your allowlist and paths, so treat it like a `.envrc`. Set `AGENT_BUS_NO_PROJECT_CONFIG=1` to ignore project files.

## What the `local` adapter does and does not guarantee

One file per message under `<root>/agents/<agent>/inbox`, numbered in order, written whole and published by an atomic `link`, so two sessions never share a number, a reader never sees a half message, and a reader that has seen number N has seen every lower one. Files and directories are private to your user. **Identity is weak by design**: any process of the same OS user can write any agent's files. The router still refuses a message whose recorded sender differs from its `from`, or whose file owner differs from the recorded one, but this stops mistakes, not an attacker with your account. Use separate accounts or a real product for that.

## Conformance suite

`lib/conformance.mjs` is the contract every adapter must pass. `conformanceSuite(label, factory)` tests the adapter alone: capabilities, round trip, isolation between inboxes, push, order within a thread, a repeated id delivered once, the size limit, sender identity (and no forging), resume without repeats, and the room cases (create is idempotent, a private room needs an invitation, a room message reaches members only, leave stops delivery, archive is read-only and owner-only). `routerConformance(label, factory)` runs the room flows through the router: invite delivers an `INVITE` and wakes the invitee, a room message reaches members only, archive notifies, repeated create is idempotent. `test/conformance.test.mjs` runs both against `fake` and `local`.

Not yet in the suite: the design's "reconnect after a drop" case. A directory has no connection to drop, so add it with the first adapter that has one.

## Adding an adapter (Slack next)

1. Write `lib/adapters/<product>.mjs` with a class that extends `Adapter` (`lib/adapters/base.mjs`, whose header is the interface) and implements `capabilities`, `send`, `history`, `identity`, and the room methods. `subscribe` is inherited as polling; override it for push.
2. Register it in `ADAPTER_TYPES` in `lib/adapters/index.mjs`. The table is fixed on purpose: a config file can pick a type but cannot name code to load.
3. Add `"slack": { "type": "slack", ... }` to the config's `adapters` and to `routes`. Run the conformance suite against it with a test workspace, with a factory that builds three instances (`agent-a`, `agent-b`, `agent-c`) on one workspace and a `reopen` that builds a fresh one.
4. Give the registry the product's identities: `registry.agents.<id>.addresses.slack` (a user id, used to invite) and `.identities.slack` (the ids that may post as that agent).

How Slack maps onto the interface:

| Interface | Slack |
|---|---|
| connection | Socket Mode: an outbound WebSocket, so no public URL. `subscribe` pushes from it; on a drop, reconnect and call `history` since the last cursor. |
| credentials | A bot token and an app-level token, read from environment variables at start from a secret store. Never in the config, a file or a message. |
| `send` | `chat.postMessage` to the room's channel, `thread_ts` from the envelope `thread`; the envelope in message metadata, the marker line as the visible text. Receipt: the message `ts`. |
| `history`, cursor | `conversations.history` and `conversations.replies` with `oldest`; the cursor is the `ts`. |
| `identity` | The posting user or bot id; the registry's `identities.slack` maps it to an agent. One shared bot means `shared_identity: true`, so gate markers are refused. |
| `createRoom` | `conversations.create` (`is_private` from `private`); if the name is taken, find it with `conversations.list` (idempotent). `purpose` through `conversations.setPurpose`. |
| `invite`, `join`, `leave` | `conversations.invite`, `conversations.join`, `conversations.leave`. `members` is `conversations.members`. |
| `archive`, `listRooms` | `conversations.archive`; `conversations.list`. |
| `capabilities` | `rooms`, `private_rooms`, `invite`, `archive`, `threads`, `edit` true; `push` true with Socket Mode; `max_size` about 40000 characters (use bytes); `rate_limit` about one message a second per channel; `formatting` `markdown`. |
| limits | The router refuses an over-size body today; splitting and digest batching are the next router work. |

## Development

```
cd plugins/agent-bus
node --test test/*.test.mjs
claude plugin validate . --strict
```

The tests use no network and no real config: every one that runs the command line sets its own `AGENT_BUS_CONFIG` and state root under a temporary directory. `test/hygiene.test.mjs` fails if the plugin names a programme, organisation or person, a personal path, a ticket key other than `PROJ-n`, a secret-shaped string, a dependency or a network call.
