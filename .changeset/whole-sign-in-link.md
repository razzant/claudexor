---
"@claudexor/cli": patch
---

The login worker now retries sign-in link updates when Windows briefly blocks file replacement. The previous link stays in place until the update succeeds.
