---
"@claudexor/schema": patch
"@claudexor/core": patch
"@claudexor/cli": patch
"@claudexor/workspace": patch
"@claudexor/orchestrator": patch
"@claudexor/control-api": patch
"@claudexor/harness-agy": patch
---

On Windows, Claudexor now runs commands inside native Job objects and refuses to launch them if Job setup fails. When leftover background processes are force-stopped after a command exits during a run or workspace preparation, timelines, CLI text output, and text `claudexor inspect` warn that files may be partial (not projected in `--json`, MCP, or ACP while wire schemas stay unchanged). Pending cleanup in one project no longer blocks provably disjoint projects or continuing a provably disjoint project's saved edits on the same boot, and daemon startup automatically archives proven previous-boot tickets. This does not make interrupted file writes atomic or provide a full process census.
