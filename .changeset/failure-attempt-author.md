---
"@claudexor/schema": patch
"@claudexor/orchestrator": patch
"@claudexor/control-api": patch
"@claudexor/mcp-server": patch
"@claudexor/cli": patch
---

A failure record names an attempt only when that attempt is the failure's
author, marked by `attemptIsAuthor: true`. A race in which several candidates
failed, or a scan in which several scouts failed, names none; the first
candidate's attempt record stays linked for diagnostics, and a lone scout now
names itself. Older records bind their attempt to the run's route only when it
was the run's sole attempt. Route health finds the scout that produced a scan's
report. An Ask attempt whose session handoff failed to settle ends as that
attempt's failure with its recorded route, instead of a run error without one.
The new field appears only with `X-Claudexor-Route-Receipt: 1` or
`includeRouteReceipt: true`.
