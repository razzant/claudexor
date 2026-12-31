---
"@claudexor/cli": patch
"@claudexor/orchestrator": patch
"@claudexor/harness-agy": patch
"@claudexor/harness-grok": patch
---

When one account reaches its limit and another needs sign-in, Claudexor now names the login and keeps the known quota reset. When nobody is signed in, model calls return `auth_required` instead of `credential_pool_exhausted`. A 100% weekly reserve stays visible without promising a reset.
