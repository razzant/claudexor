---
"@claudexor/control-api": patch
---

`GET /v2/runs/:id` accepts an opt-in `patchReferenceOnly=true`: a patch primary output then keeps its `kind`, `path` and `bytes` with `text: null`, while answers (with any opted-in earlier text) and other outputs are unchanged. Without the parameter, or with `false`, the response is the same as before. The macOS app reads a run's patch only when Changes is opened: below a response as a short quick look, or in full in the workspace. Opening a run in the workspace reads its reference-only detail once. A hidden workspace, passive thread navigation or the whole-thread view without opening a run requests neither detail nor patch. Evidence reads a patch file only when its row is pressed. Head and Delegate hydration still read run detail automatically; an older engine that ignores the parameter may embed its bounded inline patch there, which the app accepts and discards.
