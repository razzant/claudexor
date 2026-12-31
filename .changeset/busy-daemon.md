---
"@claudexor/cli": patch
"@claudexor/control-api": patch
"@claudexor/daemon": patch
"@claudexor/mcp-server": patch
"claudexor": patch
---

Run and catalog clients distinguish busy, stopping and absent daemons.
Explicit start waits for its child's address up to the startup deadline.
When both writer PIDs are known and differ, readiness needs a fresh handshake.
Once discovery proves the competing writer has gone, startup reports the
child's exit and captured stderr. A malformed address keeps its path and
repair advice through silence or a reset. Confirmed absence, a pending
endpoint or a fresh file assessment supersedes that diagnosis.
The CLI retains accepted IDs, flags stream loss and uses one checked detail
snapshot per turn for apply hints and plan questions. Without `runFacts`,
a failed detail for the same run after observed success exits 1 before either.
On HTTP 500 `run_observation_lost`, follow the accepted job. `follow` reports
unsent requests if discovery fails or every connection is refused.
`follow --json` writes one event per line. A discovery error can span several lines.

MCP checks for cancellation before submitting work. Explicit cancel and
answer calls distinguish unsent requests from lost replies. After a partial
Stop, check run status before acting again. Delegate's internal cancellation
bridge retains its existing retry behavior.
