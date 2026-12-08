---
"@claudexor/control-api": patch
"@claudexor/cli": patch
"@claudexor/daemon": patch
"@claudexor/workspace": patch
---

Keep anchors only in the namespace whose registration changed or whose delivery
is unsettled, so the other namespaces' unnamed due anchors retire in the same
pass; claim a reused Git-pair anchor before its I/O, and publish it again once its
objects are kept if a prune removed it meanwhile; and let running work whose run directory is not bound yet stop vetoing
native-home cleanup; an unrecognized command state still holds it.
