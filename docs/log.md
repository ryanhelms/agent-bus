# Documentation Log

## 2026-12-11

- Scoped NATS protocol anti-rewind anchors (`NatsProtocolStore.Location()`) to canonicalized, credential-stripped broker server endpoints + bucket so switching from local embedded NATS to a remote team broker never trips false-positive `protocol_rewind` sequence regressions while preserving full same-broker anti-rewind protection in `v2.3.5`.

## 2026-12-10

- Eliminated the blocking 5-second remote `agent-bus status --json` probe during `mcp-launch.mjs` startup (preventing Codex and other harnesses from racing past MCP `initialize`), shared a single token/TLS-aware `natsutil.ConnectionPool` across Directory, Mailbox/Records, Protocol Registry, and NATS adapter in `bus.Open`, and parallelized `BuildStatus` with single-scan records/pause reads in `v2.3.4`.
- Added the portable Agent Bus Web UI (`ui/`, Preact + Signals + strict TypeScript client + zero-dependency Node 22 ESM bridge) and documented its operating modes (`readonly`/`operator`), fail-closed security boundaries, environment variables, and container deployment in `docs/architecture/web-ui.md`.
- Fixed critical out-of-order cursor floor advancement in `Router.MarkHandled` and `Router.Receive`, exposed structured `paused` (`ALL` & per-adapter `paused_at`/`reason`/`paused_by`) + `paused_all` on `status --json`, and added `--no-register` / `AGENT_BUS_NO_REGISTER=1` passive read-only mode in `v2.3.3`.
- Fixed CLI flag parsing for `--active` (`identity list`), `--clear-wire` (`protocol switch`), and `--markdown` (`protocol compile`) with static `boolFlagSet` invariant coverage in `v2.3.2`.
- Completed deep `v2.3.1` code-to-docs audit across the Go runtime and thin multi-harness plugin: migrated project rulebook to `plugin-site-rulebook-hub`, installed `.githooks/pre-commit` docs-sync & OKF checks, fixed broken Markdown fence in `docs/protocol/session-and-protocol.md`, reconciled publisher barrier ACLs in `docs/protocol/storage-and-permissions.md`, updated all existing concepts for `v2.2.4`–`v2.3.1` (Protobuf v2 wire framing, profile CA/auth isolation, bounded-concurrency remote NATS KV scans, room/refs secret blocking, Linux zombie PID detection, 5s PreCompact timeout, signed human operator identity & viewing presence, and session-scoped `pause`/`resume <adapter|ALL>` + CLI `status`), added `docs/backbone/service-and-security.md`, `docs/protocol/wire-protocol-v2.md`, and `docs/reference/cli-and-mcp.md`, and aligned `site/plugin.site.json` capabilities with all 9 shipped slash commands and 71 MCP tools.
- Fixed NATS adapter pause/resume kill-switch and CLI `status` identity scoping (plus `ALL` adapter support across CLI and MCP) in `v2.3.1`.
- Documented human operator vs agent identity (`actor_kind`, signed supervising `operator` attribution, git-prefilled `identity set-operator` with explicit email opt-in, read-only viewing presence & `room viewers`, and verified `kind: "person"` operator messages) for `v2.3.0`.
- Consolidated root and legacy Markdown files (`NATS.md`, `PROTOCOL.md`, `PROTOCOL-STORAGE.md`, `docs/EXTENDING.md`, `docs/GO-RUNTIME-RFC.md`, `deploy/nats/README.md`) into canonical OKF 0.2 concepts under `docs/` and removed the loose files.
- Mounted `plugins/agent-bus/skills/` and `plugins/agent-bus/commands/` read-only into `agent-bus.helms.ai/docs`.
- Upgraded `site/` to `@ryanhelms/ui@0.16.0` (`PluginSiteTemplate`) and `@ryanhelms/docs@0.1.0`.
