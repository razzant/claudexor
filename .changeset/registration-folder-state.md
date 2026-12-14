---
"@claudexor/schema": patch
"@claudexor/daemon": patch
"@claudexor/control-api": patch
"@claudexor/cli": patch
---

`GET /v2/projects/:id/registration` accepts the explicit opt-in `folderState=include`. A present registration then also answers `rootFolder`, and `candidateFolder` when a candidate is named: `directory`, `missing`, `not_directory` or `unknown`. `missing` needs affirmative evidence (the path is absent and its nearest existing parent resolves to a directory); a dangling or looping link, a permission or I/O error is `unknown`, also when the path spells its separators twice: each parent is read without its final separators, so a link is never followed through one. `missing` is not proof of deletion: a folder on a volume or mount that is absent now reads `missing` while the remaining parent is a directory. The facts describe the disk now: they never change `candidateMatch`, never answer an unbound or absent request and are never read by release. Requests without the parameter keep their exact answer and service call. The route now checks every service answer against its request and refuses a mismatch as `500 invalid_service_response`. Older runtimes reject the parameter with `400`; `GET /v2/operations` lists it where it is supported.
