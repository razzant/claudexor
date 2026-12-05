---
"@claudexor/harness-codex": patch
---

Expose a recognized error class in `problem.context.diagnosticVendorType` when an unknown, non-empty `code` hides the `type` in generic Codex diagnostics. For example, a 429 with an unknown code and type `usage_limit_reached` reports that type while the generic problem stays `rate_limited` and retryable. The new key never selects an account, tariff or retry. The existing content-refusal rule for failed inference still ends the request when the provider marks it explicitly. Unrecognized strings remain private.
