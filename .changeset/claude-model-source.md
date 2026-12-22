---
"@claudexor/cli": patch
"@claudexor/control-api": patch
"@claudexor/core": patch
"@claudexor/daemon": patch
"@claudexor/harness-claude": patch
"@claudexor/harness-codex": patch
"@claudexor/orchestrator": patch
"@claudexor/schema": patch
---

Add an opt-in Claude Code source for local applications that manage their own conversation and tools. Check Anthropic's terms for your use before setting `CLAUDEXOR_CLAUDE_MODEL_SOURCE=on` on your private daemon. All authenticated clients of that daemon can then use the source. It requires your own managed claude.ai sign-in.

A model step launches the user's own Claude Code once. That CLI may retry, resume or correct an answer inside the launch, and doing so can use extra quota. Usage is the CLI's total for the launch, and Claudexor reports the repeats the CLI discloses. A text reply that was cut and resumed returns `incomplete` without a message, and structured replies come only from the CLI's native structured-output carrier. Inline images are supported; PDFs, other files and remote URLs are refused. Plan for resending the whole history at every step. Subscription usage and cache hits have not been measured.

The source's catalog is a physical read of the CLI's model picker with its observed time, quota refusals carry the window's reset and model scope, and `captureFailureEvidence` returns the launch's output. Route and schema descriptions now name the Claude Code launch as the one exception to a single provider generation.
