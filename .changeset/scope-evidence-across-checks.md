---
"@claudexor/core": patch
"@claudexor/cli": patch
"@claudexor/daemon": patch
---

After a crash, Claudexor could mistake an unrelated process for a leftover when a new group leader disappeared between checks. It now remembers when the group changed hands or its leader could not be identified. It also rechecks a previously seen marker if a later scan misses it.

Concurrent starts in the same folder now share the latest evidence of which processes are still running. If a process belongs to the earlier run and its exit cannot be confirmed, the start is refused. If the check remains inconclusive, work starts with a warning in the new run's events and timeline.
