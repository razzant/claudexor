---
"@claudexor/control-api": patch
---

Reuse a bounded index for repeated downloads from the same directory result. The control API still checks the current manifest on each lookup and verifies the file before sending it.
