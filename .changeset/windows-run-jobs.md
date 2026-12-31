---
"@claudexor/schema": patch
"@claudexor/core": patch
"@claudexor/cli": patch
"@claudexor/workspace": patch
"@claudexor/orchestrator": patch
"@claudexor/control-api": patch
"@claudexor/harness-agy": patch
---

On Windows, the daemon puts run-owned commands into native Jobs (refusing launch without uncontained fallback if Job setup fails), stops remaining descendants at run end with a `process_scope.descendants_stopped` status warning surfaced in timelines and CLI output, records folder placement and rechecks uninitialized roots before auto-init across preparation, fresh envelopes and terminal Git Jobs (Windows-only), shares one alias- and `ENOENT`-aware folder rule (narrowed to the daemon's real runtime namespace) across reuse and Continue custody recovery while keeping global deletion protection, and archives proven prior-boot tickets on startup. This does not make file writes atomic or prove a complete process census.
