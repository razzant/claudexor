---
"@claudexor/delivery": patch
"@claudexor/daemon": patch
"@claudexor/cli": patch
---

Start the daemon without rereading its history. On an install with 183,000 stored events and 98,000 commands, startup read every event twice to find about 2,000 quota and setup rows, read 59,000 commands to look for turns that never started, and ran Git in each of about 2,000 project folders before it accepted work. The first two reads now go through their index, and the crash cleanup walks Claudexor's own workspace folders instead of the projects. It therefore also finds what a command-line run left in a project the daemon never saw. Final verification always uses a private clone, so nothing leaves a branch in your repository, and the cleanup no longer deletes any branch there: one left by a crash of an engine older than 3.1.2 stays until you delete it.
