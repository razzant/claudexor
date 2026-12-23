---
"@claudexor/daemon": patch
---

A proved storage barrier resumes the requests that wait for it before it clears finished obligations and collects files. Both used to run first, on the request thread, between a model request and its dispatch.
