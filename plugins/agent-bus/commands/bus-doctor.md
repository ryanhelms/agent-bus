---
description: Run agent-bus diagnostics, inspect config provenance, service status/logs, harness wiring, stale processes, and signed binary updates
argument-hint: [--offline] [--read] [logs | config | update [check|apply]]
---
You are running the `/bus-doctor` command with these arguments: `$ARGUMENTS`

Use the `agent-bus` diagnostic and maintenance MCP tools (or CLI equivalents) to inspect health, configuration provenance, background service logs, and signed updates:

- **Core health (`doctor` + `service_status`)**:
  - Call `doctor` (pass `offline: true` to skip network probes or `read: true` to run a read-only inbox floor check) and `service_status` (or read `agent-bus://status`).
  - For Keychain-enrolled Slack or NATS credentials, run `agent-bus enroll exec -- agent-bus doctor` so `doctor` receives the enrolled environment variables without writing secrets to disk.
  - Surface any failing checks, warnings, stale dead-PID `service.json` descriptors, `onboarding.json` `fallback_reason`, active routes (`routes: ["slack"]`, `nats`, `local`), NATS URL, and TLS status clearly.
  - If port `4222` is occupied by a standalone `nats-server`, re-run `agent-bus setup --mode auto` (auto-selects a non-conflicting loopback port `14222+` and cleans up failed service installs while preserving existing Slack/external NATS configs) or pass `--mode service --port 14222`.
- **Service logs (`logs`)**:
  - Call `service_logs` (or run `agent-bus service logs`) to inspect recent embedded NATS / Authority daemon output without mutating state.
- **Config provenance & wire codec (`config`)**:
  - Call `config_explain` and/or `setup_status` (or run `agent-bus config explain --json`) to show effective configuration, active profile, source files, active `wire_codec` (`auto`, `protobuf-v2`, or `json-v1`, overridable via `AGENT_BUS_WIRE_CODEC`), supported `wire_versions` (`1.4.0`, `2.0.0`), dual-codec Protobuf v2 (`Content-Type: application/x-agent-bus-v2+protobuf` + `AB2` verify-before-parse `SignedFrame` / binary `SealedFrame`) negotiation status, `WiretapExtension` sink format (JSON or Protobuf), and ignored workspace overrides (verify `wire_codec` and no literal secrets come from untrusted project files).
- **Harness MCP wiring & stale background processes**:
  - Check `setup_status` for unconfigured installed harnesses (e.g., Antigravity with an empty `~/.gemini/antigravity/mcp_config.json`); refer to `/bus-setup` for the one-line Antigravity MCP config snippet (`agent-bus mcp` or the plugin `scripts/mcp-launch.mjs` launcher).
  - Check for stale background MCP servers or legacy Node `watch` processes left over from older plugin versions (e.g., `pgrep -fl "agent-bus|mcp-launch|watch"`) and stop orphaned processes before restarting the harness.
- **Signed updates (`update` / `update check` / `update apply`)**:
  - Call `update_status` to read the ETag-cached release state without hitting the network.
  - Call `update_check` to check GitHub Releases for a newer signed version.
  - Only call `update_apply` (which verifies Ed25519 + SHA-256 fail-closed, drains, swaps atomically, and rolls back automatically if health checks fail) when the user asks to upgrade.

Summarize overall health, any failing checks with concrete next actions, and version/update status concisely.
