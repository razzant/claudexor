---
"@claudexor/cli": patch
"@claudexor/daemon": patch
"@claudexor/harness-codex": patch
"@claudexor/util": patch
---

Delayed event-loop logs report slow Codex message handling and event conversion separately, along with completed and active store maintenance work. The new timing fields omit message content, paths and IDs. Existing log entries still include paths and the process ID.
