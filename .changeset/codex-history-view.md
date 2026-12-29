---
"claudexor": patch
---

The engine now forgets expired conversations in Codex's history index as well. Codex keeps the text of every conversation a second time in `thread_history_1.sqlite` and never takes one out, so it stayed there after the conversations themselves had expired: on a busy installation 43 GB in 22 accounts, about five sixths of it for conversations that no longer exist. The retention pass now removes the rows of conversations whose files are gone and gives the space back piece by piece, also while Codex is running; on a busy machine a large backlog can take a day or more. Conversations that still exist keep their history and their place in the index. `claudexor gc` counts the returned bytes in what it freed.
