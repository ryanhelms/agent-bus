---
type: Playbook
title: Shared Protocol Storage
description: Provisioning a shared POSIX filesystem protocol registry and scoped NATS JetStream KV bucket permissions for signed team protocols.
status: stable
tags: [protocol, storage, permissions, posix, jetstream]
generated:
  by: plugin-forge/0.4.0
  at: "2026-12-10T21:20:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Shared protocol storage

Agent Bus keeps its default filesystem registry and publisher signing key private to the account that owns the installation. A shared filesystem registry uses separate directories for version history, staged publications, and session receipts. It requires a POSIX filesystem with atomic hard links within each directory. Each device keeps its own private Agent Bus root for identity keys, verified checkpoints and pending receipts.

## Prepare a shared filesystem registry

1. Mount the registry directory on each device. Assign its ownership to the publisher account and a group containing the authorized readers. Give the directory mode `2750`. The set-group-ID bit makes new subdirectories inherit its group. Match numeric users and groups on all clients, or provide equivalent ACLs through the filesystem.
2. In the publisher's user config, set `protocol.registry.type` to `filesystem`, set `protocol.registry.directory` to the absolute mount path and configure distinct absolute `protocol.public_key_file` and `protocol.signing_key_file` paths outside the mount. Run `agent-bus protocol init` as the publisher. It creates `versions/`, `stages/` and `receipts/` with group-readable, publisher-writable permissions. It preserves permissions on existing directories. New signed records have mode `0640`.
3. Distribute the **public** PEM to each reader through your trusted provisioning channel. Point each reader's `protocol.public_key_file` at that copy. Keep the signing PEM in the publisher account with mode `0600`.
4. Obtain the session's exact address with `agent-bus identity status --json`. Compute its lowercase SHA-256 over the UTF-8 address with no trailing newline. A portable Node command is shown below. Under `receipts/`, create the directory with that hash as its name, owned by the session writer's OS account, group-owned by the registry readers, with mode `2750`. The session can then append its signed receipts. Grant just this receipt directory to the session writer. Keep the registry root, `versions/`, `stages/` and `receipts/` writable only by the publisher or administrator.

```sh
node -e 'console.log(require("node:crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$SESSION_ADDRESS"
```

For example, after setting `REGISTRY_DIR`, `SESSION_HASH`, `SESSION_USER` and `READER_GROUP`, a POSIX administrator can run the following commands for a new session.

```sh
mkdir "$REGISTRY_DIR/receipts/$SESSION_HASH"
chown "$SESSION_USER:$READER_GROUP" "$REGISTRY_DIR/receipts/$SESSION_HASH"
chmod 2750 "$REGISTRY_DIR/receipts/$SESSION_HASH"
```

A session that reaches a registry before its receipt directory is provisioned keeps its signed observation in its private local outbox. Its next synchronization retries delivery. Distinct OS accounts exercise their own write permission and Agent Bus verifies each receipt's session signature. Read-only groups can inspect protocol history and published session receipts. Protect the filesystem's administrator credentials and backups.

## JetStream permissions

Use a dedicated protocol KV bucket in the trusted user configuration. Provision it with an administrator credential and set `provision: false` on ordinary clients. A reader needs bucket-specific stream info and direct/message-get permissions and its own reply inbox prefix. Receiving immediate activation notifications also requires subscribe permission to `$KV.<bucket>.versions.*`. Polling reconciles missed notifications. Grant the session publish permission on `$KV.<bucket>.receipts.<session-address-sha256>.*`.

Reserve publish permission on `$KV.<bucket>.stages.*` and `$KV.<bucket>.versions.*` for the operator with the configured Ed25519 signing key. A publisher using managed NATS messaging needs read and append access to each configured messaging authority journal for the activation barrier. Untrusted sessions do not need stream-management or consumer-creation privileges to read the registry. [JetStream key-value storage](https://docs.nats.io/nats-concepts/jetstream/key-value-store)

See also [Session Names & Shared Protocol](session-and-protocol.md) and [NATS JetStream Backbone](../backbone/nats-jetstream.md).
