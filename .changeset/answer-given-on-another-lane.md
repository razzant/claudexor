---
"@claudexor/orchestrator": patch
"@claudexor/daemon": patch
"@claudexor/cli": patch
"@claudexor/harness-claude": patch
"@claudexor/workspace": patch
---

Keep the answer when you return to a session that started a turn another session finished.

For example, if a fallback model answers on a different account, the first account now receives that exchange when you switch back. This also covers handoffs between harnesses, repairs, Council drafts and best-of candidates. Only the session that delivered the selected result advances its checkpoint after a successful run. An Agent turn that delivers only file changes counts.

Cancelled, interrupted and failed runs never advance the checkpoint. If the CLI opens a different session before work starts, for example in Plan, Claudexor can retire the rejected session and its checkpoint. The next fresh session receives the prior conversation in a packet.

When an older checkpoint credits the wrong session, Claudexor includes that turn again if the saved run identifies the conflict. Missing evidence and gaps before the checkpoint can still leave older answers out.

A new session refused before work starts no longer replaces the thread's session. Parallel candidates on one harness use separate sessions. If Claudexor cannot link a run to the thread, it stops before asking a model for an answer.

For TypeScript callers, the `RunInput` callbacks `onSessionObserved` and `onSessionAnswered` should return `void` or `boolean`. Returning `false` declines the write. If you collect session IDs in an array, use a block body such as `(_, id) => { ids.push(id) }` to avoid returning the array length.
