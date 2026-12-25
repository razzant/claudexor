---
"@claudexor/workspace": patch
"@claudexor/cli": patch
---

Keep a workspace at daemon start when it is not certain that nobody needs it. Since 6.11.0 the crash cleanup looks at every workspace in the store, and three uncertain answers let it delete one:

- The process that owns it is alive, but its start time is not known (Windows, or a Linux without `ps`), and the clock was set forward after the workspace was made. Such a workspace is judged by how fresh its files are, as before 6.11.0.
- The daemon's data folder was moved or copied, so the record of an interrupted run names its old place. Its edits stay on disk and the log names them; continuing such a run is not possible yet.
- The session of an interrupted run could not be read.
