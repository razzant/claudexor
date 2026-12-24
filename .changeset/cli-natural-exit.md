---
"@claudexor/cli": patch
---

A finished command now ends naturally on macOS and Linux, as it already did on Windows. Forcing the exit could leave Node waiting for a background compile after printing the complete answer (nodejs/node#64274). The CLI still drains both streams and tries to force an exit if a handle keeps the event loop open for another second. During this final flush, a reader that has already closed does not change the command's exit code, and any other write error turns success into exit 1. Write errors while the command is still running are handled as before.
