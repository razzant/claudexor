---
"@claudexor/cli": patch
"@claudexor/daemon": patch
---

On Windows, a running daemon holds an exclusive empty SQLite lock on its data root across daemon generations, blocking a second writer while still allowing CLI attachment to a live answering endpoint. After a crash, `daemon start` and CLI autostart can attempt acquisition when an existing lock is free and a tagged slot is unambiguous, re-verifying under the lock without weakening passive discovery or `rotate-token`, while accepted operator `Stop` passively awaits lock release or lease absence without granting signal authority from a tag.
