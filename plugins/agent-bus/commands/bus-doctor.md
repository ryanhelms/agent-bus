---
description: Run agent-bus diagnostics, inspect config provenance, service status/logs, and check or apply signed binary updates
argument-hint: [--offline] [--read] [logs | config | update [check|apply]]
---
You are running the `/bus-doctor` command with these arguments: `$ARGUMENTS`

Use the `agent-bus` diagnostic and maintenance MCP tools (or CLI equivalents) to inspect health, configuration provenance, background service logs, and signed updates:

- **Core health (`doctor` + `service_status`)**:
  - Call `doctor` (pass `offline: true` to skip network probes or `read: true` to run a read-only inbox floor check) and `service_status` (or read `agent-bus://status`).
  - Surface any failing checks, warnings, active routes, NATS URL, and TLS status clearly.
- **Service logs (`logs`)**:
  - Call `service_logs` (or run `agent-bus service logs`) to inspect recent embedded NATS / Authority daemon output without mutating state.
- **Config provenance & wire codec (`config`)**:
  - Call `config_explain` and/or `setup_status` (or run `agent-bus config explain --json`) to show effective configuration, active profile, source files, active `wire_codec` (`auto`, `protobuf-v2`, or `json-v1`, overridable via `AGENT_BUS_WIRE_CODEC`), supported `wire_versions` (`1.4.0`, `2.0.0`), dual-codec Protobuf v2 (`Content-Type: application/x-agent-bus-v2+protobuf` + `AB2` verify-before-parse `SignedFrame` / binary `SealedFrame`) negotiation status, `WiretapExtension` sink format (JSON or Protobuf), and ignored workspace overrides (verify `wire_codec` and no literal secrets come from untrusted project files).
- **Signed updates (`update` / `update check` / `update apply`)**:
  - Call `update_status` to read the ETag-cached release state without hitting the network.
  - Call `update_check` to check GitHub Releases for a newer signed version.
  - Only call `update_apply` (which verifies Ed25519 + SHA-256 fail-closed, drains, swaps atomically, and rolls back automatically if health checks fail) when the user asks to upgrade.

Summarize overall health, any failing checks with concrete next actions, and version/update status concisely.
