---
"@claudexor/util": patch
"@claudexor/workspace": patch
"@claudexor/cli": patch
---

Accept new work sooner after a restart that interrupted runs. The daemon used to delete the workspaces of those runs one by one before it accepted anything: with 21 of them on a busy machine that took more than three minutes. It still decides before it accepts work which workspaces are leftovers and which hold somebody's edits, and now deletes the leftovers afterwards. A stop in the middle ends the deletion at once, and the next start finishes it.

A deletion that a crash or a stop cut off half way is no longer taken for an interrupted run whose edits deleted files, so its remains are neither offered for continuation nor kept forever.
