---
"@claudexor/cli": patch
"@claudexor/control-api": patch
"@claudexor/daemon": patch
"@claudexor/workspace": minor
---

The hourly retention pass reads the files of kept runs on the store's maintenance worker instead of the request thread. On an install with 41,000 kept runs the pass held that thread for most of 4 to 19 minutes an hour to delete tens of runs. The request thread still decides, and it still reads a run again, completely, in the turn that deletes it.
