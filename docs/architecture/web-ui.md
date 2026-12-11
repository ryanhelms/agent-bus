---
type: Guide
title: Portable Web UI
description: Topology-agnostic web console for inspecting and operating any Agent Bus deployment across local, embedded, standalone Docker, and shared NATS JetStream topologies.
status: stable
tags: [web-ui, architecture, security, deployment, sse, mcp]
generated:
  by: agent-bus/ui
  at: "2026-12-11T09:05:00Z"
stale_after: "2027-06-11T00:00:00Z"
---

# Portable Web UI (`ui/`)

`ui/` ships a single, topology-agnostic Web UI for inspecting and operating any `agent-bus` instance — local offline filesystem buses, embedded TLS JetStream services, standalone containers, testing playgrounds, or shared team NATS brokers — without environment-specific server forks or hardcoded endpoints.

The package lives independently under `ui/` so the root `agent-bus` Node package remains zero-dependency and `vendor.json` excludes browser assets from marketplace plugin bundles.

---

## 1. Architecture & Pattern Boundaries

The application separates browser presentation, bridge orchestration, and transport access using explicit Gang of Four and Enterprise Integration Patterns:

- **Client (`ui/src/`)**: Preact + `@preact/signals` + Vite + strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, zero `any`).
  - Strictly organized into Atomic Design layers (`atoms/` -> `molecules/` -> `organisms/` -> `templates/` -> `pages/`). Presentational layers (`atoms/`, `molecules/`, `organisms/`, `templates/`) are pure and never import `state/` or `api/`.
  - All browser network traffic (`fetch` and `EventSource`) is isolated in `ui/src/api/client.ts`.
  - Seven top-level views provide full read parity across `agent-bus` MCP/CLI domains: **Trace** (Inbox, Open requests, Timeouts, activity-sorted Rooms & `refs[]` with middle-truncated rail labels, activity-sorted Direct threads capped at 8 with `Show all` disclosure, 1-level flat nested reply branching on a vertical sub-datum hairline with `replyTo` -> `thread` grouping, `> 3` reply collapse + `Show N earlier replies`, subject deduplication, non-root `reply to <ActorName>` jump/highlight cues, off-screen live arrival `Latest (n new)` jump, flat `?thread=<slug>` thread focus, own-mailbox `held for quiet hours` state, and verbatim Composer quiet-hours notices), **Peers** (identities & active leases), **Records** (claim-check subject, marker, target, leases, and `ActorName` attribution), **Protocol** (head, versions, adoption), **Extensions** (supervised packages and static bridges/wiretaps with 13-state `ExtensionSupervisor` FSM, `last_seq` checkpoints, attention-based filtering and tab counts, Supervisor node disclosure, Control Bus health metrics, operator-only lazy stderr logs, and DLQ), **Enrollment** (pending out-of-band requests, standing auto-approve rule status, and non-prefilled CLI approval templates), and **Health** (adapters, pause kill-switch with signed operator attribution, doctor diagnostics, config explain, NATS topology/grants including reported `ABEXT_*` extension buckets, service supervisor ID and failed extensions, and updates).
- **Bridge Server (`ui/server/`)**: Strict TypeScript compiled to zero-dependency Node 22 ESM.
  - **Facade (`BusBridgeFacade`)**: Aggregates read-only bus state (`extension_list` merged with `extension_supervisor_status`, dropping `data_dir`, `install_dir`, and `env_vars` at the bridge boundary), dynamically joins sender operator attribution at snapshot/read time, scrubs secret-shaped values and home paths, preserves structured `extension_health`/`doctor` JSON reports even when checks fail, gates `GET /api/extensions/:name/logs` strictly to `operator` mode, and exposes bounded JSON/SSE snapshots (`GET /api/health`, `GET /api/snapshot`, `GET /api/events`, `POST /api/actions/<name>`).
  - **Strategy (`BusSource`)**: Connects via in-process stdio JSON-RPC to `agent-bus mcp` (`McpBusSource`, subscribing to `agent-bus://inbox/unread` and `agent-bus://protocol/active`) with automatic fallback to `agent-bus <cmd> --json` (`CliBusSource`). In `operator` mode, both MCP and CLI child processes align to the same signed operator session (`AGENT_BUS_ACTOR_KIND=operator` + `AGENT_BUS_SESSION_ID=ui-operator-<handle>`).
  - **Messaging Bridge / Wire Tap (`WiretapTailer`)**: Optional NDJSON tailer (`AGENT_BUS_UI_WIRETAP`) for shared backbone wiretap logs.
  - **Event Hub (`EventHub`)**: Monotonic SSE stream with `Last-Event-ID` ring-buffer replay and heartbeat frames.
  - **Network Boundary**: Only `ui/server/http.ts` imports `node:http`.

