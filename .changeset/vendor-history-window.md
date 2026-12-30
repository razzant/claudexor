---
"claudexor": patch
---

Old conversations of Claude Code and Antigravity no longer pile up in the engine's account folders, and fewer of Codex's do. Once a conversation has been idle for the run window (`retention.runs_max_age_days`, 30 days by default) the retention pass deletes it, unless a chat has it or a run that is unfinished or younger than the window does. A finished run past the window keeps its answer, its result and its journal; whoever continues it gets a new conversation that is told from that record. Antigravity conversations also stay for as long as their run is kept, because Antigravity cannot say that one is missing. They go through Antigravity's own command, which needs its CLI 1.5.19 or newer, together with the working folder that command leaves behind; an older CLI keeps everything and the receipt says so. Logins, settings and memory stay, and so do conversations in the person's own Claude Code and Antigravity folders, which the engine never touches.
