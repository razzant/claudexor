---
"@claudexor/control-api": patch
"@claudexor/core": patch
"@claudexor/orchestrator": patch
"@claudexor/schema": patch
"@claudexor/workspace": patch
---

Keep the files a run saves through the Browser after its workspace is cleaned up: PDFs, screenshots and finished downloads, in Git and directory runs, including runs that work directly in the project folder and runs that change nothing else. They are copied before the run's checks, which could rewrite or delete them. The delivered attempt's files, with those that earlier attempts saved in the same workspace, are in the run's own file list, `GET /v2/runs/:id/artifacts` (in the macOS app, Artifacts in the Evidence tab), and `GET /v2/runs/:id/artifacts/<path>` returns each of them whole as a download. A run that continues another one lists the files it saved or changed itself; the earlier ones stay with the run that saved them. Page snapshots and console logs that the Browser writes by itself are left out.

The limits stay at 16 MiB per file and 32 MiB per attempt. The run summary reports the files that the delivered attempt did not save, or, when no attempt is delivered, those of every attempt. When a file could not be copied, Claudexor keeps the original, and the summary says where it is, whether cleanup after a crash could still remove it and whether the file has changed since. Kept in the project folder, it stays there until you remove it, and reverting the run does not touch it.

A directory run no longer lists the empty `.claudexor-artifacts` folder made by Claudexor as a change. In a Git project that ignores that folder, capturing the changes of a run with the Browser no longer fails. On Windows, in a project that is a subfolder of its repository, and where that folder already existed under another letter case, a run's Browser files no longer end up in its patch or directory result.
