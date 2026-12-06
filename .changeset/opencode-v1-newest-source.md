---
"@claudexor/harness-opencode": patch
---

OpenCode's newest-version check now reads the published OpenCode 1 pointer (`opencode-ai` on the npm registry) that the vendor's own 1.x installer consults first, instead of GitHub's Latest release, which is now 2.x. Inventory and the release freshness gate therefore compare against the newest 1.x again. It is one HTTPS metadata read: nothing is installed through npm, and the pointer can briefly lead the platform downloads, so Update may still land on an earlier 1.x. The release-notes link opens the vendor's release list rather than the 2.x Latest page. OpenCode stays on 1.x (#668); installation, Update and the Windows limitation are unchanged.
