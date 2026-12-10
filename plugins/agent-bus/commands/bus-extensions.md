---
description: Inspect, health-check, run, pause/resume, and recover DLQ items for NATS backbone extensions
argument-hint: [list | status [name] | health [name] | run [name] | pause <name> | resume <name> | dlq <list|replay|purge> [name] [id]]
---
You are running the `/bus-extensions` command with these arguments: `$ARGUMENTS`

Use the `agent-bus` extension MCP tools (or `agent-bus extension ...` and resource template `agent-bus://extensions/{name}`) to manage NATS JetStream backbone extensions (`wiretap`, `slack`, `webhook`, `subprocess`):

- **Default / `list`**: call `extension_list` to show configured extensions, type, mode (`tap` vs `bridge`), capabilities, pause state, checkpoints, and DLQ counts.
- **`status [name]`**: call `extension_status` (or read `agent-bus://extensions/{name}`) to inspect backbone summary, sequence checkpoints, filters, and pause flags.
- **`health [name]`**: call `extension_health` to run live readiness probes against configured extension sinks/bridges.
- **`run [name]`**: call `extension_run` (or `agent-bus extension run [name] --once`) for bounded one-shot sync catch-up from the durable sequence checkpoint.
- **`pause <name>` / `resume <name>`**: call `extension_pause` or `extension_resume` to toggle the durable kill switch for an extension without altering backbone traffic.
- **`dlq <list|replay|purge> [name] [id]`**: call `extension_dlq` to inspect failed deliveries (`list`), retry them cleanly (`replay`, optionally filtered by `id`), or clear resolved dead letters (`purge`).

Never modify credentials in config; report extension name, type, mode, paused state, checkpoint sequence, and DLQ count concisely.
