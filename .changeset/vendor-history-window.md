---
"claudexor": patch
---

Old conversations of Claude Code and Antigravity no longer pile up in the engine's account folders. Both now follow the rule Codex already had: once a conversation has been idle for the run window (`retention.runs_max_age_days`, 30 days by default) and no kept run or thread names it, the retention pass deletes it. Antigravity conversations go through Antigravity's own command, which needs its CLI 1.5.19 or newer, together with the working folder that command leaves behind; an older CLI keeps everything and the receipt says so. Logins, settings and memory stay, and so do conversations in the person's own Claude Code and Antigravity folders, which the engine never touches.
