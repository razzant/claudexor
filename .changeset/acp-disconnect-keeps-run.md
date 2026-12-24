---
"@claudexor/acp-server": patch
"@claudexor/cli": patch
---

An ACP client that disconnects during a prompt now leaves the run to the daemon on every platform. Previously, a broken connection could send an unintended cancellation. Explicit `session/cancel`, `session/close` and prompt cancellation requests still ask the daemon to stop the run, now even before it has answered the turn or when that answer is lost. If the client leaves right after such a request, the bridge stays for up to 35 seconds to pass it on. If time runs out, it stops polling and reports an error. If a client leaves or cancels before its turn is sent, no further upload step and no turn follow; attachments already finalized can remain in the daemon. A turn that ended before it had a run reports `_meta.claudexor.runId` as `null`. A turn that ends while the run's event stream stays open no longer crashes the ACP server.
