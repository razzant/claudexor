---
"@claudexor/core": patch
"@claudexor/harness-codex": patch
"@claudexor/orchestrator": patch
---

Codex could refuse every message after losing a local chat. When a managed subscription rejects the saved chat before the turn starts and Claudexor confirms it is missing, Ask and Agent can start a new session on the same account with the recorded conversation. Plan, single-try runs and Auto without a named account leave the message unsent and clear the stale reference for the next turn. Windows does the same when the server exited and only process-tree verification was unavailable. The warning stays visible.
