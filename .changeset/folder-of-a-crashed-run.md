---
"@claudexor/schema": patch
"@claudexor/core": patch
"@claudexor/orchestrator": patch
"@claudexor/workspace": patch
"@claudexor/control-api": patch
"@claudexor/cli": patch
---

Before another agent gets a folder, look for processes an earlier run left in it. After a crash the next daemon ends the processes of the interrupted runs, but on a busy machine it may run out of time. Such a run could then be continued, its thread could get the next message, or separate work could start in the same folder while the old agent was still changing files there.

Claudexor now checks the folder again first and ends what is left. If it finds a process of the earlier run and cannot confirm that it stopped, it starts nothing and names the process and the run (`workspace_still_in_use`); Retry checks again, and work with a deadline can be sent again. If the check proves nothing, or cannot tell in time whether an earlier run worked in this folder, work starts. Observers see the warning in the new run's timeline and events, in `claudexor follow` and on the macOS turn card when its events are loaded. A terminal result alone can omit it. The executor gets no prompt about it. A start can wait for the check for at most five seconds, and only while a run from before the restart is still on record. If the project's default access changes between read-only and writing while a start is being prepared, that start is refused as well and can be repeated (`access_default_changed`): the agent could get another folder than the one that was checked.

This works on macOS and Linux. On Windows the daemon cannot look through processes, so nothing changes there. On Linux, a process that ended with all its threads and was never collected by its parent no longer counts as a running one, neither here nor when a run's leftovers are ended.

Settling what an earlier daemon's runs left also got more careful, at the daemon's start and in this check. Claudexor records on disk each process it finds there before it signals it, so one that answers by changing its environment or its process group is still known to the next attempt, also after another crash. While that write fails, such a process gets no signal and stays unresolved. Where `ps` is missing or tells no start times, a confirmed member can be signalled by kernel identity without a recorded table birth. Runs of the current daemon are ended as before, whether or not that file can be written. And for every run, `ps` failing with an error no longer passes for the end of a process.
