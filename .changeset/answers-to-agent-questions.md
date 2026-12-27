---
"@claudexor/schema": patch
"@claudexor/util": patch
"@claudexor/event-log": patch
"@claudexor/daemon": patch
"@claudexor/orchestrator": patch
"@claudexor/control-api": patch
"@claudexor/cli": patch
"@claudexor/harness-claude": patch
"@claudexor/harness-codex": patch
"@claudexor/harness-fake": patch
---

Keep replies to clarifying questions when another session continues the conversation.

Previously only the session that asked knew what you answered. A new session now gets the question and your reply when you change accounts or harnesses, continue a stopped run, or let another attempt take over. A resumed session also gets replies it may have missed. Permission decisions stay with the original action.

The CLI and Mac history show when Claudexor accepted an answer and warn if it discarded the reply. The answer endpoint's `delivered` confirms acceptance by Claudexor. A separate native receipt confirms delivery to the agent. The handover distinguishes an explicit decline or Stop from an unknown reply, and names other attempts that asked questions even when the winning attempt asked none. Long exchanges point to the full run log. Earlier versions saved only answer counts.

A `native_resume` with `packetTurns: 0` can include missed replies without adding a turn. A question already included in a replacement attempt's prompt may appear again on its next resume.

For API clients, `interaction.requested` marks ordinary questions with `clarification`. Their `interaction.answered` and `interaction.answer_discarded` events include `answers` in the run log. A failed journal write can produce a discard with reason `journal_failed`. An explicit empty answer set or Stop closes the question with `interaction.withdrawn` and reason `declined` or `run_cancelled` respectively.
