---
"@claudexor/core": patch
"@claudexor/cli": patch
---

Accept work sooner after a life that left many unfinished process checks behind. The daemon used to repeat those checks one by one before it accepted anything; now one look at the processes settles all the runs that left nothing running, and only the others are checked on their own. A daemon that could not read its own identity at a busy start also used to leave all of them for the next one: it now asks again, and once it knows, repeats them while it runs.
