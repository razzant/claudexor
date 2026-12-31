---
"@claudexor/workspace": patch
---

If Git cannot identify a project's object format, cleanup now reports an error and skips that project's Git object store. Previously, a failed check could make cleanup read a SHA-256 pack as SHA-1 and delete saved results that were still in use.
