---
"@claudexor/schema": minor
"@claudexor/control-api": minor
"@claudexor/harness-claude": minor
"@claudexor/orchestrator": patch
"@claudexor/review": patch
"@claudexor/cli": patch
---

Detect and withhold hidden Claude Code CLI `refusal_retry` recoveries on raw model calls (returning a settled, non-retryable `content_refusal` without penalizing accounts or leaking synthetic `StructuredOutput`), emit typed `provider_refused` (`source: "claude_stdout"`) on delegated Claude Code terminal content refusals, negotiate `X-Claudexor-Failure-Codes: 4` (including macOS `ClaudexorKit`) with v1–v3 backward-compatible projection, and veto reviewer retries and solo fallback resends on `provider_refused`.
