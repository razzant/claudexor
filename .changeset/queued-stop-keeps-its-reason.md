---
"@claudexor/daemon": patch
---

Stopping a thread turn that still waits in the queue now records the reason on the turn, in the same commit that cancels its job. Such a turn used to stay blank: it read as still starting, could not be retried, and kept its thread from being retired. It now says that it was stopped before the run started, and it can be retried unless its job held a deadline. A Retry stopped in the queue keeps the refusal it was for. Turns that an older engine left blank are not changed. `CommandStorePort.update` takes the refusal as an optional fourth argument.
