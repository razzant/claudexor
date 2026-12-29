---
"@claudexor/cli": patch
"@claudexor/context": patch
"@claudexor/control-api": patch
"@claudexor/core": patch
"@claudexor/daemon": patch
"@claudexor/harness-agy": patch
"@claudexor/harness-claude": patch
"@claudexor/harness-codex": patch
"@claudexor/orchestrator": patch
"@claudexor/util": patch
"@claudexor/workspace": patch
---

When the daemon's event loop is delayed, its log now shows how much CPU time the main thread used and which measured SQLite, file and process calls took the most time. Command cleanup is broken down by phase. The new labels contain no file paths, command arguments or SQL text.
