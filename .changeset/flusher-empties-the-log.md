---
"@claudexor/daemon": patch
---

The engine store restarts its write-ahead log about once per 4,000 frames instead of up to several times a second. Each restart makes a commit on the request thread wait for a full device flush. The flusher now checkpoints only a log that has reached that length and does so after it has answered the pass; the writer's own checkpoint is a backstop at 16,000 frames.
