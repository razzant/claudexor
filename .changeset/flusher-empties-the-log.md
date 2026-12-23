---
"@claudexor/daemon": patch
---

The store's flusher checkpoints the write-ahead log once it holds 4,000 frames, after it has answered the pass, instead of every 200 ms. Emptying a short log made the next commit on the request thread restart it and sync a new header, on macOS with a full device flush, up to several times a second. The writer's own checkpoint is a backstop at 16,000 frames.
