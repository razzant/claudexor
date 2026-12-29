---
"@claudexor/workspace": patch
"@claudexor/orchestrator": patch
"@claudexor/delivery": patch
---

A run no longer leaves copies of your uncommitted files in your repository's Git database. Before and after every turn that works directly in your project, and for every isolated copy of a project with uncommitted changes, Claudexor saves the state of the whole tree, untracked videos, archives and database copies included. Those snapshots went into your own `.git` as commits that no branch or tag names, and nothing ever removed them, so a repository with little history could grow by gigabytes.

They now go into Claudexor's own object store for the project. An unchanged file is stored once however many runs follow, and is deleted with the last run that saw it, by the ordinary run retention. Capture, the diff and Revert work as before, also after `git gc --prune=now` in your repository, and Revert writes nothing into your repository's database either.

Two cases still write such a snapshot into your repository. Applying or adopting a result while your tree has uncommitted changes saves that state there. So does a run whose snapshot the store cannot take, for example when it is on another disk without enough room.

What earlier versions left behind stays there: Claudexor deletes nothing in your repository. To free the space yourself, run `git gc --prune=now` in it while no Claudexor run is working there. That removes every object nothing in the repository refers to, so also a stash you dropped by mistake, and what a clone made from it with `git clone --shared` may still use.