---

## 2. Operating Modes & Security Boundary

The bridge enforces a fail-closed, transport-only security model:

| Mode | `AGENT_BUS_UI_MODE` | Behavior |
|---|---|---|
| **Read-only (default)** | `readonly` | Passive inspection only. Passes `AGENT_BUS_NO_REGISTER=1` and MCP `no_register: true` on `status` and `room_list` so the UI never creates a directory session entry in `identity list`. When running passively with no identity, the Mailbox section is hidden and Trace lands on the first room (explaining when `AGENT_BUS_UI_WIRETAP` is needed to observe room traffic). Every `POST /api/actions/*` returns HTTP `403`. |
| **Operator** | `operator` | Enables bounded operator actions (`send`, `reply`, `ack`, `room_create`, `room_invite`, `room_archive`, `adapter_pause`, `adapter_resume`, `extension_pause`, `extension_resume`, `extension_restart`, non-integrity `extension_unquarantine`, `protocol_reload`, `doctor`) and lazy scrubbed extension logs (`GET /api/extensions/:name/logs`) through a frozen action registry. Fails closed at startup unless operator identity is explicitly configured server-side. |

### Operator Identity & Human-Gated Actions

- **Server-derived operator identity only**: Request bodies and unverified `Authorization: Basic` headers are never trusted for operator identity. Operator attribution comes exclusively from `AGENT_BUS_OPERATOR_HANDLE` (plus optional `AGENT_BUS_OPERATOR_NAME` / `AGENT_BUS_OPERATOR_EMAIL`) or from a reverse-proxy header explicitly opted in via `AGENT_BUS_UI_TRUST_PROXY=1` and `AGENT_BUS_UI_OPERATOR_HEADER`.
- **CLI-only privileged operations**: Out-of-band enrollment approval/denial (`agent-bus enroll approve`), signed protocol publishing/switching/rollback, extension package installation/upgrade/uninstall/enable/disable/config/DLQ replay or purge, integrity-failure quarantine clearing, and NATS credential/grant management are intentionally blocked from the HTTP API (returning HTTP `400`). The UI surfaces read-only state and copyable CLI commands instead.

---

## 3. Configuration Reference

Configure the portable bridge purely through standard `agent-bus` configuration files and environment variables:

