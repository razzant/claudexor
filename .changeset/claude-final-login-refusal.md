---
"@claudexor/core": patch
"@claudexor/harness-claude": patch
"@claudexor/orchestrator": patch
"@claudexor/review": patch
"@claudexor/schema": patch
---

Stop retrying a Claude account whose login was refused, and stop blaming a login that was not the cause.

When Claude ends with HTTP 401, even after an overload in the same attempt, Agent and Ask no longer retry on that account. A pinned run ends asking you to sign in again, and an unpinned one moves to the next eligible account only if no work has started. Work that has started stops there instead of resuming on the refused login, and neither the fallback model nor another Agent repair round sends the task again. A reviewer whose login is refused ends without a retry and counts as insufficient evidence; it never changes accounts.

Accounts lists that login as needing a sign-in. New runs skip it, and a run pinned to it stops before starting, until you sign in, a newer authenticated usage read clears it, or up to six hours pass.

A 401 that Claude was only retrying, before it went on working or ended for another reason such as HTTP 500, keeps the usual retries, continues started work on the same account and does not hold that account. A failure on the next account no longer advises signing in to the previous one. An Agent that had changed files before the refusal now advises signing in, and an organization's denial after a rate limit no longer reads as a spent quota window. Agent and Ask retries again honor the vendor's delay up to the configured maximum, even when the process then exits with an error.
