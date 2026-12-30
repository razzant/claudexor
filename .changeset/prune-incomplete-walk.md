---
"@claudexor/workspace": patch
---

Pruning the project object store no longer risks deleting objects it still holds when Git cannot read one during its walk. If the walk reports an object missing that the store holds, or the store cannot be read to tell, the prune yields, removes no object, and tries again on a later pass.
