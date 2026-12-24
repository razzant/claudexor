---
"@claudexor/cli": patch
---

On Windows, an Update that converts a product-made npm copy of Claude, Codex or Copilot now retries for up to 15 seconds, instead of two, when Windows refuses to move that copy aside (#672). This gives the refusal more time to clear within the same Update, without running the vendor installer again. The last attempt comes shortly before the wait ends, so a refusal that clears at the very end can still need another Update. If no attempt succeeds, conversion removes nothing, as before.
