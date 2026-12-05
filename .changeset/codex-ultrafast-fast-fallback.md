---
"@claudexor/harness-codex": patch
"@claudexor/orchestrator": patch
"@claudexor/schema": patch
"@claudexor/cli": patch
---

An explicit Codex `processingPreference: ultrafast` for a named model now takes the selected account's advertised and permitted ordinary Fast (`fast`/`priority`) when Ultrafast is unavailable, and ordinary service only when neither is. This applies when the request is prepared from that account's catalog, as for HTTP model calls and native sessions on a registered sign-in account; account rotation and retry apply the same order to each account's own catalog. A native session that names no model keeps its previous behavior, and preparation without an account catalog (an API key, or a native run with no registered account) still uses Standard, even when a later catalog lists Fast. The paid policy is unchanged: without paid processing, Fast is chosen only where a verified ChatGPT subscription includes it. Omission, an exact native `serviceTier`, Fast and Economy keep their behavior. A response reporting a lower tier than the one sent is recorded as the observed tier; Claudexor does not repeat that generation. Thanks to @LeoTechPro (#807).
