---
"@claudexor/workspace": patch
---

Pruning the project object store no longer risks deleting objects it still holds when Git cannot read one during its walk. If the walk reports an object missing that the store actually holds, the prune yields and deletes nothing, and tries again on the next pass.
