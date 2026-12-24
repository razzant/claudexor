---
"@claudexor/workspace": patch
"@claudexor/delivery": patch
"@claudexor/daemon": patch
"@claudexor/cli": patch
---

Start the daemon without rereading its history. On an install with 183,000 stored events and 98,000 commands, startup walked every event twice to find about 2,000 quota and setup rows, read 59,000 commands to look for turns that never started, and ran Git in each of about 2,000 project folders before it accepted work. Quota and setup rows now come through their index, unstarted turns are looked up from the turns, and the crash cleanup walks Claudexor's own workspace folders instead of the projects.

The cleanup now also finds workspaces whose project the history no longer names. A live run whose start time was recorded in another shell language or time zone is no longer taken for a dead one while its files are less than a day old. In return, an interrupted run whose process number another program took without a restart of the machine can be continued only after a daemon start a day later. One workspace that cannot be read or repaired no longer stops the cleanup of the others. A workspace is kept, and named in the log, when its record does not say which folder it belongs to (an engine older than 5.1.0, or a crash before the record was written), when an in-place run's project folder is missing (one-shot runs excepted), and when Git cannot tell whether an interrupted run left edits, for example because the project's disk is not connected.

The cleanup no longer searches your repositories for leftover `claudexor/` branches. One can remain from an engine older than 3.1.2, or from a crash while an old text patch was being verified.
