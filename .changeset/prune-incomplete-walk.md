---
"@claudexor/workspace": patch
---

Cleanup of the project object store now checks the contents of each saved tree. If Git skips a stored object or reports a read error, cleanup waits for the next pass. An invalid pack index header or size stops the pass before it deletes any objects.
