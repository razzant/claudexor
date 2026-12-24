---
"@claudexor/workspace": patch
"@claudexor/delivery": patch
"@claudexor/daemon": patch
"@claudexor/cli": patch
---

Start the daemon without rereading its history. On an install with 183,000 stored events and 98,000 commands, startup read every event twice to find about 2,000 quota and setup rows, read 59,000 commands to look for turns that never started, and ran Git in each of about 2,000 project folders before it accepted work. The first two reads now go through their index, and the crash cleanup walks Claudexor's own workspace folders instead of the projects.

The cleanup now also finds workspaces whose project the history no longer names. A run started from a shell in another language is no longer mistaken for a dead one. One workspace that cannot be read or repaired no longer stops the cleanup of the others. A workspace is kept, and named in the log, when its record does not say which folder it belongs to (an engine older than 5.1.0, or a crash before the record was written), and when an in-place run's folder is missing.

The cleanup no longer looks for leftover `claudexor/` branches in your repositories. One can remain from an engine older than 3.1.2, or from a crash while an old text patch was being verified; `git worktree prune` followed by `git branch -D` removes it.
