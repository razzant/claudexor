---
"claudexor": patch
---

The working copy of an interrupted run no longer stays on disk forever when nothing was done in it. The copy is kept so that the run can be continued in it; once it is older than the run window (`retention.runs_max_age_days`, 30 days by default), the retention pass now releases it if it holds no change, no new file and no commit or stash of its own. If the project folder or its Git repository is gone, a rename, a copy or a deletion that was only staged in the copy cannot be seen and does not keep it. The copy's home folder goes with it unexamined: notes a run wrote there and, for some tools, their conversation. A copy with work in it still stays until it is continued, applied or discarded. The run itself then follows the ordinary retention rules; while it is there it can still be continued, and the next run starts from the project itself. `claudexor gc` reports the released copies and counts the old ones that stay, and `gc --dry-run` lists them first.
