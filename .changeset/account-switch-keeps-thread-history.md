---
"@claudexor/schema": patch
"@claudexor/orchestrator": patch
"@claudexor/daemon": patch
"@claudexor/control-api": patch
"@claudexor/mcp-server": patch
"@claudexor/cli": patch
---

Keep a thread's conversation when another account takes over a message before any work has started.

When an Agent or Ask message ended on a refused login, a spent usage window or an early failure and the next account took it over, that account opened a new session without the earlier messages. Nothing showed this, and the messages after it went on without them too. The new session is now told the whole thread before it answers, and the turn shows the switch. This makes no extra model call: in a long thread the oldest messages come from a saved summary or as one line each.

The account that was left keeps its place in the thread. Going back to it tells it the message it did not answer and the answer the other account gave. If the account that took over later needs a packet to go on after an interruption, that packet carries the prompt it was given, with the thread in it.

If a message cannot be given the earlier ones, on the same account or on another, it is still answered, and the CLI and the app now say that earlier messages could not be passed to the model. The run log keeps the reason, and the next message is told them again: the thread does not go on as if that session had them. An API client gets this as `continuity.degraded` on the turn when it sends `X-Claudexor-Continuity-Degraded: 1`; without that header the turn looks as it did before, whatever other headers the client sends.

Runs outside a thread send the next account the same prompt as before.
