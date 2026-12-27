---
"@claudexor/orchestrator": patch
"@claudexor/cli": patch
---

Include Deep Scan reports and plans when a thread continues in another session.

The conversation packet uses execution order, so equal timestamps and clock changes no longer drop messages. Each Deep Scan explorer starts separately with the thread history. Cursor can continue in a new chat if the previous run folder cannot be listed.

The packet distinguishes the latest plan from the plan a turn implemented. Long plans reserve space for open questions. Plans are published as whole files. Interrupted output is marked unfinished.

Claudexor ignores summaries made before reports and plans were included. If an answer cannot be read, the packet names its file and the engine skips saving a summary made without it.
