---
"@claudexor/cli": patch
"@claudexor/harness-codex": patch
"@claudexor/orchestrator": patch
---

Stop further Codex account picks and catalog reads after a proven DNS failure
of the shared catalog endpoint. Keep the retryable `catalog_unavailable`
reason and any already established account causes, including a locally confirmed
missing login. Already-read fallbacks retain their order, live recheck and probe reservation. Account-specific failures keep their existing
failover.
