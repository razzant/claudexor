---
"@claudexor/harness-claude": patch
"@claudexor/orchestrator": patch
---

Claude Code deletes a conversation that nobody continued for 30 days. A thread on a Claude login that came back to one could refuse every later message, or move to another account of the pool (#908). When Claude Code refuses the saved conversation before anything is sent and the account's store no longer holds it, Ask and Agent now go on at once in a new session on the same account with the recorded conversation. Single-try runs and a Plan with one planner leave the message unsent and clear the stale reference for the next turn; in a pool the next planner gets the Plan, now after a missing Codex chat as well. When it is not certain that the conversation is gone, because the account still stores it twice or its store is out of reach at that moment, nothing changes: the turn fails, or another account, planner or the fallback model of an Ask answers it, as before.
