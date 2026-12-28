---
"@claudexor/core": patch
---

Fix sign-in failing before the browser opens when Node.js reports a negative inode for the harness executable, as can happen on NFS.
