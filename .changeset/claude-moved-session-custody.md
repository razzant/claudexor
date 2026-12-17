---
"@claudexor/cli": patch
"@claudexor/core": patch
"@claudexor/daemon": patch
"@claudexor/harness-claude": patch
"@claudexor/orchestrator": patch
"@claudexor/schema": patch
"@claudexor/workspace": patch
---

Keep Claude session transfers reversible and recover interrupted moves without overwriting either account's work. When enabled, an engine-selected subscription move uses the native CLI's advertised account-switch consent and records the actual launch.

Keep the original holder and its reset time if the target cannot continue. Move to another ready account only after a definite quota refusal before work and verified restoration. A finished target answer stays delivered if custody still needs recovery.
