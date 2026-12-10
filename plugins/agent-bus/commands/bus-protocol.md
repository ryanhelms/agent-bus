---
description: Inspect, compile, validate, publish, switch routes, roll back, or resume signed agent-bus protocol revisions
argument-hint: [show | status [--agents] | versions | compile | validate | publish | switch <routes...|--clear> | rollback <rev> | resume]
---
You are running the `/bus-protocol` command with these arguments: `$ARGUMENTS`

Use the `agent-bus` protocol MCP tools (or `agent-bus protocol ...` and resource `agent-bus://protocol/active`) to inspect or govern signed protocol revisions:

- **Default / `show`**: call `protocol_show` (or read `agent-bus://protocol/active`) to load the active verified revision, enforceable rules, and instructions; use `protocol_reload` to record instruction delivery after a change.
- **`status`**: call `protocol_status` (set `agents: true` when requested to include signed per-session delivery receipts and fleet coverage).
- **`versions`**: call `protocol_versions` to list signed protocol history, newest activation first.
- **`compile`**: call `protocol_compile` on markdown content this session has already read (`source`: `"markdown"` or `"confluence"`, `title`, `markdown`, optional `url`/`page_version`/`bundle_id`). Nothing is published yet.
- **`validate`**: call `protocol_validate` on a candidate bundle object to verify schema, capability gates, and digest before publishing.
- **`publish`**: call `protocol_publish` with `bundle` and `expected_revision` (optimistic concurrency lock against the active revision; requires publisher key and writable session).
- **`switch`**: call `protocol_switch` with `routes` (or `clear: true`) to atomically switch fleet routes via a signed protocol revision.
- **`rollback <rev>`**: call `protocol_rollback` with target `revision` and `expected_revision` to reactivate an earlier verified bundle as a new signed revision.
- **`resume`**: call `protocol_resume` with `expected_revision` to finish an interrupted publication after messaging authorities recover.

Report the active revision hash, sequence number, staged state, and any pending receipts concisely.
