---
"@claudexor/harness-claude": patch
"@claudexor/orchestrator": patch
---

Claude Code deletes a conversation that nobody continued for 30 days. A thread on a Claude login that came back to one could refuse every later message, or move to another account of the pool (#908). When Claude Code refuses the saved conversation before anything is sent and the account's store no longer holds it, Ask and Agent now go on at once in a new session on the same account with the recorded conversation. Plan and single-try runs leave the message unsent and clear the stale reference for the next turn. A conversation that this account still stores, for example twice, is not given up by this, and neither is one whose store is out of reach at that moment: such a turn fails as before, or goes on with the fallback model of an Ask where one is set.
