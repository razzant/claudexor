---
"@claudexor/core": patch
"@claudexor/harness-agy": patch
"@claudexor/orchestrator": patch
"@claudexor/review": patch
---

Fix Antigravity reporting partial text as a successful answer when an approval request ends a headless turn (#818). Claudexor can resume the same confirmed conversation up to twice, with the original access and a note to finish the permitted work and identify what was refused. If the conversation or its policy cannot be confirmed, the caller receives a typed refusal and the partial text. A tool refusal returned to the model during a turn that genuinely finishes does not invalidate its answer.

Each continuation checks cancellation and the selected model's quota before sending. An unfinished review draft stays in the transcript but cannot stand in for a verdict. On a confirmed resume, usage for earlier turns is not billed again; where only a cumulative total is known it is recorded as such.
