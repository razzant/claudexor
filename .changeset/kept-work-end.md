---
"claudexor": patch
---

The working copy of an interrupted run no longer stays on disk forever when nothing was done in it. The copy is kept so that the run can be continued in it; once it is older than the run window (`retention.runs_max_age_days`, 30 days by default), the retention pass now releases it if it holds no change, no new file and no commit of its own. A copy with work in it still stays until it is continued, applied or discarded. A run whose copy was released can still be continued while its record exists: the next run starts from the project itself. `claudexor gc` reports the released copies, and `gc --dry-run` lists them first.
