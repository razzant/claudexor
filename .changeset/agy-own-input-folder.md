---
"@claudexor/harness-agy": patch
"@claudexor/orchestrator": patch
---

Antigravity can now open long tasks on managed subscriptions that drop wildcard permissions on macOS and Linux (`workspace_write` requires agy 1.5.22 or newer). Claudexor rejects answers when a requested task file stays unread, a reported file refusal leaves a part unread, or a failed directory read leaves all parts unread.
