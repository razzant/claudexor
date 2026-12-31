---
"@claudexor/core": patch
"@claudexor/cli": patch
"@claudexor/workspace": patch
"@claudexor/orchestrator": patch
"@claudexor/harness-agy": patch
---

On Windows, the daemon puts run-owned commands into native Jobs, stops their remaining descendants at run end and holds workspace reuse when cleanup is unconfirmed. On startup it archives tickets it can attribute to a prior Windows boot on this installation. This does not make file writes atomic or prove a complete process census.
