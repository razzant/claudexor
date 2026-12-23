---
"@claudexor/cli": patch
"@claudexor/daemon": minor
---

Accepting a model request and storing its answer no longer create, write, link or remove upload files on the request thread. One such call on a stalled disk used to hold every request; on 23 December one `open` held them for 15 seconds. An upload has no file until its PUT, finalize links on the thread pool and answers only a completed publication, and the daemon's own result is written before any row names it, with two commits fewer. `ResourceStorePort.finalize`, `importUpload` and `publishModel` now return promises.
