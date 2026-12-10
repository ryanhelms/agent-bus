---
description: Inspect, compile, validate, publish, switch routes or wire codec, roll back, or resume signed agent-bus protocol revisions
argument-hint: [show | status [--agents] | versions | compile | validate | publish | switch <routes...|--clear|--wire auto|protobuf-v2|json-v1|--clear-wire> | rollback <rev> | resume]
---
You are running the `/bus-protocol` command with these arguments: `$ARGUMENTS`

Use the `agent-bus` protocol MCP tools (or `agent-bus protocol ...` and resource `agent-bus://protocol/active`) to inspect or govern signed protocol revisions:

- **Default / `show`**: call `protocol_show` (or read `agent-bus://protocol/active`) to load the active verified revision, enforceable rules, `wire_codec` directive, and instructions; use `protocol_reload` to record instruction delivery after a change.
- **`status`**: call `protocol_status` (set `agents: true` when requested to include signed per-session delivery receipts and fleet coverage).
- **`versions`**: call `protocol_versions` to list signed protocol history, newest activation first.
- **`compile`**: call `protocol_compile` on markdown content this session has already read (`source`: `"markdown"` or `"confluence"`, `title`, `markdown`, optional `url`/`page_version`/`bundle_id`). Nothing is published yet.
- **`validate`**: call `protocol_validate` on a candidate bundle object to verify schema, capability gates, and digest before publishing.
- **`publish`**: call `protocol_publish` with `bundle` and `expected_revision` (optimistic concurrency lock against the active revision; requires publisher key and writable session).
- **`switch`**: call `protocol_switch` to atomically update fleet transport settings via a signed protocol revision:
  - Route cutover: pass `routes` (or `clear: true`) to switch or clear fleet routes.
  - Wire codec cutover: pass `wire_codec` (`"auto"`, `"protobuf-v2"`, or `"json-v1"`) or `clear_wire: true` (CLI: `agent-bus protocol switch --wire protobuf-v2` / `--clear-wire`). Selecting `"protobuf-v2"` attaches the `wire-protobuf-v2` capability gate so older peers fence cleanly via `protocol_barrier` while v2.2+ peers negotiate `Content-Type: application/x-agent-bus-v2+protobuf` (`AB2` verify-before-parse `SignedFrame` / binary `SealedFrame`).
- **`rollback <rev>`**: call `protocol_rollback` with target `revision` and `expected_revision` to reactivate an earlier verified bundle as a new signed revision.
- **`resume`**: call `protocol_resume` with `expected_revision` to finish an interrupted publication after messaging authorities recover.

Report the active revision hash, sequence number, active `wire_codec` (if set), staged state, and any pending receipts concisely.
