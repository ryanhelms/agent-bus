# Documentation Log

## 2026-12-10

- Fixed NATS adapter pause/resume kill-switch and CLI `status` identity scoping (plus `ALL` adapter support across CLI and MCP) in `v2.3.1`.
- Documented human operator vs agent identity (`actor_kind`, signed supervising `operator` attribution, git-prefilled `identity set-operator` with explicit email opt-in, read-only viewing presence & `room viewers`, and verified `kind: "person"` operator messages) for `v2.3.0`.
- Consolidated root and legacy Markdown files (`NATS.md`, `PROTOCOL.md`, `PROTOCOL-STORAGE.md`, `docs/EXTENDING.md`, `docs/GO-RUNTIME-RFC.md`, `deploy/nats/README.md`) into canonical OKF 0.2 concepts under `docs/` and removed the loose files.
- Mounted `plugins/agent-bus/skills/` and `plugins/agent-bus/commands/` read-only into `agent-bus.helms.ai/docs`.
- Upgraded `site/` to `@ryanhelms/ui@0.16.0` (`PluginSiteTemplate`) and `@ryanhelms/docs@0.1.0`.
