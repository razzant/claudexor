---
"@claudexor/harness-codex": patch
"@claudexor/schema": patch
"@claudexor/cli": patch
---

An explicit Codex `processingPreference: ultrafast` on a request that names its model now takes the selected account's advertised and permitted ordinary Fast (`fast`/`priority`) when Ultrafast is unavailable, and ordinary service only when neither is. Account rotation and retry apply the same order to each account's own catalog. The paid policy is unchanged: without paid processing, Fast is chosen only where a verified ChatGPT subscription includes it. Omission, an exact native `serviceTier`, Fast and Economy keep their behavior. A response reporting a lower tier than the one sent is recorded as the observed tier; Claudexor does not repeat that generation. Thanks to @LeoTechPro (#807).
