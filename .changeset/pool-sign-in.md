---
"@claudexor/cli": patch
"@claudexor/orchestrator": patch
"@claudexor/harness-agy": patch
"@claudexor/harness-grok": patch
---

When one account reaches its limit and another needs sign-in, Claudexor now names the login and keeps the known quota reset. Model calls in Auto return `auth_required` when every eligible account is confirmed signed out. Empty or disabled pools still return `credential_pool_exhausted`. A 100% weekly reserve stays visible without promising a reset.
