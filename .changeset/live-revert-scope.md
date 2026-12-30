---
"@claudexor/workspace": patch
"@claudexor/orchestrator": patch
"@claudexor/schema": patch
"@claudexor/control-api": patch
"@claudexor/cli": patch
"@claudexor/mcp-server": patch
---

Revert could undo work in neighboring folders. For a live turn in a Git subfolder, the engine now keeps the result and skips the Revert point if the snapshots differ outside that folder or it cannot verify the changes. Older live Revert points still cover the whole repository.

Warning delivery is best effort. When delivered, the reason appears in the CLI text stream, `claudexor follow`, the live feed and run details. Neither `inspect` nor the single `--json` result includes it.
