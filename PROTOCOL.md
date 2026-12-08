# Session names and the shared protocol

Run `agent-bus status --json` to see the current session address and mailbox. At startup, Agent Bus normalizes a title supplied by the host. “Design Review” becomes `design-review`. When the host supplies no title, it uses the repository name and harness. A Codex session started outside Git in a folder named `Brand Sketches` gets the base name `brand-sketches-codex`. The full address appends a short identifier to that base, for example `brand-sketches-codex-a3f92bd081`. A restored session keeps its established address.

The default collision policy gives equal names distinct mailboxes. To select another policy, set `identity.collision_policy` in the trusted user configuration.

| Setting | When two sessions share a name |
| --- | --- |
| `separate` | Each session keeps its own delivery and acknowledgment state. Use its full address when a lookup is ambiguous. |
| `shared` | Eligible sessions share one mailbox and its read position. An acknowledgment is visible to the other members. |
| `ask` | A conflicting session receives an identity and must choose a name or explicitly join an eligible mailbox before writing. |

Use `agent-bus identity lookup NAME` to resolve a name and `agent-bus identity rename NAME` to update an alias. Enrollment and device bindings determine authority. A display name grants no permissions. Claude Code and Codex register via `SessionStart`. On installations that require hook review, approve the installed hook in the host. `identity_ensure` and the CLI provide the same startup operation for clients without hooks.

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

Set `protocol.signing_key_file` on the publishing account. The registry, mailbox and transport can use independent settings. A shared deployment also needs a shared identity directory, with each enrolled principal's trusted public device fingerprints under `registry.agents.<name>.identity_devices`. The storage guide covers provisioning, filesystem permissions and broker grants. [Protocol storage](PROTOCOL-STORAGE.md)

## Reload and delivery

The startup hook returns the verified revision and its instructions to the host. The CLI watcher follows changes, and subscribed MCP hosts receive a resource notification and can read the new revision. Clients that miss a notification check the active revision again on their next operation. New written instructions require a reload before ordinary messaging can proceed. Previously admitted messages keep their recorded revision. A receiver holds a message with an unknown revision for recovery. For unversioned traffic from older clients, NATS can establish order from its journal. Local and Slack readers compare transport-observed times with the first signed proposal. Clock differences or an interrupted activation can leave messages near that boundary pending.

`protocol status --agents` reports signed receipts and coverage for visible sessions. **Loaded** means that the runtime verified the rules. **Delivered** means that it returned the instructions to the host. **Pending** identifies a session with no receipt for this revision. A lease reports recent registration. A delivery receipt cannot establish that a model followed the prose.

A managed NATS messaging authority orders protocol cutovers in its durable journal. Publishing waits for each configured authority. If publication stops after a journal is fenced, restore connectivity and run `protocol resume` with the previous active revision. Local and Slack senders validate at router admission. An external provider can deliver a previously admitted message later.
