---
"@claudexor/workspace": patch
"@claudexor/orchestrator": patch
"@claudexor/cli": patch
---

`claudexor follow` and `claudexor_run_wait` report when the engine starts cleaning up a run slot's temporary environment (a candidate attempt, or the synthesis/convergence slot — the bracket id names the released envelope's slot, never an adapter attempt history row); a retained environment emits no start line. The line is the engine's own dated fact about the cleanup's start — not a completion claim, and not a promise of what a Stop would now do: the Stop and final-result boundaries keep their previous behaviour. It is a best-effort journal row delivered as recorded, so a client may briefly keep seeing the prior state (on an in-place run with browser artifacts, the synchronous artifact-ownership removal precedes the frame) and no delay is guaranteed. The cleanup algorithm and terminal timing are unchanged.
