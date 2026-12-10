---
type: Architecture
title: Go v2 Runtime Architecture
description: Single-binary Go module boundaries, pure-Go cryptography and TLS parity, thin marketplace plugin layout, and phased verification gates.
status: stable
tags: [architecture, go, runtime, crypto, rfc]
generated:
  by: plugin-forge/0.4.0
  at: "2026-12-10T21:20:00Z"
stale_after: "2027-06-10T00:00:00Z"
---

# Agent Bus v2.0.0 Go Runtime Architecture & Implementation Plan

This document specifies the Go module, package boundaries, concurrency/state invariants, and phased delivery plan for converting `agent-bus` from Node.js v1.4.0 into a single static Go binary with 100% wire and cryptographic parity.

## 1. Core Invariants

1. **Transport-only boundary**: `agent-bus` transports envelopes, enforces signed protocols, manages room membership, and hosts backbone extensions. It never tracks tasks, schedules work, or embeds external tracker API clients.
2. **NATS JetStream canonical backbone**: `ABUS_<namespace>` is the authoritative event log; `ABNONCE_<namespace>` guards replay nonces; JetStream KV buckets back identity directory (`AGENT_BUS_IDENTITIES`), signed protocol history (`TEAM_PROTOCOL` / `AGENT_BUS_PROTOCOL`), and mailboxes (`<bucket>_<sha256[:32]>`, `<bucket>_RECORDS`).
3. **Fallback & compatibility**: Standalone `routes: ["local"]` filesystem mailboxes and `routes: ["slack"]` configs remain 100% compatible with v1.4.0 on-disk and wire formats.
4. **Pure Go crypto & TLS**: Zero runtime dependencies on `node`, `bash`, or `openssl`. Ed25519, X25519 (`crypto/ecdh`), HKDF-SHA256 (`crypto/hkdf`), AES-256-GCM (`crypto/cipher`), X.509/TLS (`crypto/x509`, `crypto/ecdsa`), and NKeys Curve (`xkv1` / XSalsa20-Poly1305) execute natively in Go.
5. **Canonical JSON parity**: `internal/canonical` uses a recursive serializer with HTML escaping disabled (`<`, `>`, `&` preserved literally, matching ECMAScript `JSON.stringify`), sorted UTF-16/lexicographic keys, compact framing, and strict rejection of non-JSON values.

## 2. Go Module & Package Layout (`github.com/ryanhelms/agent-bus`)

