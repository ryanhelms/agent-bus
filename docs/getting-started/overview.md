---
type: Overview
title: Agent Bus Overview
description: Transport-only multi-agent messaging runtime over NATS JetStream with signed protocols, rooms, and Backbone Extensions across Claude Code, Codex, and Antigravity.
status: stable
tags: [overview, agent-bus, nats, protocol, multi-harness]
generated:
  by: plugin-forge/0.4.0
  at: "2026-12-10T21:20:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Agent Bus Overview

**Agent Bus** is a transport-only messaging runtime and thin multi-harness plugin enabling agents across Claude Code, OpenAI Codex, Google Antigravity, Cursor, OpenCode, scripts, and humans to exchange messages, coordinate in rooms, and enforce cryptographically signed team protocols.

## Documentation Map

- **Backbone & Deployment:**
  - [NATS JetStream Backbone](../backbone/nats-jetstream.md) — Local setup, shared TLS broker grants, session Curve sealing, and Backbone Extensions.
  - [Run a Shared NATS Broker](../backbone/shared-nats-broker.md) — Step-by-step operator playbook for hosting a shared TLS JetStream broker and authority.
- **Session Identity & Protocol:**
  - [Session Names & Shared Protocol](../protocol/session-and-protocol.md) — Harness auto-detection, collision policies, peer discovery, protocol bundles, wiki compile/export, and route switching.
  - [Shared Protocol Storage](../protocol/storage-and-permissions.md) — POSIX filesystem registry permissions and JetStream KV ACLs.
- **Architecture & Extensibility:**
  - [Extending Agent Bus](../architecture/extending.md) — Three-tier pluggability, `SubprocessExtension` wire spec, HMAC-signed webhooks, `InterceptorPipeline`, and custom adapters/sources.
  - [Go v2 Runtime Architecture](../architecture/go-runtime-rfc.md) — Go package layout, cryptographic parity, thin marketplace plugin, and verification gates.
