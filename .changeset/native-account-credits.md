---
"@claudexor/budget": minor
"@claudexor/cli": minor
"@claudexor/config": minor
"@claudexor/control-api": minor
"@claudexor/daemon": minor
"@claudexor/delivery": minor
"@claudexor/harness-codex": minor
"@claudexor/orchestrator": minor
"@claudexor/schema": minor
---

Allow eligible Codex text requests to continue on purchased credits after included usage runs out. The grant is off by default and tied to the requesting app, login profile and verified payer. It covers that app's background work until revoked. Auto tries suitable subscriptions for the same model first, then approved credits for that model, then the configured model fallback. A pinned login never rotates, and credit approval neither buys credits nor authorizes an API key. Claude Code shows where to manage extra usage without enabling it from Claudexor. A recorded credit admission does not establish how much the provider charged.

If a raw model create response is lost, use the read-only `POST /v2/model-operations/lookup` with the original request identity to recover a retained operation without starting another generation. A missing receipt is not permission to resend.

A run's dollar limit does not cap provider credits. If Plan or Council fails because the charge cannot be verified, its text remains readable, with no option to implement that result as a plan.

When a run fails or is stopped, Apply now points to its diagnostics and any retained output.