| Package | GoF / EIP Role | Responsibility |
|---|---|---|
| `cmd/agent-bus` | Entrypoint | CLI dispatch, exit codes (`0`/`1`/`2`/`3`/`4`), output secret scrubbing |
| `internal/errors` | Error Taxonomy | `BusError` catalog matching `lib/errors.mjs` (`category`, `retryable`, `cliExit`, `mcpCode`) |
| `internal/canonical` | Canonicalizer | Deterministic strict/non-strict JSON bytes, `DropUnsafeKeys`, `DeepMerge` |
| `internal/crypto` | Crypto Primitives | Ed25519 domain signatures, X25519+HKDF-SHA256+AES-256-GCM grant seal/open, 8-word fingerprints, NKeys Curve `xkv1` |
| `internal/secrets` | Guard / Scrubber | Secret ruleset (RE2-safe equivalents matching all 16 rules), process secret registry, `Scan`, `ScrubText`, `RedactDeep` |
| `internal/envelope` | Envelope Wrapper | Envelope schema, `CreateEnvelope`, `Validate`, `ValidateRefs`, `DefaultThread`, `ToText`/`ParseText`, machine lines, person parser |
| `internal/config` | Config Decorator | Layered trusted config + profiles + untrusted `.agent-bus.json` allowlist + trusted `update` policy |
| `internal/events` | Observer | `BusEventBus` (`runtime`, `protocol`, `security` tiers) with secret scrubbing and pattern matching |
| `internal/interceptors` | Chain of Responsibility | Named-slot `InterceptorPipeline` (immutable core slots, bypass/swallow guards) |
| `internal/identity` | Strategy + Directory | Harness adapters, 4 collision policies (`separate`/`shared`/`ask`/`name`), `FileDirectory` + `NatsDirectory`, `--meta`, leased ACK claims |
| `internal/protocol` | Control Bus | Bundle schema/enforcement, Markdown/YAML/Confluence codec, signed append-only chain, anti-rewind anchor, delivery receipts |
| `internal/state` | Memento + Competing Consumers | `FileState` + `MailLog` + `Outbox`, `KVState` + `KVRows` (`$JS.API.STREAM.INFO` key listing), `RecordSink` + `KVRecordSink` |
| `internal/natsutil` | NATS & Grants | `OpenNats`/`OpenJetStream`, connection pool, `Subjects`, `AgentToken`, least-privilege ACL grant builder & broker config renderer |
| `internal/adapters` | Channel Adapters | `Adapter` interface + `LocalAdapter`, `NatsAdapter` (`nc.RTT()`, Curve sealed RPCs, `protocol_barrier`), `SlackAdapter`, `FakeAdapter` |
| `internal/authority` | Authority Service | `Authority` & `ServeNatsAuthority` (`ABUS_<ns>`, `ABNONCE_<ns>`, session auth, room/post/barrier RPCs, stream provisioning) |
| `internal/router` | Facade | `Router` coordinating `RegistryPolicy`, `DeliveryCoordinator`, `InboundPipeline`, `RoomManager`, `NotificationCoordinator` |
| `internal/enroll` | Claim Check +tx | `FileStore`/`KeychainStore`/`EnvStore`, `Enroller`, `EnrollBlob` v2, standing `AutoState` rules |
| `internal/extensions` | Messaging Bridge / Wire Tap | `ExtensionHost` (pipeline, DLQ, circuit breaker, checkpoints `File`/`Memory`/`KV`), `Slack`, `Wiretap`, `Webhook`, `Subprocess`, `Fake` |
| `internal/tlsutil` | Pure-Go PKI | Private CA + server cert/key generation (`crypto/x509` + ECDSA P256), SANs, permission enforcement |
| `internal/service` | Lifecycle Facade | Embedded `nats-server/v2` JetStream + Authority + `ExtensionHost` + `--external-nats`, trusted profile & `service.json`, `kardianos/service` |
| `internal/updater` | Signed Auto-Update | GitHub Releases manifest/checksum/Ed25519 verifier, staged extract, preflight, atomic swap, graceful drain, 15s health check + rollback |
| `internal/mcp` | In-Process MCP | JSON-RPC 2.0 stdio server, `ToolRegistry`, `ResourceRegistry` (templates + subscribable `protocol/active` and `inbox/unread`), `service_status`/`update_status` |
| `internal/cli` | Command Registry | Declarative `CommandRegistry`, exact `parseArgs` semantics, all v1.4.0 subcommands + `service` + `update` |

## 3. Thin Text-Only Marketplace Plugin (`plugins/agent-bus/`)

- Contains solely auditable text manifests, docs, commands, skills, and thin launcher/hook scripts (`.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.mcp.json`, `commands/bus*.md`, `hooks/`, `skills/agent-bus/SKILL.md`).
- Zero compiled binaries in git.
- `.mcp.json` locates the `agent-bus` binary exclusively from trusted user/system directories (never workspace `.`), verifies semver/`wire_version` compatibility via `agent-bus --version --json`, and execs `agent-bus mcp`.

## 4. Phased Delivery Verification Gates

1. **Phase 0**: Export deterministic golden conformance vectors from Node v1.4.0 (`testdata/golden-v1.4.0/*.json`) + verify via `test/golden-vectors.test.mjs` and `npm test`.
2. **Phase 1**: Implement Go core CLI, adapters, crypto, router, authority client, and in-process MCP; pass 100% golden conformance vectors, `go test -race ./...`, and Node v1.4.0 live interop tests.
3. **Phase 2**: Implement embedded NATS JetStream, Authority, ExtensionHost, pure-Go TLS, and OS-agnostic `agent-bus service` (`install|start|stop|restart|status|logs|uninstall|run`).
4. **Phase 3**: Implement GoReleaser `.goreleaser.yml`, multi-arch OCI `Dockerfile`, signed updater (`update check|apply`) with fail-closed/drain/rollback tests, and thin marketplace plugin (`plugins/agent-bus/`).
5. **Phase 4**: Wire `agent-bus-stadium` to the Go binary/OCI image and thin plugin, boot the 5-agent multi-harness swarm (`alpha`, `beta`, `gamma`, `delta`, `epsilon`) + `ui-bridge`, implement a bounded feature plan in `app/`, and pass `app/` unit tests, `npm run verify:logs`, and `npm run verify:ui`.

See also [Extending Agent Bus](extending.md) and [Agent Bus Overview](../getting-started/overview.md).
