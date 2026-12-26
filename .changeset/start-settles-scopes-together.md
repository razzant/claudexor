---
"@claudexor/core": patch
"@claudexor/cli": patch
---

The daemon starts accepting work sooner after a life that left many unfinished process
scopes: their check is one shared read of the processes instead of one per run. And a
daemon that could not read its own identity when it started asks again, so the scopes
it left unsettled are checked again while it runs instead of piling up for the next start.
