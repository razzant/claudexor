---
"@claudexor/cli": patch
"@claudexor/schema": patch
"@claudexor/core": patch
"@claudexor/control-api": patch
"@claudexor/harness-cursor": patch
"@claudexor/orchestrator": patch
"@claudexor/review": patch
"@claudexor/mcp-server": patch
---

Let account catalog clients request Cursor context options with
`view=accounts&includeModelContexts=true`. Use the returned `context/` selector
with `strictModel: true` to request that window and effort together. Cursor
checks the pair at launch. Larger windows may cost more. The selector keeps
Max Mode changes local to the run. Short model IDs keep their behavior. The
exact same native argument entered manually is also treated as unpriced.
