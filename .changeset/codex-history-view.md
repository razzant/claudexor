---
"claudexor": patch
---

The engine now removes Codex's outgrown history index from its account folders. Codex keeps an index of every conversation in `thread_history_1.sqlite` and never takes one out, so after the conversations themselves had expired their text stayed there: on a busy installation 43 GB in 22 accounts, five sixths of it for conversations that no longer exist. Once most conversations in the index are gone and no Codex process has it open, the retention pass deletes the file, and Codex builds it again from the conversations that remain. Resuming a conversation keeps its full history; the first resume afterwards takes a few seconds longer. `claudexor gc` lists the file among what it deleted.
