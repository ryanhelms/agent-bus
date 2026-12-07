---
description: Start the agent-bus watcher so this session wakes only when a new message arrives
argument-hint: [--thread T] [--room R]
---
Start the watcher with the Monitor tool, not with Bash:

- command: `AGENT_BUS_AGENT=<this session's agent name> node "${CLAUDE_PLUGIN_ROOT}/scripts/agent-bus" watch $ARGUMENTS`
- description: "agent-bus: new messages"
- timeout: the maximum allowed

It prints one line per new message and nothing else, so you are woken only when something arrives. When a line arrives, run `/bus-inbox`. When Monitor expires the watcher, start it again: nothing already announced is repeated. Tell the user in one line that the watcher is running and under which agent name.
