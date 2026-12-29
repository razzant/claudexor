---
"@claudexor/workspace": patch
"@claudexor/orchestrator": patch
"@claudexor/delivery": patch
"@claudexor/schema": patch
---

A run no longer leaves copies of your uncommitted files in your repository's Git database. Before and after a turn that works directly in your project, and for an isolated copy of a project with uncommitted changes, Claudexor saves the state of the whole tree, untracked videos, archives and database copies included. Those snapshots went into your own `.git` as commits that no branch or tag names. Git removes such commits only when it collects garbage, which it starts by the number of objects and not by their size, so a repository with little history could grow by gigabytes.

They now go into Claudexor's own object store for the project, on the disk that holds Claudexor's data. An unchanged file is stored once however many runs follow, and is deleted with the last run that saw it, by the ordinary run retention. Capture, the diff and Revert work as before, also after you collect garbage in your repository. The snapshot ids in a run's result (`preTurnSha`, `postTurnSha`) name commits of that store when the tree had uncommitted changes; your repository does not know them.

Some things are still written into your repository: a result you apply or adopt together with the uncommitted state it lands on, the state a thread's branch names, a raw patch a model proposed, and the snapshots of a turn in your project when the store could not be opened, for example because it is on another disk without enough room.

What earlier versions left behind stays there: Claudexor deletes nothing in your repository. To free the space, run `git gc` in it. Git then removes what nothing in the repository refers to once it is two weeks old. If you ever made a copy of the repository with `git clone --shared`, that copy may still use such files, and the repository does not know about it.
