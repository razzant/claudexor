---
"@claudexor/harness-claude": patch
---

Claude Code model calls now distinguish a connection failure from a missing API response when the CLI reports either without an HTTP status. The result keeps any reported usage and marks the failure as `transport_unknown`. Claudexor does not retry the call.
