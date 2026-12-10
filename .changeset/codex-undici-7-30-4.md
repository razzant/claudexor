---
"@claudexor/harness-codex": patch
---

The Codex adapter now depends on `undici` 7.30.4 instead of 7.30.2, addressing GHSA-h5rf-4xrf-76mc in the npm dependency. Request tracking still uses the dispatcher selected by Node's native `fetch`. Updating the npm package does not update the caller's Node runtime.
