---
description: Install, supervise, inspect, health-check, configure, restart, view logs, enable/disable, pause/resume, and recover DLQ items for NATS backbone extensions
argument-hint: [list | status [name] | supervisor | health [name] | install <owner/repo[@vX.Y.Z]> | installed | config <name> | upgrade <name|repo[@tag]> | uninstall <name> | enable <name> | disable <name> | restart <name> | unquarantine <name> | logs <name> [--lines N] | run [name] | pause <name> | resume <name> | dlq <list|replay|purge> [name] [id]]
---
You are running the `/bus-extensions` command with these arguments: `$ARGUMENTS`

Use the `agent-bus` extension MCP tools (or `agent-bus extension ...` and resource template `agent-bus://extensions/{name}`) to manage NATS JetStream backbone extensions (`wiretap`, `slack`, `webhook`, `subprocess`), deployable GitHub Release extension packages, and the live `ExtensionSupervisor`:

- **Default / `list`**: call `extension_list` to show configured and installed extensions, type, mode (`tap` vs `bridge`), capabilities, live supervisor `fsm_state`, PID, restart counters, pause state, checkpoints, and DLQ counts.
- **`status [name]`**: call `extension_status` (or read `agent-bus://extensions/{name}`) to inspect backbone summary, supervisor FSM state, sequence checkpoints, filters, and pause flags.
- **`supervisor`**: call `extension_supervisor_status` to inspect active `ExtensionSupervisor` nodes, detected host runtimes (`node`, `python3`), held distributed leases (`ABEXT_LEASES_<ns>`), and observed FSM states (`ABEXT_STATE_<ns>`).
- **`health [name]`**: call `extension_health` to run live readiness probes against configured or installed extension sinks/bridges.
- **`install <owner/repo>[@vX.Y.Z]`**: call `extension_install` to download `extension.json`, tarball, and `checksums.txt` from GitHub Releases, verify SHA-256 digests fail-closed, store persistently in JetStream (`ABEXT_REGISTRY_<ns>` + `ABEXT_BLOBS_<ns>`), and trigger zero-restart KV Watch hot-loading on active supervisors.
- **`installed`**: call `extension_installed` to list persisted extension packages and JetStream storage buckets.
- **`config <name>`**: call `extension_update_config` to hot-update `mode`, `rooms`, `markers`, or allowlisted `env_vars` in `ABEXT_REGISTRY_<ns>` with zero server restart.
- **`upgrade <name|owner/repo[@tag]>` / `uninstall <name>`**: call `extension_upgrade` (blue/green hot swap with automatic rollback on handshake failure) or `extension_uninstall` to upgrade or remove installed packages cleanly.
- **`enable <name>` / `disable <name>`**: call `extension_enable` or `extension_disable` to hot-start or gracefully drain a supervised package without uninstalling it.
- **`restart <name>` / `unquarantine <name>`**: call `extension_restart` or `extension_unquarantine` to send Control Bus RPCs (`<ns>.ext.ctrl.<name>.<op>`) that drain/restart a worker or clear crash-loop quarantine immediately.
- **`logs <name> [--lines N]`**: call `extension_logs` to fetch secret-scrubbed stderr ring-buffer lines over the Control Bus (or `ABEXT_STATE_<ns>` snapshot when stopped/quarantined).
- **`run [name]`**: call `extension_run` (or `agent-bus extension run [name] --once`) for bounded one-shot sync catch-up from the durable sequence checkpoint.
- **`pause <name>` / `resume <name>`**: call `extension_pause` or `extension_resume` to toggle the durable kill switch (synced across local state and `ABEXT_CHECKPOINT_<ns>`) without altering backbone traffic.
- **`dlq <list|replay|purge> [name] [id]`**: call `extension_dlq` to inspect failed deliveries (`list`), retry them cleanly (`replay`, optionally filtered by `id`), or clear resolved dead letters (`purge`).

Never modify credentials in config; report extension name, type, mode, `fsm_state`, enabled/paused state, checkpoint sequence, and DLQ count concisely.
