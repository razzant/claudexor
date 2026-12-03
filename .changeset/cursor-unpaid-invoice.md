---
"@claudexor/harness-cursor": patch
"@claudexor/daemon": patch
---

Treat Cursor's explicit unpaid-invoice refusal as a temporary account-wide
billing block without a claimed reset. End the refused operation without an automatic retry.
Further requests respect the existing
recheck interval, including pins. Invoice mentions in other errors do not
establish a billing block.
