---
"@claudexor/control-api": patch
"@claudexor/schema": patch
"@claudexor/harness-codex": patch
"@claudexor/harness-claude": patch
"@claudexor/orchestrator": patch
---

`GET /v2/runs/:id?includeTimelineFacts=true` adds the typed facts of harness timeline rows: event type, tool status and exit code, and the context signal. Each fact appears only when the journal reports it. A command shows `ok` only with an observed end: an exit code, a typed exited outcome, or Claude's typed report that a foreground Bash or PowerShell call ended (its task completed, or its synchronous result arrived). A background handoff or an older record without that evidence shows no `ok` and no exit code. Omission or `false` keeps the released row shape.

Managed Codex app-server runs journal a completed context compaction of the run's own root turns as a typed status observation without token counts. It does not extend the inactivity window.
