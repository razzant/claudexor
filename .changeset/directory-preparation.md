---
"@claudexor/cli": patch
"@claudexor/control-api": patch
"@claudexor/event-log": patch
"@claudexor/orchestrator": patch
"@claudexor/util": patch
"@claudexor/workspace": patch
---

Long directory copies report progress and cleanup in the run timeline and CLI `follow`. Preparation skips flushing temporary working files. Saved inputs and results keep their existing flushes. Stop takes precedence if a write fails at the same time. When a journal batch contains only best-effort messages and all bytes were written, a close error goes to active barriers only.
