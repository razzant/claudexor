---
"@claudexor/control-api": patch
"@claudexor/cli": patch
"@claudexor/daemon": patch
---

Keep anchors only in the namespace whose registration changed or whose delivery
is unsettled, so the other namespaces' due anchors retire in the same pass, and
let running work whose run directory is not bound yet stop vetoing native-home
cleanup; an unrecognized command state still holds it.
