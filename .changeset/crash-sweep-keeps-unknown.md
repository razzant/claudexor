---
"@claudexor/workspace": patch
"@claudexor/cli": patch
---

Keep a workspace at daemon start when it is not certain that nobody needs it. Since 6.11.0 the crash cleanup looks at every workspace in the store, and three uncertain answers let it delete one:

- The process that owns it is alive, but its start time is not known (Windows, or a Linux without `ps`), and the clock was set forward after the workspace was made. Such a workspace is judged by how fresh its files are, as before 6.11.0. The other side of that: where start times are not known, a run that a reboot interrupted can wait up to a day before it can be continued, if another program got its process number.
- The daemon's data folder was moved or copied, so the record of an interrupted run names its old place. Its workspace stays on disk and the log names it. The daemon cannot continue such a run, and it does not delete the workspace later either: remove it yourself once nobody needs it.
- The session of an interrupted run could not be read, and the run left no edits.
