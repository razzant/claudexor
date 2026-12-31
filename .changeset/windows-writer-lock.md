---
"@claudexor/daemon": patch
---

On Windows, a running daemon now holds a system lock on its data root. After a crash, another daemon can recover a missing or damaged owner record created under this lock without a reboot. Unmarked legacy records still require the previous checks.
