---
"@claudexor/harness-cursor": patch
"@claudexor/daemon": patch
"@claudexor/orchestrator": patch
"@claudexor/cli": patch
---

Treat Cursor's explicit unpaid-invoice refusal as a temporary account-wide
billing block without a claimed reset. End the refused operation without an automatic retry.
Further requests respect the existing
recheck interval, including pins. Invoice mentions in other errors do not
establish a billing block. A failed Ask, Plan, Scan or Agent run refused this
way points to the invoice instead of the harness install; when other attempts
failed for another reason, their own guidance follows the billing step without a
blanket retry. Other vendor billing refusals do not claim an unpaid invoice.
Readiness labels the hold as a profile recheck after a prior invoice refusal, not
a debt of whoever is signed in now. A login change keeps a recorded hold until its
recheck; a late invoice holds only while the profile's registration is unchanged.
