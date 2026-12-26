---
"@claudexor/core": patch
"@claudexor/cli": patch
---

Accept work sooner after a life that left many unfinished process checks behind. The daemon used to repeat those checks one by one before it accepted anything; now one look at the processes settles all the runs that left nothing running, and only the others are checked on their own. Such checks also no longer pile up: a daemon that could not read its own identity at a busy start asks again, and then repeats them while it runs.
