---
"@claudexor/util": patch
"@claudexor/workspace": patch
"@claudexor/cli": patch
---

Accept new work sooner after a restart that interrupted runs. The daemon used to delete the workspaces of those runs one by one before it accepted anything: with 21 of them on a busy machine that took more than three minutes. It still decides before it accepts work which workspaces are leftovers and which hold somebody's edits, and clears what a leftover put into your project. The leftover's own files are now deleted afterwards.

Stopping the daemon ends that deletion at once, and the next start finishes it. A deletion cut off half way during startup is no longer taken for an interrupted run whose edits deleted files.
