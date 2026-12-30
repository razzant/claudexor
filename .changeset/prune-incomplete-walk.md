---
"@claudexor/workspace": patch
---

Cleanup of the project object store now checks each saved tree. If Git skips a stored object or reports a read error, cleanup waits for the next pass. A bad pack index header, size or checksum stops the pass before it deletes any objects.
