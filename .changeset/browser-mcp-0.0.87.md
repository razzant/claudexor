---
"@claudexor/core": patch
---

Bump @playwright/mcp to 0.0.87 with its pinned Playwright runtime. From 0.0.87 the Browser MCP registers its browser for the Playwright dashboard and other local Playwright clients only when sharing is explicitly enabled (`--bind`, `browser.bind` or `PLAYWRIGHT_MCP_BIND`). Claudexor passes no bind option, so by default a run's browser is no longer discoverable or attachable by other local Playwright clients. Sharing still turns on if the browser child's environment enables binding via `PLAYWRIGHT_MCP_BIND` or points `PLAYWRIGHT_MCP_CONFIG` at a config with `browser.bind`. The browser-page-retrieval recording is re-recorded against the new pin (the 0.0.86 recording stays as the compatibility comparison) and covers the numbered snapshot revisions (`### Snapshot r1`) that 0.0.87 writes after the Page section.
