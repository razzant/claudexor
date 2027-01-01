---
"@claudexor/cli": patch
"@claudexor/daemon": patch
---

On Windows, a running daemon holds an exclusive empty SQLite lock on its data root across daemon generations, blocking a second writer while still allowing CLI attachment to a live answering endpoint. After an unclean exit, `daemon start` and standalone CLI autostart can recover a canonically tagged slot with damaged regular `owner.json` bytes or unavailable process birth once an existing lock is exclusively free under a valid barrier, and concurrent autostarts wait while a winning writer holds the lock before publishing its slot. Passive discovery, `rotate-token`, `status`, unaccepted `stop` and external ownership remain fail-closed, and accepted operator `Stop` passively confirms exit from lock release or lease absence without granting signal authority from a tag.
