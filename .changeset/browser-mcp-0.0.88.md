---
"@claudexor/core": patch
---

Update the bundled @playwright/mcp to 0.0.88. Playwright now checks where a symbolic link points before saving a screenshot, PDF or other file to a path the agent requested, even when the target file does not exist yet. Browser network history now lists up to 1,000 requests per tab. When a new page loads, up to 200 earlier entries remain available with `all: true`.