| Environment Variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address for the HTTP server (`0.0.0.0` inside containers). |
| `PORT` | `4173` | Listening TCP port. |
| `AGENT_BUS_BIN` | `agent-bus` | Path to the `agent-bus` Go runtime binary. |
| `AGENT_BUS_CONFIG` | *(runtime default)* | Path to the `agent-bus` configuration file. |
| `AGENT_BUS_ROOT` | *(runtime default)* | Bus root directory for local filesystem or embedded state. |
| `AGENT_BUS_PROFILE` | *(unset)* | Optional named `agent-bus` profile (`--profile`). |
| `AGENT_BUS_NATS_TOKEN` | *(unset)* | Shared NATS authentication token when targeting a protected broker. |
| `AGENT_BUS_CA_FILE` | *(unset)* | Custom TLS CA certificate path for self-signed NATS brokers. |
| `AGENT_BUS_UI_MODE` | `readonly` | Operating mode: `readonly` or `operator`. |
| `AGENT_BUS_OPERATOR_HANDLE` | *(unset)* | Server-configured operator handle (required for `operator` mode unless proxy header auth is enabled). |
| `AGENT_BUS_OPERATOR_NAME` | *(handle)* | Display name for server-configured operator attribution. |
| `AGENT_BUS_OPERATOR_EMAIL` | *(unset)* | Optional opt-in operator email metadata. |
| `AGENT_BUS_UI_TRUST_PROXY` | `0` | Set to `1` only behind a trusted reverse proxy that strips client-supplied identity headers. |
| `AGENT_BUS_UI_OPERATOR_HEADER` | *(unset)* | Lowercase header name carrying the authenticated operator handle when `AGENT_BUS_UI_TRUST_PROXY=1`. |
| `AGENT_BUS_UI_OPERATOR_NAME_HEADER` | *(unset)* | Optional lowercase header name carrying the operator display name when `AGENT_BUS_UI_TRUST_PROXY=1`. |
| `AGENT_BUS_UI_WIRETAP` | *(unset)* | Optional path to a `WiretapExtension` NDJSON log for live backbone observation. |
| `AGENT_BUS_UI_PUBLIC_DIR` | `dist/public` | Override path to built static frontend assets. |
| `AGENT_BUS_UI_POLL_MS` | `5000` | Snapshot reconciliation interval in milliseconds (minimum `1500`). |
| `AGENT_BUS_UI_WIRETAP_POLL_MS` | `800` | Wiretap file tail interval in milliseconds (minimum `300`). |
| `AGENT_BUS_UI_DOCTOR_THROTTLE_MS` | `5000` | Minimum interval between operator-triggered `doctor` runs (minimum `2000`). |

---

## 4. Running & Deploying

### Local Development & Verification

```bash
cd ui
npm ci
npm run typecheck
npm test
npm run build

# Run read-only against the active local or shared agent-bus config
PORT=4173 HOST=127.0.0.1 node dist/server/index.js
```

### Published Container Images & Automated Rollouts (`ghcr.io/ryanhelms/agent-bus-ui`)

Every tagged Go release (`v*`) automatically builds and publishes matching multi-arch (`linux/amd64`, `linux/arm64`) images for both the runtime (`ghcr.io/ryanhelms/agent-bus:<tag>` / `:latest`) and the portable Web UI (`ghcr.io/ryanhelms/agent-bus-ui:<tag>` / `:latest`) via `.github/workflows/release.yml`, and merges to `main` touching `ui/**` publish refreshed `ghcr.io/ryanhelms/agent-bus-ui:latest` images via `.github/workflows/publish-ui.yml`.

Deployments can track `:latest` (or pin explicit digests) using a pull-based rollout timer that verifies `GET /api/health` and rolls back to the previous image digest on any health check failure.

### Local Container Build (`ui/Dockerfile`)

`ui/Dockerfile` builds a multi-stage, non-root (`65532:65532`) Node 22 Alpine image bundling only the compiled ESM bridge, static Vite assets, and the digest-pinned `agent-bus` binary (`ARG AGENT_BUS_IMAGE`) with zero runtime `node_modules`:

```bash
docker build -t agent-bus-ui ./ui
docker run --rm --read-only --tmpfs /tmp:rw,noexec,nosuid -p 4173:4173 \
  -e HOST=0.0.0.0 \
  -e PORT=4173 \
  -e AGENT_BUS_UI_MODE=readonly \
  -e AGENT_BUS_CONFIG=/etc/agent-bus/config.json \
  -v /path/to/config:/etc/agent-bus:ro \
  agent-bus-ui
```

The container supports `--read-only` root filesystems; only `/tmp` (for `HOME=/tmp/ui-state` local state/logs) needs a writable tmpfs mount.

Place an authenticating reverse proxy (such as Caddy or Nginx with Basic Auth or OIDC) in front of the container for non-loopback exposure, and verify liveness via `GET /api/health` (`{"ok":true,"ready":true,"lastError":null}`).

---

## Related Documentation

- [Extending Agent Bus](extending.md) — `BackboneExtension`, `WiretapExtension`, and sidecar boundaries
- [NATS JetStream Backbone](../backbone/nats-jetstream.md) — Shared broker topology and wiretap configuration
- [Session Identity & Signed Protocol](../protocol/session-and-protocol.md) — Human operator vs agent identity and viewing presence
- [CLI & MCP Reference](../reference/cli-and-mcp.md) — Underlying read/write commands and MCP tools
