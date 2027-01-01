# @claudexor/workspace

## 6.13.0

### Patch Changes

- eb55a4d: Antigravity can open long tasks on managed subscriptions that drop wildcard permissions on macOS and Linux (`workspace_write` requires agy 1.5.22 or newer). When `workspace_write` copies only `allow`, a revoked or unverifiable profile rule stops launch.

  Claudexor rejects answers when a requested input file stays unread, a reported file refusal leaves a part unread, or a failed directory read leaves all parts unread. Agent stops to avoid repeating actions. Explicit native Continue includes the full work order and undelivered follow-ups. If a continuation crashes before its first continuity receipt, the next native Continue may omit the original task.

- 23eda09: Cleanup of the project object store now checks each saved tree. If Git skips a stored object or reports a read error, cleanup waits for the next pass. A bad pack index header, size or checksum stops the pass before it deletes any objects.
- 1af9193: If Git cannot identify a project's object format, cleanup now reports an error and skips that project's Git object store. Previously, a failed check could make cleanup read a SHA-256 pack as SHA-1 and delete saved results that were still in use.
- 25ce410: On Windows, Claudexor now runs commands inside native Job objects and refuses to launch them if Job setup fails. When leftover background processes are force-stopped after a command exits during a run or workspace preparation, timelines, CLI text output, and text `claudexor inspect` warn that files may be partial (not projected in `--json`, MCP, or ACP while wire schemas stay unchanged). Pending cleanup in one project no longer blocks provably disjoint projects or continuing a provably disjoint project's saved edits on the same boot, and daemon startup automatically archives proven previous-boot tickets. This does not make interrupted file writes atomic or provide a full process census.
- Updated dependencies [0c8fbc5]
- Updated dependencies [5037739]
- Updated dependencies [25ce410]
  - @claudexor/core@6.13.0
  - @claudexor/schema@6.13.0
  - @claudexor/event-log@6.13.0
  - @claudexor/util@6.13.0

## 6.12.1

### Patch Changes

- d879e42: When the daemon's event loop is delayed, its log now shows how much CPU time the main thread used and which measured SQLite, file and process calls took the most time. Command cleanup is broken down by phase. The new labels contain no file paths, command arguments or SQL text.
- 8e6c610: Long directory copies report progress and cleanup in the run timeline and CLI `follow`. Preparation skips flushing temporary working files. Saved inputs and results keep their existing flushes. Stop takes precedence if a write fails at the same time. When a journal batch contains only best-effort messages and all bytes were written, a close error goes to active barriers only.
- 30cd893: A run no longer leaves copies of your uncommitted files in your repository's Git database. Before and after a turn that works directly in your project, and for an isolated copy of a project with uncommitted changes, Claudexor saves the state of the whole tree, untracked videos, archives and database copies included. Those snapshots went into your own `.git` as commits that no branch or tag names. Git removes such commits only when it collects garbage, which it starts by the number of objects and not by their size, so a repository with little history could grow by gigabytes.

  They now go into Claudexor's own object store for the project, on the disk that holds Claudexor's data. An unchanged file is stored once however many runs follow, and is deleted with the last run that saw it, by the ordinary run retention. Capture, the diff and Revert work as before, also after you collect garbage in your repository. The snapshot ids in a run's result (`preTurnSha`, `postTurnSha`) name commits of that store when the tree had uncommitted changes; your repository does not know them.

  Some things are still written into your repository: a result you apply or adopt together with the uncommitted state it lands on, the state a thread's branch names, a raw patch a model proposed, and the snapshots of a turn in your project when the store could not be opened, for example because it is on another disk without enough room.

  What earlier versions left behind stays there: Claudexor deletes nothing in your repository. To free the space, run `git gc` in it. Git then removes what nothing in the repository refers to once it is two weeks old. If you ever made a copy of the repository with `git clone --shared`, that copy may still use such files, and the repository does not know about it.

- Updated dependencies [d20be77]
- Updated dependencies [d879e42]
- Updated dependencies [8e6c610]
- Updated dependencies [30cd893]
- Updated dependencies [fbfa755]
  - @claudexor/util@6.12.1
  - @claudexor/core@6.12.1
  - @claudexor/event-log@6.12.1
  - @claudexor/schema@6.12.1

## 6.12.0

### Patch Changes

- 4acf867: Keep the answer when you return to a session that started a turn another session finished.

  For example, if a fallback model answers on a different account, the first account now receives that exchange when you switch back. This also covers handoffs between harnesses, repairs, Council drafts and best-of candidates. Only the session that delivered the selected result advances its checkpoint after a successful run. An Agent turn that delivers only file changes counts.

  Cancelled, interrupted and failed runs never advance the checkpoint. If the CLI opens a different session before work starts, for example in Plan, Claudexor can retire the rejected session and its checkpoint. The next fresh session receives the prior conversation in a packet.

  When an older checkpoint credits the wrong session, Claudexor includes that turn again if the saved run identifies the conflict. Missing evidence and gaps before the checkpoint can still leave older answers out.

  A new session refused before work starts no longer replaces the thread's session. Parallel candidates on one harness use separate sessions. If Claudexor cannot link a run to the thread, it stops before asking a model for an answer.

  For TypeScript callers, `onSessionObserved` now gets the session directory as argument five instead of the previous account. `onLaneLeft` was removed. Use `onSessionAnswered` to record completion. Both `RunInput` callbacks should return `void` or `boolean`. Returning `false` declines the write. If you collect session IDs in an array, use a block body such as `(_, id) => { ids.push(id) }` to avoid returning the array length.

- 56d2e00: Keep the files a run saves through the Browser after its workspace is cleaned up: PDFs, screenshots and finished downloads, in Git and directory runs, including runs that work directly in the project folder and runs that change nothing else. They are copied before the run's checks, which could rewrite or delete them. The delivered attempt's files, with those that earlier attempts saved in the same workspace, are in the run's own file list, `GET /v2/runs/:id/artifacts` (in the macOS app, Artifacts in the Evidence tab), and `GET /v2/runs/:id/artifacts/<path>` returns each of them whole as a download. A run that continues another one lists the files it saved or changed itself; the earlier ones stay with the run that saved them. Page snapshots and console logs that the Browser writes by itself are left out.

  The limits stay at 16 MiB per file and 32 MiB per attempt. The run summary reports the files that the delivered attempt did not save, or, when no attempt is delivered, those of every attempt. When a file could not be copied, Claudexor keeps the original, and the summary says where it is, whether cleanup after a crash could still remove it and whether the file has changed since. Kept in the project folder, it stays there until you remove it, and reverting the run does not touch it.

  A directory run no longer lists the empty `.claudexor-artifacts` folder made by Claudexor as a change. In a Git project that ignores that folder, capturing the changes of a run with the Browser no longer fails. On Windows, in a project that is a subfolder of its repository, and where that folder already existed under another letter case, a run's Browser files no longer end up in its patch or directory result.

- 146fe7a: Keep a workspace at daemon start when it is not certain that nobody needs it. Since 6.11.0 the crash cleanup looks at every workspace in the store, and three uncertain answers let it delete one:

  - The recorded process number is live, even when the start time differs or is unavailable. Clock jumps and changes in time zone can no longer age out a live workspace. A recycled process number can keep the workspace and scoped home until a later startup sees the process gone. A new workspace cannot reclaim the same run and attempt IDs while the old directory exists.
  - The daemon's data folder was moved or copied, so the record of an interrupted run names its old place. Its workspace stays on disk and the log names it. The daemon cannot continue such a run, and it does not delete the workspace later either: remove it yourself once nobody needs it.
  - The session of an interrupted run could not be read, and the run left no edits.

- c784ed5: Before another agent gets a folder, look for processes an earlier run left in it. After a crash the next daemon ends the processes of the interrupted runs, but on a busy machine it may run out of time. Such a run could then be continued, its thread could get the next message, or separate work could start in the same folder while the old agent was still changing files there.

  Claudexor now checks the folder again first and ends what is left. If it finds a process of the earlier run and cannot confirm that it stopped, it starts nothing and names the process and the run (`workspace_still_in_use`); Retry checks again, and work with a deadline can be sent again. If the check proves nothing, or cannot tell in time whether an earlier run worked in this folder, work starts. Observers see the warning in the new run's timeline and events, in `claudexor follow` and on the macOS turn card when its events are loaded. A terminal result alone can omit it. The executor gets no prompt about it. A start can wait for the check for at most five seconds, and only while a run from before the restart is still on record. If the project's default access changes between read-only and writing while a start is being prepared, that start is refused as well and can be repeated (`access_default_changed`): the agent could get another folder than the one that was checked.

  This works on macOS and Linux. On Windows the daemon cannot look through processes, so nothing changes there. On Linux, a process that ended with all its threads and was never collected by its parent no longer counts as a running one, neither here nor when a run's leftovers are ended.

  Settling what an earlier daemon's runs left also got more careful, at the daemon's start and in this check. Claudexor records on disk each process it finds there before it signals it, so one that answers by changing its environment or its process group is still known to the next attempt, also after another crash. While that write fails, such a process gets no signal and stays unresolved. Where `ps` is missing or tells no start times, a confirmed member can be signalled by kernel identity without a recorded table birth. Runs of the current daemon are ended as before, whether or not that file can be written. And for every run, `ps` failing with an error no longer passes for the end of a process.

- b0edac1: Accept new work sooner after a restart that interrupted runs. The daemon used to delete the workspaces of those runs one by one before it accepted anything: with 21 of them on a busy machine that took more than three minutes. It still decides before it accepts work which workspaces are leftovers and which hold somebody's edits, and clears what a leftover put into your project. The leftover's own files are now deleted afterwards.

  Stopping the daemon ends that deletion at once, and the next start finishes it. A deletion cut off half way during startup is no longer taken for an interrupted run whose edits deleted files.

- Updated dependencies [4edfe5c]
- Updated dependencies [56d2e00]
- Updated dependencies [12d51e6]
- Updated dependencies [4b8a2b9]
- Updated dependencies [64e21cd]
- Updated dependencies [0dd3e00]
- Updated dependencies [cef6452]
- Updated dependencies [2cf73ea]
- Updated dependencies [c784ed5]
- Updated dependencies [404af49]
- Updated dependencies [b0edac1]
- Updated dependencies [2054366]
- Updated dependencies [11c2346]
- Updated dependencies [b6f2de3]
  - @claudexor/schema@6.12.0
  - @claudexor/util@6.12.0
  - @claudexor/event-log@6.12.0
  - @claudexor/core@6.12.0

## 6.11.0

### Patch Changes

- e9b86b2: Fix Antigravity running shell commands in the previous, possibly deleted, folder after Continue or a thread turn moved the work to another one (#839). The CLI binds a conversation to the folder it was created in, so Claudexor now records that folder and resumes the conversation only there; a link put in its place later is another folder, whichever harness continues the work. Anywhere else, or when the folder was never recorded, it starts a new conversation from the recorded work and says why; the account and model are chosen as for any other run.

  After Continue, a new session that continues work which was, or may have been, done in another folder is told which folder to work in and, when known, where that work's saved patch is. This holds for every harness and also when a fallback model or another account takes over; neither its notice nor its evidence index calls the workspace unchanged.

  Threads keep their earlier work in more cases. Turns after a project was relinked still get the earlier answers, unfinished output and plan while those runs are retained. A run sent to the daemon socket with only a thread ID gets the conversation and records how it continued. Council, Deep Scan and best-of participants no longer share one history file: each reads its own, with the turns its session missed or, when it starts a new one, the whole conversation. In a long thread the saved summary of the oldest turns is reused only for exactly the turns it was made from, so a new session is not given one that leaves out the beginning. An earlier turn that stopped without any text names its event log, where any commands it ran are.

  Antigravity conversations saved before this version are handed over this way once, and a long thread's saved summary is made anew when next needed. Resuming in the same folder works as before.

- d1d9134: Start the daemon without rereading its history. On an install with 183,000 stored events and 98,000 commands, startup walked every event twice to find about 2,000 quota and setup rows, read 59,000 commands to look for turns that never started, and ran Git in each of about 2,000 project folders before it accepted work. Quota and setup rows now come through their index, unstarted turns are looked up from the turns, and the crash cleanup walks Claudexor's own workspace folders instead of the projects.

  The cleanup now also finds workspaces whose project the history no longer names. A live run whose start time was recorded in another shell language or time zone is no longer taken for a dead one while its files are less than a day old. In return, an interrupted run whose process number another program took without a restart of the machine can be continued only after a daemon start a day later. One workspace that cannot be read or repaired no longer stops the cleanup of the others. A workspace is kept, and named in the log, when its record does not say which folder it belongs to (an engine older than 5.1.0, or a crash before the record was written), when an in-place run's project folder is missing (one-shot runs excepted), and when Git cannot tell whether an interrupted run left edits, for example because the project's disk is not connected.

  The cleanup no longer searches your repositories for leftover `claudexor/` branches. One can remain from an engine older than 3.1.2, or from a crash while an old text patch was being verified.

- Updated dependencies [e9b86b2]
- Updated dependencies
- Updated dependencies
- Updated dependencies [7e983eb]
  - @claudexor/schema@6.11.0
  - @claudexor/core@6.11.0
  - @claudexor/event-log@6.11.0
  - @claudexor/util@6.11.0

## 6.10.0

### Minor Changes

- 5514062: The hourly retention pass reads the files of kept runs on the store's maintenance worker instead of the request thread. On an install with 41,000 kept runs a recorded pass took 19 minutes and held that thread for most of them, to delete tens of runs. The request thread still decides, and it still reads a run again, completely, in the turn that deletes it.

### Patch Changes

- Updated dependencies [d014b6c]
  - @claudexor/util@6.10.0
  - @claudexor/core@6.10.0
  - @claudexor/event-log@6.10.0
  - @claudexor/schema@6.10.0

## 6.9.0

### Patch Changes

- 905cdd8: Keep Claude session transfers reversible and recover interrupted moves without overwriting either account's work. When enabled, an engine-selected subscription move uses the native CLI's advertised account-switch consent and records the actual launch.

  Keep the original holder and its reset time if the target cannot continue. Move to another ready account only after a definite quota refusal before work and verified restoration. A finished target answer stays delivered if custody still needs recovery.

- Updated dependencies [3dcc31c]
- Updated dependencies
- Updated dependencies [905cdd8]
- Updated dependencies [4b540c4]
  - @claudexor/core@6.9.0
  - @claudexor/schema@6.9.0
  - @claudexor/event-log@6.9.0
  - @claudexor/util@6.9.0

## 6.8.0

### Patch Changes

- 2922c1d: Keep anchors only in the namespace whose registration changed or whose delivery
  is unsettled, so the other namespaces' unnamed due anchors retire in the same
  pass; claim a reused Git-pair anchor before its I/O, and publish it again once its
  objects are kept if a prune removed it meanwhile; and let running work whose run directory is not bound yet stop vetoing
  native-home cleanup; an unrecognized command state still holds it.
- Updated dependencies [44f57cf]
- Updated dependencies [c03da54]
- Updated dependencies [3018581]
- Updated dependencies [d0609aa]
- Updated dependencies [598ec41]
- Updated dependencies [598ec41]
- Updated dependencies [04a4ad7]
- Updated dependencies
- Updated dependencies [c761f44]
- Updated dependencies [4aec497]
- Updated dependencies [598ec41]
  - @claudexor/schema@6.8.0
  - @claudexor/core@6.8.0
  - @claudexor/event-log@6.8.0
  - @claudexor/util@6.8.0

## 6.7.0

### Patch Changes

- @claudexor/core@6.7.0
- @claudexor/event-log@6.7.0
- @claudexor/schema@6.7.0
- @claudexor/util@6.7.0

## 6.6.5

### Patch Changes

- Updated dependencies [230baf4]
- Updated dependencies [d85defd]
  - @claudexor/schema@6.6.5
  - @claudexor/core@6.6.5
  - @claudexor/event-log@6.6.5
  - @claudexor/util@6.6.5

## 6.6.4

### Patch Changes

- 2ce6d58: Let Control API callers request strict model routing on a run or thread turn. The run receipt separates the original choice, the deciding adapter handoff and its reported model; ordinary fallback remains available and names what it replaced, even without an explicit primary, apart from a race winner and from a vendor-reported mismatch. A model override the catalog cannot prove different stays unproven but visible. Inspect retains recorded fallback even offline. Ordinary and fallback runs show the receipt in macOS Details; older daemon responses do not credit an earlier model for the final answer. Restricted-access labels describe the recorded mechanism without claiming operating-system enforcement.

  Enriched HTTP route receipts require `X-Claudexor-Route-Receipt: 1`; MCP run results and thread history use `includeRouteReceipt: true` (CLI history: `--include-route-receipt`). The default responses retain their released shapes. Runs recorded before this release name the reported model only when the record proves which try answered; otherwise it is unknown. Continue pins an older run’s model only when its records tie that report to the last try; otherwise it keeps the inherited request or default. History turns from older daemons keep their request and final harness. macOS shows the submitted and reported labels without treating a spelling difference as a model substitution.

- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies
- Updated dependencies [2ce6d58]
- Updated dependencies [1345ad7]
- Updated dependencies [9eb0dde]
- Updated dependencies [37b41a7]
  - @claudexor/core@6.6.4
  - @claudexor/schema@6.6.4
  - @claudexor/event-log@6.6.4
  - @claudexor/util@6.6.4

## 6.6.3

### Patch Changes

- 5e911e1: `claudexor follow` and `claudexor_run_wait` report when the engine starts cleaning up a run slot's temporary environment (a candidate attempt, or the synthesis/convergence slot — the bracket id names the released envelope's slot, never an adapter attempt history row); a retained environment emits no start line. The line is the engine's own dated fact about the cleanup's start — not a completion claim, and not a promise of what a Stop would now do: the Stop and final-result boundaries keep their previous behaviour. It is a best-effort journal row delivered as recorded, so a client may briefly keep seeing the prior state (on an in-place run with browser artifacts, the synchronous artifact-ownership removal precedes the frame) and no delay is guaranteed. The cleanup algorithm and terminal timing are unchanged.
  - @claudexor/core@6.6.3
  - @claudexor/event-log@6.6.3
  - @claudexor/schema@6.6.3
  - @claudexor/util@6.6.3

## 6.6.2

### Patch Changes

- @claudexor/core@6.6.2
- @claudexor/event-log@6.6.2
- @claudexor/schema@6.6.2
- @claudexor/util@6.6.2

## 6.6.1

### Patch Changes

- @claudexor/core@6.6.1
- @claudexor/event-log@6.6.1
- @claudexor/schema@6.6.1
- @claudexor/util@6.6.1

## 6.6.0

### Patch Changes

- e72f2fe: Directory runs keep a large sparse file (a VM disk image, for example) sparse when the source reports its holes and the destination filesystem keeps them, and store its bytes once per run where hard links are available (#783).

  - A copy of a sparse source skips its all-zero 4 KiB blocks; an allocated file is written in full. Only engine-owned immutable blobs are cloned, where the runtime can (a Linux reflink); macOS has no clone in Node, APFS fills gaps up to about 16 MiB, and on Windows/NTFS the copy is not marked sparse.
  - Within one run each digest is stored once and linked into every attempt, the run's final files and review evidence. Writable copies (attempt and review trees, verification and Apply targets) still write the bytes, and without hard links each stored name is its own copy.
  - From 1 MiB a copy starts only when free space at that moment covers the file's full length plus 64 MiB; this is an observation, not a reservation, so concurrent copies can still run out of room (typed, partial file removed). Unknown free space refuses copies of 64 MiB or more. Lack of room is `capture_space_insufficient` with the system's code (`ENOSPC`, `EDQUOT`), except in the reviewer workspace's Git baseline, which fails as a Git error.
  - Retiring run and review trees counts allocated bytes as reclaimable where the block count is evidence (POSIX; on Windows a zero count for a non-empty file counts its length); anchors and object-store files keep their logical length.
  - A files result whose final verification copy lacked room still blocks like failed checks (its cause is not kept on the decision): the advice is now to free the room first, then accept the risk and apply, which rebuilds and rechecks the copy, or to re-run; failed checks of a files result with no distinguishable cause also offer a re-run; with the risk accepted the run's view reads `verify_pending`. Git results keep their advice. A refused publication beside a review, check or budget block states that block first and offers the kept files instead of an apply.
  - Apply answers lack of room with `refusal.code: space_insufficient`, the path it stopped at, `appliedPaths` (completed writes) and `treeMutated`; `apply/check` writes nothing and answers only the typed refusal of its verification copy. A verification copy without room is unproven (`applied_cleanly: null`), never a conflict, and an accepted risk does not authorize it. `accept_clean_patch`, `claudexor apply` and the macOS app state Apply's facts in prose (the typed receipt is Apply's); `claudexor apply --dry-run` states the check's refusal or the cause the daemon gave.
  - Apply journals its receipt before the delivery state and audit, so a failure to record the state (`delivery_state_unavailable`, which still states the delivery's writes, refusal and detail) no longer replaces the receipt; a same-key replay answers it and records the state without writing a file or auditing again. The state counts an earlier automatic delivery of the same manifest and paths the target already holds, so completing a partial delivery reads applied; a refusal that wrote nothing marks nothing. A run whose result could not be published reads applied only when its saved automatic receipt covers the whole manifest. An accepted risk on a files result is shown by every run view.
  - A refused publication fails only a clean success; another cause (executor, review, verification, a report that needs input or is incomplete) keeps leading the failure record and the returned summary, with the refusal and the kept copy after it. When only the journal after a written ready event fails, the files it names stay.
  - One verification check reads each blob once for integrity and again to build its copy; an in-process review links its evidence through the run's index, while a standalone review verifies every blob.

- Updated dependencies [4f4a28c]
- Updated dependencies [e72f2fe]
  - @claudexor/schema@6.6.0
  - @claudexor/event-log@6.6.0
  - @claudexor/core@6.6.0
  - @claudexor/util@6.6.0

## 6.5.0

### Patch Changes

- Updated dependencies [69e2a62]
  - @claudexor/core@6.5.0
  - @claudexor/event-log@6.5.0
  - @claudexor/schema@6.5.0
  - @claudexor/util@6.5.0

## 6.4.2

### Patch Changes

- @claudexor/core@6.4.2
- @claudexor/event-log@6.4.2
- @claudexor/schema@6.4.2
- @claudexor/util@6.4.2

## 6.4.1

### Patch Changes

- @claudexor/core@6.4.1
- @claudexor/event-log@6.4.1
- @claudexor/schema@6.4.1
- @claudexor/util@6.4.1

## 6.4.0

### Patch Changes

- 9e4b854: In a sparse checkout, a run's new regular file outside the sparse-checkout patterns (a new test beside a checked-out `src/`, #734) is no longer refused by Git's `add -A` and so is captured by both the candidate capture and the dirty snapshot, from its current bytes whether or not it is staged. An addition already staged in the user's index is read from that index relative to the capture base (read-only) and stays captured even when a working `.gitignore` rule that arrived after staging now matches it; an ignored file the user never staged is still left out. Omitted `.gitignore` files still decide what is ignored, as in the user's checkout, omitted tracked files are not recorded as deleted, and the user's index and sparse-checkout patterns are not written. A new file that cannot be read still refuses the capture, and so does a new file whose name is not valid UTF-8 (refused rather than guessed or omitted); a Git without `sparse-checkout check-rules` (before 2.41) keeps Git's refusal.
- Updated dependencies [178706b]
- Updated dependencies [f536929]
- Updated dependencies [7a45ec2]
- Updated dependencies [5dc3b73]
  - @claudexor/schema@6.4.0
  - @claudexor/event-log@6.4.0
  - @claudexor/core@6.4.0
  - @claudexor/util@6.4.0

## 6.3.0

### Patch Changes

- Updated dependencies [c475738]
- Updated dependencies [095300e]
- Updated dependencies [cdcd850]
  - @claudexor/core@6.3.0
  - @claudexor/schema@6.3.0
  - @claudexor/util@6.3.0
  - @claudexor/event-log@6.3.0

## 6.2.0

### Patch Changes

- d90d662: A Stop accepted while a run is still preparing its workspace, before any model
  dispatch, now reaches that preparation (#694). The Git, raw-record seeding and
  directory steps that build the envelope or an isolated thread's worktree take
  the stop; their child processes belong to the run's process scope, or to a
  short scope a thread turn opens before its first Git step when its worktree must
  be made, so background hook and filter processes end with it (also after a
  successful preparation). Such a Git step never starts the user's fsmonitor
  daemon. The attempt's reserved budget lease is released without inventing an
  unknown cost and it completes as cancelled. When the end of a stopped Git step
  cannot be proven (a process it started may still run), the attempt's completion
  and the run's cancelled terminal disclose `termination_unconfirmed`, in the
  shape a harness's completion already uses, and the worktree, base or object
  staging it was making is kept rather than removed or reused until a later read
  shows that nothing of it runs (on macOS and Linux; Windows below): Retry, the
  next turn, purge, Apply, read-only runs and file reads refuse such a thread
  worktree with what is held, as a retryable 409 that an idempotent Apply replay
  repeats; the next turn that changes files, or a purge, releases it. The store's
  ordinary prune reads a held staging's scope with the daemon's recorded members. A
  thread's preparation is recorded before its first Git step, so a stop during
  the project's initialization or the base snapshot is held the same way, and
  what existed before it is never removed. An initialization step that Git's
  60-second bound cut with its end unproven is reported as partial
  initialization with that termination, as a stopped one is. A completed thread worktree whose
  preparation left a process alive is held the same way and then handed over as
  made; a ready worktree the thread does not name yet (its hand-over was cut by a
  stop or a crash) is recorded by the next turn that gets it. An isolated thread
  worktree is made only once its preparation scope is durably recorded: when
  `run-scopes.json` cannot be written, that turn is refused before any process
  starts (ordinary runs still degrade to in-process custody). On macOS and Linux
  an isolated candidate base whose preparation failed or was stopped inside a run
  is removed after the run's scope settled, by the same read, so never from under
  a filter's process that left its Git's group; one still held when its run ends
  is released by the next daemon start; an envelope whose owner record cannot be
  read is kept, not collected. When everything a preparation started has provably ended
  but its record or files cannot be removed, the turn, and then Apply, read-only
  runs and file reads of that worktree, are refused as
  `preparation_cleanup_failed` (retryable once the fault is cleared) instead of
  `termination_unconfirmed`. `harness.started` marks entry into the execution path.

  Raw-record seeding for candidates and synthesis stays inside preparation, before
  handover, so an unconfirmed transfer keeps its base under the same release owner.
  A watchdog failure without caller Stop remains failed, with the existing
  unknown-cost settlement; it does not become an uncharged cancellation. Its
  completion keeps the step's facts; the existing preparation carrier supplies
  the terminal's unconfirmed termination and paths still present. CLI and timeline
  warnings keep each event's held paths as historical observations, preserve the
  outcome reason and point to current inspection and release. An empty terminal
  held list does not erase earlier unconfirmed termination or prove that a base
  is still retained.

  Thread cleanup records the original repository before mutation and follows its
  repaired worktree pointer after a move. It preserves that authority for retries
  and purge before removing the pointer; missing or replaced authority refuses
  cleanup rather than deleting a replacement repository's branch. A branch that
  moved from the preparation's recorded tip stays. A late observed direct exit
  updates its PID or POSIX group hold; a hold's timestamp never substitutes for
  that exit, and other membership uncertainty still blocks release.

  Failed Git status refuses envelope preparation instead of treating empty stdout
  as clean. Apply and Revert retain their structured result and cleanup when
  diagnostic before/after status is unavailable; that observation remains unknown.
  A continuation packet keeps unread HEAD and dirty-file counts unknown,
  without dropping the packet or calling the tree unborn. Natural pipe close
  clears the capture drain timer; delayed group settlement cannot invent truncation,
  and an already truncated capture stays truncated.

  The schema package exports `ControlHeldPreparations`,
  `ControlPreparationReleaseRequest` and `ControlPreparationReleaseReceipt` for
  `GET /v2/maintenance/preparations` and
  `POST /v2/maintenance/preparations/release`. Release requires an
  `Idempotency-Key`, the inspected record's digest and
  `confirm_processes_ended: true`.

  Windows keeps its existing tree-only limit. Stop during the baseline probe
  starts no Git child; a user-lock step already running finishes before Stop. No
  `taskkill` names the direct child's pid once its exit was seen. There is no process-group probe
  and no process census. A direct exit with naturally closed pipes remains a
  confirmed stop with `not_provable` tree-only proof and releases under that limit. A genuinely unconfirmed
  stop (`output_held` or `direct_child_alive`), or a crash, leaves its resources held (`release_requires: operator_confirmation`), never released by
  age, Retry, purge or a restart without a release basis. Ordinary cleanup and
  successful handover persist their generation-bound basis before removal, so a
  filesystem fault can be retried under the same platform limit. A new hold or
  live child overrides it; `complete` alone or absent `held` is not permission.
  A platform-limit cleanup fault stays held without claiming machine proof;
  failed handover-record removal is `preparation_cleanup_failed`.
  `claudexor gc preparations` lists what is held under the daemon's
  known roots (a purged thread's leftover record included) with a fresh read, and
  `claudexor gc release-preparation <selector> --digest <sha256> --confirm-ended`
  releases one selected resource after fresh checks. Inspection and receipts name
  `saved_cleanup` when this generation may continue its recorded ordinary cleanup
  or handover. Neither that basis nor operator confirmation is machine proof.
  New confirmation is recorded only when proof and a saved basis cannot already
  permit release; `confirmed_at` retains an earlier confirmation when present. The release
  runs as one durable daemon operation whose receipt (the record's generation, its stop, the
  outcome) stays; repeating its `--idempotency-key` reads that receipt back. A
  measured scope member, a queued or running turn of the thread, a live
  creator, a current child awaiting its actual exit, an unreadable recorded writer
  identity, a writer pid born during preparation and a link below the runtime root
  still refuse. If a legacy PID-only writer is the sole hold, an unknown birth read
  may still allow operator confirmation, including after Restart; it never proves
  that the writer ended. Root-discovery failures disclose missing inspection coverage.
  A thread record is read as its release reads it: one that names another tree,
  such as one written while the config root was spelled differently (through a
  link or in another letter case), is listed as unreadable and refused; start the
  daemon with the original spelling to release it. The run's stop stays `termination_unconfirmed`;
  its costs and dispatch facts are unchanged.

- Updated dependencies [42d1eb7]
- Updated dependencies [7f01267]
- Updated dependencies [d90d662]
- Updated dependencies [101e1a1]
  - @claudexor/schema@6.2.0
  - @claudexor/core@6.2.0
  - @claudexor/event-log@6.2.0
  - @claudexor/util@6.2.0

## 6.1.2

### Patch Changes

- a20bc45: The daemon no longer stops answering while running lanes write their event
  files. Every harness event used to be written to the run's `events.jsonl`, and
  to the attempt and reviewer journals, on the daemon's main thread, so on a slow
  or busy disk each write held every control request, event stream and other lane
  until the disk answered. These writes now go to the disk in the background, in
  order and one write at a time per file, and a lane whose harness produces events
  faster than the disk takes them slows down to the disk's pace while the rest of
  the daemon keeps serving; that wait does not count as the harness being silent
  for `runtime.harness_inactivity_timeout_ms`, and each one starts the window
  again, so a harness whose status output alone keeps filling the journal is not
  cut off by it. Creating and removing a lane's workspace, removing a read-only
  lane's scratch home, keeping an unfinished run's workspace for a later
  continuation, writing a run's final answer, patch, facts and summary (the run
  telemetry file is still written on the main thread, under its own label) and the
  Git watchdog's progress check no longer wait on the disk either, and a spawned
  process's identity is read once instead of twice. A final file being replaced is
  never seen half written.

  A run's progress lines reach `events.jsonl` and live streams a moment after the
  harness produced them, never out of order. The lines a run waits for (its
  creation, a question to you, a live message) and its final event are on disk
  before the run goes on. If a line the run wrote cannot be written by the time it
  finishes, fails or is cancelled, the run's final event still lands and names the
  failure ("Run events did not reach the journal"); a line that fails while that
  final event is already being prepared is missing and not named. A control audit,
  a live message or a run's own diagnostic line is never refused for another line's
  failure, and never hides it. If
  the daemon process crashes, the last progress lines of a run can be missing from
  its event file. The daemon status's `worstSync` list can now name six more
  sections, the work that still runs on the main thread:
  `process.identity_capture`, `run.telemetry_write`, `metrics.harness_write`,
  `file.write_text`, `file.capture_write` and `daemon.log_line`.

- Updated dependencies [e4cd2e5]
- Updated dependencies [c3a2d33]
- Updated dependencies [a20bc45]
  - @claudexor/core@6.1.2
  - @claudexor/schema@6.1.2
  - @claudexor/util@6.1.2
  - @claudexor/event-log@6.1.2

## 6.1.1

### Patch Changes

- @claudexor/core@6.1.1
- @claudexor/event-log@6.1.1
- @claudexor/schema@6.1.1
- @claudexor/util@6.1.1

## 6.1.0

### Patch Changes

- Run preparation no longer creates a `CLAUDE.md` in a durable project root
  (CONCEPT-CHANGE INV-113). Before, a write run, including a convergence attempt, on
  a project with `AGENTS.md` and no `CLAUDE.md` wrote a thin `@AGENTS.md` bridge
  there, and wrote it again after the user deleted it. The compatibility bridge
  is now created only inside a disposable Git envelope. A `CLAUDE.md` already in
  the project, including one an earlier version generated, is never removed or
  rewritten, and new runs emit no `project.claude_bridge.created` event.

  Patch capture still keeps a pristine envelope bridge out of the result only when
  Claudexor created it in that envelope and its bytes still equal what that
  envelope's writer emitted. The persisted created-this-run marker now records which
  generated bytes were written; a marker from before this change means the earlier
  bytes. A candidate that edits the bridge, including a rewrite to the other
  version's exact bytes, is captured as real work.

  A historical `project.claude_bridge.created` event still replays, and the CLI now
  labels it as a file creation whose reading is not confirmed. Documentation no
  longer promises that every route reads the same instructions or that deleting the
  generated file stops bridging.

- Updated dependencies [b789380]
- Updated dependencies [577e275]
- Updated dependencies
  - @claudexor/schema@6.1.0
  - @claudexor/core@6.1.0
  - @claudexor/util@6.1.0
  - @claudexor/event-log@6.1.0

## 6.0.0

### Patch Changes

- a20492c: A file a Raw API patch created is no longer lost when a Git ignore rule matches
  it (#594). The paths an accepted raw patch wrote stay in the candidate: the next
  round's tree, the run's result, Apply and Revert carry them by exact path while
  each is still a file, also after a fresh workspace manager, a `continueFrom`
  successor that adopts the kept envelope, or orphan recovery. Other ignored files,
  a gate's output or a native round's, stay out as before, also when a later patch
  makes the ignore rules match them, and so does a file inside an ignored nested
  repository. The record lives in per-worktree refs of the envelope's own
  repository and is written before the patch's first byte lands; a record that
  cannot be written or read refuses the patch, or the capture, instead of dropping
  the file. Git before 2.43 cannot tell a failed record lookup from a missing one
  and reads it as no record. A persistent thread's Raw API turns keep such files
  between turns, before any Apply; a candidate that was rejected or did not win
  changes neither the thread's files nor its record.
- Updated dependencies [80ca9ee]
- Updated dependencies [f4f8caf]
- Updated dependencies [f4f8caf]
- Updated dependencies [b9e88de]
- Updated dependencies [7be23bd]
- Updated dependencies [163b570]
  - @claudexor/schema@6.0.0
  - @claudexor/core@6.0.0
  - @claudexor/util@6.0.0
  - @claudexor/event-log@6.0.0

## 5.1.0

### Patch Changes

- Sweep orphan lane homes in unregistered runtime namespaces, including the final lane after an ephemeral thread is purged, while protecting live, archived and quarantined owners.
- b9f57d9: Continuation packets and D-16d checkpoints no longer drop a run's own recorded output because the carried answer, report or prompt contains its words (#568). Only the carried final itself is left out, with its keyed fragments and exact adjacent repeats; other attempts, earlier tries and earlier turns keep their messages whatever their text. `final/retained-output.md` groups keyed text by its speech key and keeps each native turn's final separate. In a Claude `text_runs_joined` response, the one deferred frame of a run of text blocks names the keys it joins (`payload.joined_speech_keys`) and becomes their single block when its words are exactly theirs; otherwise every block stays as recorded. Limits: a represented try without a typed final is still left out whole, since its joined narration is the answer; more evidence now competes for the bounded evidence section, whose cut stays marked; when the represented try is unknown nothing is left out, so the answer can appear twice; the earlier carried-text argument and option are still accepted and ignored.
- 780ec76: An isolated run no longer starts in an incomplete copy of a partial or sparse clone (#501). When the base commit has files whose content the repository never fetched (a blobless clone's older commit, or files a sparse checkout of one left out), Git's checkout of the private copy reported each file and still succeeded, so the run began with those files missing and its result could read as deleting them. The run now fails in its workspace phase before anything starts, naming the files and the two ways forward: make that content present (a complete clone, or `git sparse-checkout disable` in a sparse checkout), or run in place in that folder (`--in-place`, or an in-place thread). Claudexor fetches nothing, and the folder's files, index and refs stay as they were. A delivery's fresh verify applies the same rule, so it can no longer report a result as checked on such an incomplete copy. Partial and sparse clones whose files are all present keep working as before. A shallow partial clone that Git itself cannot copy (a sparse checkout of a shallow blobless clone, or a deeper shallow blobless clone whose older commits' content was never fetched) used to fail with Git's report of an unreadable object and "possible repository corruption"; its refusal now keeps Git's full report first and adds, as an observation that does not prove the cause, the base commit's files the source lacks, or how many objects its branches and tags reach, with the same two ways forward. Other clone failures keep Git's report alone. An envelope refused this way never started, so it is removed by the call that created it rather than left behind for the daemon's lifetime; if that removal fails, the refusal stands and its message says what was left.
- 6bce7ce: Convergence rounds now work on a Raw API route (#551). Each round is produced and applied against the exact candidate the earlier round left, including new files and a native round's work, while the run keeps one delivery base, so the final result from that base holds every round. A packet's file contents are now read from the tree the packet names, so a file that changes while the packet is prepared is never sent under the identity of another version; a file whose line endings Git converts on checkout is sent as the tree stores it, the form its patch applies to, and a file that is not UTF-8 text is left out, or refused if mandatory, instead of being sent with replaced bytes. A refused patch was recorded as a crashed process; it is now the attempt's typed failure with the received usage kept. A patch the model can correct reaches the next round through the ordinary revise prompt, and an impossible state, isolation or digest failure ends the run without a retry. Such a refused round applied nothing, so it never counts as a repeat of the earlier result: after an accepted round, an unapplicable or incomplete patch is followed by the correcting round instead of ending the run as `stuck_no_progress`. The correction spends one of the run's rounds, so `--attempts` and every other existing limit still bound it, the same refusal twice is a repeated failure, and the same accepted result twice against a failing gate still stops as `stuck_no_progress`.
- 780ec76: A result delivered into a shallow clone (`git clone --depth …`) is now verified like one delivered into a full clone (#501). The fresh verify clone reads the target's objects through `git clone --shared`, which Git silently ignores for a shallow source. A shallow target that was dirty, or whose HEAD had moved since the run, was therefore refused: apply failed with `isolated clone checkout failed: … unable to read tree`, or reported the missing composed tree as a result that does not apply, and a commit onto a dirty shallow target showed that clone error in place of its usual dirty-tree refusal. Claudexor now lists the target's object directory itself when Git did not, for a run's isolated envelope as well, so these deliveries verify, run their gates and then apply, commit or refuse as on a full clone. Nothing else about delivery changes; no network access or object copy is added. A linked worktree of a shallow repository, which Git copies locally without its shallow boundary, now gives a copy carrying that repository's own boundary, so `git log`, blame or `fsck` in a run's envelope or a delivery's verify clone stop at the boundary instead of failing on missing parents.
- 2e8b440: A thread turn that ended without a final answer no longer reaches the next lane as an empty answer (#405). When a later turn runs on another harness or account, the continuation packet (`context/THREAD.md`) and the summary pass now carry what that turn said, under a heading that the text is not a completion verdict. The text is read by the rule a `continueFrom` successor already used: the run's `final/retained-output.md` exactly as stored, else the same projection of its `events.jsonl` when the run's terminal never wrote that file, as after an engine restart. The heading says the turn ended without a final answer when its run did not succeed; when the run's terminal facts cannot be read it says only that no final answer is recorded and the outcome is unknown. Successful plan and report turns, which write no `answer.md`, keep their earlier rendering, and a failed or capped Plan turn is carried like an Ask turn. Within the per-turn 4 KiB output budget an unfinished turn keeps the end of its output, where its newest text is, so the retained file's fixed preamble no longer fills the allowance; the summary pass's 2 KiB and a collapsed one-line entry's 200 characters keep the end the same way. Wherever `THREAD.md` cuts a turn's verbatim output, an answer's included, the cut mark names the file that holds the whole output. When a summary replaces the older turns' one-line entries, each unfinished turn among them keeps its entry beside the summary, with the end of its output and, when cut, the file that holds it, whatever the generated or cached summary says. A prior turn's output is read only when the packet carries that turn. Limits: an answered turn's one-line entry names no file, and a summary names no file for the answered turns it replaces; a summary cached before this change is still reused until the thread's collapse boundary moves; an earlier turn without the retained file has its event log read each time a packet carries it.
- Updated dependencies [b63ceac]
- Updated dependencies [b1320a9]
- Updated dependencies [b1320a9]
- Updated dependencies [0d2d858]
- Updated dependencies [d9e8247]
- Updated dependencies [b9f57d9]
- Updated dependencies [b63ceac]
- Updated dependencies [8de1106]
- Updated dependencies [2be1a9c]
- Updated dependencies [6bce7ce]
- Updated dependencies [6bce7ce]
- Updated dependencies [8fb1023]
- Updated dependencies [40b3ce8]
- Updated dependencies [8905c72]
- Updated dependencies [2e8b440]
- Updated dependencies [0d2d858]
  - @claudexor/schema@5.1.0
  - @claudexor/event-log@5.1.0
  - @claudexor/util@5.1.0
  - @claudexor/core@5.1.0

## 5.0.2

### Patch Changes

- d9f50f5: An isolated copy of an ordinary folder (directory mode without `--in-place`) is no longer deleted when the run's final capture refuses, for example on an unreadable file or a FIFO in the copy (#563). The copy with the files the executor wrote is kept for inspection under the same per-attempt custody as a refused isolated Git source: the failure names its path, the next actions say to inspect it and decide yourself, and no exact result, apply or revert is offered. Crash recovery, file GC and command pruning keep it until the run's `discard` decision releases it. If retention setup fails, the failure says which part: the custody record was written but the run's address to it was not (setup incomplete until crash recovery restores the address), or the custody record itself was not written (held by the running process only). A per-try capture that a later capture replaces keeps nothing, and in-place runs are unchanged. In a best-of run, a candidate whose copy could not be retained durably is excluded rather than failing the run: a healthy sibling still wins and can be applied, and the run summary and timeline name the excluded candidate's exact capture cause, kept copy and failed retention stage; the CLI follow line previews that receipt. A one-shot continuation after context exhaustion runs in the same copy: if its final capture refuses, the copy is kept and the run stays interrupted, and the failure message, summary, next actions and the continuation's completion event name its attempt, capture cause and kept copy. When a best-of run holds both such a kept copy and a winner's pending files, `discard` now gives up both instead of leaving the winner applicable. Before the executor starts, a new `workspace.prepared` run event, shown on the run timeline (and in the macOS turn transcript of local and remote SSH runs, live and restored) and in the CLI follow output, and a matching line in the executor's prompt state which folder the copy was prepared from, which paths were selected, how many files, directories and symbolic links were copied, and which selected paths were not found there, naming every path. It is a warning when nothing was copied or a selected path was not found; a selected path that does not exist yet is reported as possible new output, not refused.
- Updated dependencies [d9f50f5]
- Updated dependencies [6ba9b91]
- Updated dependencies [51e5250]
  - @claudexor/schema@5.0.2
  - @claudexor/util@5.0.2
  - @claudexor/event-log@5.0.2
  - @claudexor/core@5.0.2

## 5.0.1

### Patch Changes

- @claudexor/core@5.0.1
- @claudexor/event-log@5.0.1
- @claudexor/schema@5.0.1
- @claudexor/util@5.0.1

## 5.0.0

### Patch Changes

- 66d5b6a: A run whose changes cannot be captured no longer ends as `failed / workspace_unavailable` with advice to retry the run. When capture fails, for example for lack of disk space, on a Git process that stalls or is killed, on a file that cannot be read, on a missing object, or on an I/O or scratch fault, the run ends `failed` with the new reason `capture_refused` ("Failed (changes not captured)") and its capture failure keeps the typed cause. The refusal names what was not recorded (the exact result, a revert point for live changes, apply eligibility, and the configured checks and requested review, which did not run) and what is kept (the final answer, which stays the diagnostic primary output, run-produced media, and the changed files in place or in the retained isolated source); its next actions no longer suggest retrying the run. Completed work whose only defect is the capture is no longer published as resumable; a harness error, a cancellation or an unfinished work state still is. Screenshots and other produced media are now kept on a refusal: the run copies them and in-place cleanup leaves the run's artifact directory. When the capture had written its candidate tree, a separate bounded pass records a non-exact `inventory` of the largest changed files (path, change kind, size) on the capture failure; `claudexor inspect` and the run summary print it.
- 8bae6ae: Credential-shaped text in your own work is no longer refused or masked (#555, INV-146 retires INV-062). A review brief, prompt, instruction, output schema, test command, live or deferred message, interaction answer or attachment that contains a bearer header, an `sk-`/`ghp_`/`AKIA` key, a JWT or a PEM block now reaches the selected harness exactly; the typed `inline_secret_rejected` error is gone from the CLI, `POST /v2/runs`, thread turns, MCP and ACP. The task contract, command journal, served job params, thread history, events, SSE frames, answers, plans, reports, retained output, saved `patch.diff` copies, reviewer packets, reviewer workspaces, context packs and served artifacts keep the exact bytes, so Exact Retry, Run Again, continuation and later turns read back what was sent, and reviewers judge the same patch apply uses. Files named `.env`, `credentials.json`, `*.pem`, `*.key`, `secrets/…`, `.ssh/…` or `.claude/…` inside the project are ordinary project files for context, review, directory results, uploads and served outputs; Codex approval requests for them are offered instead of declined, and `review --diff` no longer refuses a diff. Claude `AskUserQuestion` text is shown exactly and answered by its native question text. Tool calls keep unmasked targets (command, path, query, URL) within each adapter's existing bounds, and tool results keep unmasked summaries of their output (`content_summary`, and a failed tool's own `error_summary`, within each adapter's existing bound and whitespace normalization) for every adapter, a Cursor shell command whose end is unconfirmed keeps its complete native result (`native_result`) exactly, a failed raw-API completion keeps the model's bounded partial output (`partial_output`) exact in its error event while it stays a failure, never becomes the answer and the provider's error report stays masked, a Copilot ACP answer keeps credential-shaped text exact (only the managed token Claudexor injected is removed), a work report's required inputs stay exact in telemetry and run facts, a planner's own `plans/<harness>.md` copy is its exact text, and the gate argv disclosed to a candidate is the argv the gate runner executes. Images are no longer withheld from `produced/` or from served outputs for their bytes; an image Claudexor did not save (over the per-image or total size cap, unreadable, a link, not a regular file or an unsafe path) is listed in the attempt's `produced_omitted` with its size and reason, and the run summary names it. Credentials Claudexor itself owns stay in their stores, outside every worktree, behind daemon authentication, grants, read-only and trust policy, root and symlink containment and digest checks; engine diagnostics (errors, stderr tails, probe output, vendor failure reports, also inside the run, attempt and reviewer event journals, which all pass through one masking step) are still masked. Claudexor never places its engine credentials into prompts, events or artifacts; a harness process can read the credential the engine hands it, and whatever the harness prints is ordinary output kept exactly in local run records, as in the vendor's own transcript. Importing an arbitrary host file still refuses credential-store paths, and review risk still rates credential-named paths critical. The historical release-attestation sealer no longer refuses a reviewer report or metadata file for credential-shaped text: it still requires strict UTF-8, the digest and exact-key bindings and its other checks, and the attestation carries digests and validated fields, never report text. A real key you put in working content is ordinary task material: it reaches the selected model and stays in local run records. Runs written by earlier versions keep their masked copies; their `persisted_patch: redacted` patches still apply only from the private exact object (`patch_exact_bytes_unavailable` when it is missing), and the MCP read tools still project their `secretLike` disclosure, which is `null` for new runs.

  **Breaking:** `pr` delivery now needs the pinned open-source scanner Betterleaks 1.9.0 and checks what would leave the machine with it instead of Claudexor's own patterns; an npm-installed CLI bundles no scanner, so its `pr` refuses with `publication_scan_unavailable` until one is provided (below). Before any branch, index or ref changes, the exact outgoing commit, every earlier commit that a URL `git push origin` sends to (its push URL when one is set) does not already advertise, read with `git ls-remote` (a secret added and later deleted included, and a commit only the fetch URL or another remote holds still counts), what each merge in that range itself changed (Git's remerge view, Git 2.36 or newer: a conflict resolution or an "evil" merge, never content its parents already carried; an octopus merge has no such view and is scanned for what it adds over its first parent, which can re-flag content a non-first parent already published), the commit messages of that range, the branch name and the PR title and body are scanned with live validation off; the PR body `gh` reads is the scanned copy, and the push sends exactly the scanned commit object. A finding refuses typed (`publication_scan_findings`, rule and place only, never the matched text; a file name or label the scanner itself flags is shown as `withheld location (sha256 …)`, and every place is withheld when that check cannot run); a missing or unpinned scanner (`publication_scan_unavailable`) and a scan that fails, times out, writes no valid report or reads a Git history that Git's own trace2 record does not prove complete (every `git log` it ran exited 0 without a signal; a `git log` killed mid-stream otherwise looks clean) (`publication_scan_failed`) also refuse, and local apply, branch and commit stay available. The outgoing repository's own `.gitleaksignore`/`.betterleaksignore`, inline allow comments and scanner environment variables cannot suppress a finding. The macOS app and its update closure now bundle the darwin-arm64 and darwin-x64 builds and each SSH runtime archive bundles its own target's build, with the MIT license and provenance (the SBOMs list them). npm installs, and hosts on other platforms embedding the closure, bundle none for their platform: point `CLAUDEXOR_BETTERLEAKS_PATH` at the pinned build or provision it with `node scripts/provision-betterleaks.mjs`. Delivery never downloads it. Betterleaks skips some binary, archive and lockfile content by design, so a clean scan is not proof that nothing sensitive is present. Repository CI and release use the same adapter in place of the old `git grep` step, over the range's commits, merges and messages and the tracked tree; a release being published also scans its annotated tag's message.

- 66d5b6a: Large results are now kept exactly, without a size ceiling (#535). Before, a result whose exact patch exceeded 256 MiB failed its capture. Every Git capture's canonical result is now Git objects identified by a typed digest (`git_objects/v1`), kept in a private per-project object store that is never an alternate of your repository; objects are imported into your repository only before an operation needs them. Results of every size are verified in a fresh private clone, applied onto the current state of your project (your unrelated changes are kept; paths changed on both sides follow `git apply` rules, except that an identical change on both sides is accepted outside rename and copy endpoints), committed or branched, and reverted on the actual delivery pair, keeping later edits outside it (a file the delivery added that your ignore rules now hide, or that sits inside a nested Git repository, is removed too, or the revert refuses if you changed it or cannot read it); a rendered result's `pr` passes the same publication scan as any `pr`, on the exact commit it pushes. Operator decisions and the apply gate bind the result's digest instead of the patch text. The patch becomes a view: when an estimate computed from the changed files' blob sizes exceeds the 256 MiB view limit, or the render itself overflows it, `final/patch.diff` is absent with a typed reason and a bounded inventory (never an empty file), `claudexor inspect`, the run summary, MCP results and the macOS Changes tab say so, and `pr` of such a result refuses typed (`pr_unrendered_result`) before any scan; scanning such a result for `pr` is a follow-up. Because that estimate is computed before rendering, a small edit of a very large file (one changed line in a 110 MiB file) also gets no patch view and `pr` refuses it; the result itself stays exact, deliverable and revertable. A delivery refused for a typed reason (`result_objects_missing`, `pr_unrendered_result`, a publication scan refusal, a conflict, a changed target, a store fault) answers that reason as the HTTP 409 problem code on `POST /v2/runs/:id/apply` and `accept_clean_patch` (a refusal with no typed reason answers `delivery_refused` on both), a replay with the same `Idempotency-Key` answers the same, and `apply/check` returns it as `refusal`, a store, Git or filesystem fault included; a run whose result record is there but cannot be read answers 503 `artifact_read_failed` on apply, apply/check and the decisions instead of "no patch artifact". For a Git result, a `commit`, `branch` or `pr` delivery that fails after writing now answers that HTTP 409 problem, where the last release answered such a failure with HTTP 200 `applied:false` (a legacy patch's delivery still does). A delivery that fails after writing is taken back on its retained pair, keeping later edits outside it (restored as Git holds it: a file whose checkout conversion does not round-trip, an LF file under `core.autocrlf` for one, can come back with converted bytes, which the receipt says); only a write that cannot be taken back stays, reported as `treeMutated` with the action that recovers it and recorded `applied_review_blocked` with a revert anchor instead of `not_applied`. A `pr` whose push fails returns the working tree to where HEAD was and keeps the commit on the local branch; when that checkout fails, the receipt says where HEAD stayed and how to return. A delivery never writes over what Git does not track: a file or directory at a path the result adds that your ignore rules hide refuses `delivery_path_occupied`, naming it, with nothing written, and `apply/check` answers the same (a new file in a directory that already exists still delivers, and so does a rename that only changes case; a hard link of a removed file is never taken for one). In a sparse checkout (cone or non-cone), a result that adds, changes or removes a path outside the sparse-checkout patterns refuses `delivery_outside_sparse_checkout`, naming those paths, with nothing written, and `apply/check` answers the same; the last release's `git apply` wrote such an added file, after which every later snapshot of that checkout failed. A revert that must change such a path, because you narrowed the patterns after the apply, refuses the same way. Widen the sparse checkout (`git sparse-checkout add`) to deliver or revert there. Every path a delivery, take-back or revert does not address keeps its bytes, including a clean file outside the patterns that has no skip-worktree mark (Git's own checkout would delete it), and its index mark, except that in a sparse checkout Git itself clears the skip-worktree mark of a file that is present, which sticks once a `branch`, `commit` or `pr` delivery writes the index; such a write also drops the assume-unchanged mark of a path it changes. This check uses `git sparse-checkout check-rules` (Git 2.41 or newer); with an older Git, a sparse checkout's deliveries, `apply/check` and reverts refuse `git_failed` before writing, naming the Git they need. A file you marked skip-worktree and then deleted counts as deleted, not as unchanged (except a file the sparse patterns leave out), so a revert brings back what a delivery deleted, refuses rather than undo your later deletion, and a delivery does not silently recreate it. A `branch`, `commit` or `pr` delivery commits the result onto HEAD and leaves what your assume-unchanged or skip-worktree marks hide (a local edit, a deleted file) on disk and out of the commit, their marks with them (but for the sparse-checkout case above); a result that changes such a file refuses `delivery_conflict`. A checkout that cannot fit refuses `space_insufficient` before its first write, and a store fault on the way there (the import, the snapshot, the composition) answers the same typed 409 instead of HTTP 400 or 500. A path the result changes whose name is not valid UTF-8 refuses `result_path_encoding` with nothing written, and so does its revert; a name only your project changed is never addressed, so it does not stop an unrelated result. Written paths are proven the way `git status` compares them, and every private proof, snapshot and checkout reads the bytes whatever your configuration or index marks say (`core.ignoreStat`, a filesystem monitor, an assume-unchanged mark); apply, its check and revert also read the paths they decide on by content rather than from the index's stat cache, so a file that kept its size and mtime is neither already applied nor called reverted (`branch`, `commit` and `pr` keep that cache for what they write, as `git checkout` does). A committed CRLF blob under `text=auto` or `core.autocrlf` applies and reverts, and a directory that becomes a file or symlink composes and a file that became a directory reverts on an unchanged target. When a patch render fails for a reason other than its size, the capture keeps the result with `patch_view.reason: render_failed`. Review and synthesis of a result with no patch view read a copy of its saved candidate tree, converted only as that tree's own attributes define with Git's defaults, in a private Git directory, never the workspace, so a configured check that rewrites an output, an attribute rule (tracked or in `.git/info/attributes`) or the repository's filter configuration cannot make review read different bytes than apply consumes (a filter driver is configuration the result does not carry, so a filtered file is read as its stored blob, as in the patch view: a Git LFS pointer or an encrypted blob is reviewed as stored, which says nothing about the content it stands for, and no smudged copy is kept); a changed file that copy cannot hold, a disk too full for it included, is named with its typed cause (`space_insufficient` for a full disk) to reviewers and synthesis, and the review cannot pass clean. A copy that fails holds none of the files: reviewers and synthesis get those causes and nothing to read, never what the failed copy left in its directory or a directory that is gone, and a copy that cannot be removed afterwards stays instead of ending the run, with a best-effort `<copy>.cleanup-error.json` saying why (on a disk too full to write that record whole, the leftover stays with its cleanup unconfirmed). After an earlier apply and revert, a later delivery that strands HEAD on its branch clears the old revert anchor, so `revert_run` refuses instead of answering a false success. A `revert_run` refused for anything but a later edit of what the run changed (the sparse patterns, a file it cannot read, a full disk, a Git fault) now answers `reverse_apply_failed` with its typed cause as `context.refusalCode`, instead of saying the revert is no longer available. Runs recorded by earlier releases keep their patch for apply and revert.
- d9e7977: `claudexor project remove <project-id> --purge-trashed-threads` (`DELETE /v2/projects/:id?trashedThreads=purge`) removes a project together with the threads already in its trash, in one action (#333). Without the option, removal is unchanged and still refuses while any non-purged thread remains. The option purges only threads that are in the trash: an active or closed thread must be trashed first. The whole removal is refused, with nothing changed, while any thread is outside the trash (`project_has_threads`) or while any of the project's work is queued or running, including a thread Apply or a run started under a former root (`project_has_active_run`). The purges and the project's retirement are one store transaction. Each purged thread then loses what a thread purge deletes: its isolated worktree and `claudexor/thread-*` branch with any changes never applied, and its lane homes. The project folder, a delegated thread's caller-owned workspace and run artifacts are never deleted; the conversation rows stay in the engine store, while the threads leave every listing and can no longer be restored or resumed. The receipt's new `purgedThreads` lists each purged thread with `cleanup: "completed"`, or `"pending"` with the error; a pending cleanup is retried when the daemon next starts. A repeated or inexact `trashedThreads` value is refused with 400 before anything changes. Other query parameters stay ignored as before, so a misspelled parameter name gets the default removal, which still refuses while any non-purged thread remains.

  Every thread purge (Delete Now, expired trash, the retention retry, daemon startup and this removal) now reports a cleanup as completed only once the thread's worktree with its Git registration and branch and its lane homes are gone. When Git refuses, for example for a worktree locked with `git worktree lock` or a ref lock held by another Git process, the cleanup stays pending with Git's error, nothing Git still records is deleted, and a later attempt finishes it once the cause is gone. Git is asked in the repository that registered the worktree, which the worktree's own `.git` file names; a branch, registration or directory already gone there counts as removed. Without that file, the project folder's repository is asked. Because Git deletes the file with the worktree and a project folder can be replaced, the cleanup records the repository it asks before Git's first change there, so a later attempt or the next daemon start finishes in that same repository, and syncs its Git directories to disk, also when the project folder is gone or another repository is at the project path by then. Git drops a worktree's registration even when it fails to delete the worktree directory, for example a read-only one; the cleanup stays pending with Git's error, and once the directory can be deleted, a later attempt finishes it in that recorded repository. A repository moved without relinking the project, or deleted (the two look the same), keeps the cleanup pending too; after a move, `git worktree repair` in the moved repository lets the next daemon start finish it, and a recorded repository that moves away or is replaced at its path afterwards keeps it pending until it is back. Thread purge, the account lane cleanup and the orphan-lane sweep no longer follow a link inside Claudexor's runtime directory: a link above what they delete is refused with an error and its target is left untouched, and a link in place of what they delete is only unlinked. Before, such a link made the deletion follow it into the linked folder, and a Git refusal was reported as completed and never retried.

- Updated dependencies [f428c0a]
- Updated dependencies [66d5b6a]
- Updated dependencies [30caf39]
- Updated dependencies [d16170f]
- Updated dependencies [f428c0a]
- Updated dependencies [8bae6ae]
- Updated dependencies [66d5b6a]
- Updated dependencies [f428c0a]
- Updated dependencies [d9e7977]
- Updated dependencies [2d83b87]
- Updated dependencies [f428c0a]
- Updated dependencies [28dfe1a]
  - @claudexor/schema@5.0.0
  - @claudexor/core@5.0.0
  - @claudexor/util@5.0.0
  - @claudexor/event-log@5.0.0

## 4.8.2

### Patch Changes

- 67b8833: Release old unreferenced artifacts and native sessions after archived project bindings are cleared. Reclaim aged, unnamed revert/exact-patch objects and empty engine containers while preserving surviving runs and recovery holds. Expose a durable last cleanup outcome, counted holds and errors through `claudexor gc --last` and `GET /v2/maintenance/gc`.

  Preserve complete NUL-delimited interaction IDs on Node 24.15 when pruning commands and observing retention changes, so question event groups and bodies are released and questions published during cleanup protect their runs.

  Preserve live workspace, Git checkout and harness-home directories during cleanup. Keep hold history through interrupted inventory, recover unreadable last-pass records with a passive diagnostic, and report unsupported native adapters without false holds.

  Keep foreign Codex session entries informational and preserve unobserved holds through interrupted cleanup. Reclaim empty run-retirement containers and avoid removal attempts on nonempty containers.

- Updated dependencies [97e2f17]
- Updated dependencies [67b8833]
- Updated dependencies [f88a561]
  - @claudexor/event-log@4.8.2
  - @claudexor/schema@4.8.2
  - @claudexor/util@4.8.2
  - @claudexor/core@4.8.2

## 4.8.1

### Patch Changes

- @claudexor/core@4.8.1
- @claudexor/event-log@4.8.1
- @claudexor/schema@4.8.1
- @claudexor/util@4.8.1

## 4.8.0

### Patch Changes

- Add bounded thread history reads. `GET /v2/threads/:id/history` returns one page of at most 20 turns with prompt and answer previews and receipt facts, chosen by a cursor or a before, after or around turn id, and `GET /v2/threads/:id/turns/:turnId/prompt` returns a bounded UTF-8 part of a turn's complete stored prompt, refused turns included, with its total size and SHA-256. CLI `thread history` and `thread prompt` and MCP `claudexor_thread_history` and `claudexor_thread_prompt` expose the same reads; they require an existing daemon and never start one. The existing thread detail read remains available.

  A page stays within 2 MiB of JSON. A stale cursor fails as `thread_history_cursor_stale` with the `resnapshot` required action, and a turn whose run record was pruned reads as `not_retained` instead of failing the page.

  Engine-store schema 5 adds only the `turn_plan_answer` index in an atomic forward-only migration; building it scans existing turns once without rewriting them, and older engines refuse an upgraded store.

- Updated dependencies
- Updated dependencies
- Updated dependencies [6c31c44]
- Updated dependencies [7dfbc42]
- Updated dependencies
  - @claudexor/schema@4.8.0
  - @claudexor/core@4.8.0
  - @claudexor/util@4.8.0
  - @claudexor/event-log@4.8.0

## 4.7.1

### Patch Changes

- Updated dependencies [880081d]
- Updated dependencies [30f8195]
- Updated dependencies [8a9c2f6]
  - @claudexor/schema@4.7.1
  - @claudexor/core@4.7.1
  - @claudexor/event-log@4.7.1
  - @claudexor/util@4.7.1

## 4.7.0

### Minor Changes

- 74fb275: Add `execution.auxiliaryWritableRoots`: exact caller-created service directories (a shared download cache, outside-Git scratch) an Agent run with effective `workspace_write` may also write. Admission records the canonical list in `TaskContract.access.auxiliary_writable_roots` and refuses unsafe, missing or conflicting grants with typed codes, including any overlap with the execution or source tree. Lanes negotiate it through `capability_profile.access_control.auxiliary_writable_roots` and the catalog's `accessControl.auxiliaryWritableRoots`: Codex applies it per turn through its native sandbox policy; a new turn with no roots drops the earlier grant, while `continueFrom` with no execution group inherits the predecessor's whole group. Other adapters refuse an explicit pool and drop from Auto. The CLI gains repeatable `--auxiliary-writable-root`; MCP run tools, `claudexor_thread_turn` and ACP carry the same member.

### Patch Changes

- Updated dependencies [74fb275]
  - @claudexor/schema@4.7.0
  - @claudexor/core@4.7.0
  - @claudexor/event-log@4.7.0
  - @claudexor/util@4.7.0

## 4.6.2

### Patch Changes

- @claudexor/core@4.6.2
- @claudexor/event-log@4.6.2
- @claudexor/schema@4.6.2
- @claudexor/util@4.6.2

## 4.6.1

### Patch Changes

- @claudexor/core@4.6.1
- @claudexor/event-log@4.6.1
- @claudexor/schema@4.6.1
- @claudexor/util@4.6.1

## 4.6.0

### Patch Changes

- 2593b90: On Windows, background harness runs and captures start the vendor with an invisible
  console instead of none, so the shells, `git`, MCP servers and other console programs
  a run starts inherit it instead of opening windows of their own. Agy keeps the
  console-less start because its print mode treats an openable console input as
  interactive, and Claudexor's own `git` calls keep the console-less start they always
  had.
  Cancellation still stops the whole tree with `taskkill /T`, and a background child
  now also ends when the daemon process dies. The no-Terminal sign-in
  children (URL disclosure and the device-code app-server) open no console window, and
  Codex quota and model discovery, the install version proof and the `login --help`
  probe start their direct child hidden. The Node preload that defaulted `windowsHide`
  inside npm wrappers is removed: the inherited console covers those children.
- Updated dependencies [b344c39]
- Updated dependencies [a81897c]
- Updated dependencies [2593b90]
  - @claudexor/core@4.6.0
  - @claudexor/schema@4.6.0
  - @claudexor/util@4.6.0
  - @claudexor/event-log@4.6.0

## 4.5.0

### Patch Changes

- 85e312d: Skip write-oriented baseline inventory and output capture for readonly live
  directory Agents, so broad source scopes containing sockets do not block startup
  and source files are not copied into attempt artifacts. Readonly answers no longer
  fail file capture because a selected path resembles a credential file. Align empty
  answer delivery and readonly `noChanges` with the Git readonly convention: no
  write-backed result, not a filesystem comparison. Writable and isolated directory
  preparation and capture remain unchanged.
- Updated dependencies [032b44b]
  - @claudexor/schema@4.5.0
  - @claudexor/core@4.5.0
  - @claudexor/event-log@4.5.0
  - @claudexor/util@4.5.0

## 4.4.0

### Minor Changes

- Engine retention retires unregistered and archived project histories, orphaned run trees and unreferenced native session parts in recurring bounded maintenance and never removes anything still referenced; immutable attempt, final and anchor patches share one content-addressed object per project where hard links are supported (#477).

### Patch Changes

- Updated dependencies
  - @claudexor/util@4.4.0
  - @claudexor/schema@4.4.0
  - @claudexor/core@4.4.0
  - @claudexor/event-log@4.4.0

## 4.3.1

### Patch Changes

- 64ee7fc: Keep a run's candidate when its working copy holds untracked folders with their own Git repository. The candidate capture used to stage everything with `git add -A`, which fails outright on a nested repository without a commit (and records a commit link for one with commits), so a finished agent-mode run — for example a reviewer that kept a copy of a repository under `.review-evidence/` — lost its whole work product. Untracked nested repositories that the worktree's `.gitmodules` does not declare are now left out of the patch, which cannot carry another repository anyway, and named top-relative and redacted as `excluded_nested_repositories` in the attempt record and the final work product's meta. A declared submodule is still captured as its commit link, the names stay correct when the project root is a subdirectory of the worktree, and the in-place turn snapshot leaves the same folders out, so a thread's next turn no longer fails on one an earlier turn left behind.
  - @claudexor/core@4.3.1
  - @claudexor/schema@4.3.1
  - @claudexor/util@4.3.1

## 4.3.0

### Patch Changes

- Updated dependencies
- Updated dependencies [23a74cb]
  - @claudexor/core@4.3.0
  - @claudexor/schema@4.3.0
  - @claudexor/util@4.3.0

## 4.2.0

### Patch Changes

- @claudexor/core@4.2.0
- @claudexor/schema@4.2.0
- @claudexor/util@4.2.0

## 4.1.1

### Patch Changes

- @claudexor/core@4.1.1
- @claudexor/schema@4.1.1
- @claudexor/util@4.1.1

## 4.1.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@4.1.0
  - @claudexor/core@4.1.0
  - @claudexor/util@4.1.0

## 4.0.1

### Patch Changes

- @claudexor/core@4.0.1
- @claudexor/schema@4.0.1
- @claudexor/util@4.0.1

## 4.0.0

### Patch Changes

- Updated dependencies [2fbf7c9]
  - @claudexor/schema@4.0.0
  - @claudexor/util@4.0.0
  - @claudexor/core@4.0.0

## 3.25.1

### Patch Changes

- @claudexor/core@3.25.1
- @claudexor/schema@3.25.1
- @claudexor/util@3.25.1

## 3.25.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.25.0
  - @claudexor/core@3.25.0
  - @claudexor/util@3.25.0

## 3.24.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.24.0
  - @claudexor/schema@3.24.0
  - @claudexor/util@3.24.0

## 3.23.2

### Patch Changes

- @claudexor/core@3.23.2
- @claudexor/schema@3.23.2
- @claudexor/util@3.23.2

## 3.23.1

### Patch Changes

- @claudexor/core@3.23.1
- @claudexor/schema@3.23.1
- @claudexor/util@3.23.1

## 3.23.0

### Patch Changes

- @claudexor/core@3.23.0
- @claudexor/schema@3.23.0
- @claudexor/util@3.23.0

## 3.22.1

### Patch Changes

- Updated dependencies [902532e]
  - @claudexor/schema@3.22.1
  - @claudexor/util@3.22.1
  - @claudexor/core@3.22.1

## 3.22.0

### Minor Changes

- 51578d4: Continue a stopped run instead of restarting it: `POST /v2/runs {continueFrom: <runId>, continueCarrier?: "auto" | "packet"}` starts the next run of a continuation chain. Admission is one daemon-atomic rule shared by every ingress (`predecessor_unknown`, `predecessor_live`, `continue_from_with_thread`, `continue_from_unsupported`, `continuation_superseded` with the chain `head`): the accepted successor command is the durable claim, so a predecessor has exactly one accepted successor, also across restarts and concurrent requests. Omitted mode, scope, execution, harness and model come from the predecessor, and the prompt is the caller's continuation text (it may be empty). The successor's first try is planned through the in-run continuation planner from the predecessor's session capsule and terminal facts — the same account resumes the vendor session by id, another account resumes the moved session, otherwise a fresh session is briefed with the evidence index — and is disclosed by a `run.continuity` receipt naming the predecessor and whether it runs in the same root. A stopped isolated Agent run now keeps its envelope (tree and scoped home, Claudexor-seeded auth removed) under a durable custody record until a successor adopts it, its result is applied or it is discarded; the crash sweep and disk retention keep it, and a run interrupted by a daemon restart with changes is kept the same way. `GET /v2/runs/:id` projects `resumable` (derived as `host_restart` for runs the daemon found running at its restart), the per-try `continuity` receipts, `retainedEnvelope` (disk use) and `continueFrom`; `continueFrom` is advertised in `runControlKeys`.

### Patch Changes

- Updated dependencies [51578d4]
- Updated dependencies [785bba7]
  - @claudexor/schema@3.22.0
  - @claudexor/core@3.22.0
  - @claudexor/util@3.22.0

## 3.21.0

### Patch Changes

- 9ccd45d: A secret-like string in agent output no longer rolls back an in-place patch, discards an isolated candidate or drops the answer. The changed files keep the exact bytes; the saved `patch.diff` copies and reviewer packets carry `[redacted]` (a flagged binary payload is withheld), and the run discloses paths and counts in `secret_like` (attempt record, work-product meta, one `summary.md` line, `secretLike` on the MCP read tools), never a matched value. `patch_sha256` stays the digest of the exact patch: Apply, apply/check and the `accept_risk` binding read a private exact patch object and answer 409 `patch_exact_bytes_unavailable` when it is missing. `pr` delivery refuses a secret-like patch before any push while local apply, branch and commit stay allowed; served media and other binaries that match the content policy answer 409 `secret_like_content_withheld`; the raw API no longer refuses a proposal for its content. Only a capture that cannot observe the changes is still a refusal, now named `capture_refusal` in phase `workspace` (the `secret_diff_refusal` attempt field, the `secret_diff_refused` / `secret_recovery` work-product fields and the `artifact_security` phase for patch runs are gone).
- Updated dependencies [7c541ba]
- Updated dependencies [f0ab916]
- Updated dependencies [83bc0da]
- Updated dependencies [9ccd45d]
- Updated dependencies [a4ff572]
  - @claudexor/core@3.21.0
  - @claudexor/schema@3.21.0
  - @claudexor/util@3.21.0

## 3.20.1

### Patch Changes

- Updated dependencies [eb506c1]
- Updated dependencies [dc30eda]
- Updated dependencies [705c2c1]
  - @claudexor/schema@3.20.1
  - @claudexor/core@3.20.1
  - @claudexor/util@3.20.1

## 3.20.0

### Minor Changes

- c12828c: Add a generic ACP v1 client harness with GitHub Copilot CLI as its first vendor.
  Use managed tokens and scoped homes, bounded typed streams, process-tree
  cancellation, a free session doctor and explicit paid write conformance.
  Model inventory is advisory; missing cost remains unknown. Copilot ACP is in
  preview: workspace writes are unfenced when permission callbacks are absent.
  Live input, native login and MCP injection are not included in this stage.

  Port permission, environment, launch, translation and lifecycle semantics from
  Róger Valderrama (@germago119), razzant/ouroboros#769, with the Q00 MIT notice
  retained in the new package.

### Patch Changes

- Updated dependencies [c12828c]
  - @claudexor/core@3.20.0
  - @claudexor/util@3.20.0
  - @claudexor/schema@3.20.0

## 3.19.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.19.0
  - @claudexor/schema@3.19.0
  - @claudexor/util@3.19.0

## 3.18.0

### Patch Changes

- Updated dependencies [b00408e]
  - @claudexor/core@3.18.0
  - @claudexor/schema@3.18.0
  - @claudexor/util@3.18.0

## 3.17.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.17.2
  - @claudexor/core@3.17.2
  - @claudexor/util@3.17.2

## 3.17.1

### Patch Changes

- Updated dependencies [72825b9]
  - @claudexor/schema@3.17.1
  - @claudexor/core@3.17.1
  - @claudexor/util@3.17.1

## 3.17.0

### Patch Changes

- Updated dependencies [092ec2b]
- Updated dependencies [951489f]
  - @claudexor/core@3.17.0
  - @claudexor/schema@3.17.0
  - @claudexor/util@3.17.0

## 3.16.0

### Patch Changes

- Updated dependencies [788ddca]
  - @claudexor/schema@3.16.0
  - @claudexor/core@3.16.0
  - @claudexor/util@3.16.0

## 3.15.1

### Patch Changes

- @claudexor/core@3.15.1
- @claudexor/schema@3.15.1
- @claudexor/util@3.15.1

## 3.15.0

### Patch Changes

- Updated dependencies [3bc8af4]
  - @claudexor/core@3.15.0
  - @claudexor/schema@3.15.0
  - @claudexor/util@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [2c024ac]
- Updated dependencies [7e615b6]
- Updated dependencies [fb42a94]
  - @claudexor/core@3.14.0
  - @claudexor/schema@3.14.0
  - @claudexor/util@3.14.0

## 3.13.0

### Patch Changes

- @claudexor/core@3.13.0
- @claudexor/schema@3.13.0
- @claudexor/util@3.13.0

## 3.12.10

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.10
  - @claudexor/core@3.12.10
  - @claudexor/util@3.12.10

## 3.12.9

### Patch Changes

- Updated dependencies [125aea9]
  - @claudexor/schema@3.12.9
  - @claudexor/core@3.12.9
  - @claudexor/util@3.12.9

## 3.12.8

### Patch Changes

- @claudexor/core@3.12.8
- @claudexor/schema@3.12.8
- @claudexor/util@3.12.8

## 3.12.7

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.7
  - @claudexor/core@3.12.7
  - @claudexor/util@3.12.7

## 3.12.6

### Patch Changes

- @claudexor/core@3.12.6
- @claudexor/schema@3.12.6
- @claudexor/util@3.12.6

## 3.12.5

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.5
  - @claudexor/core@3.12.5
  - @claudexor/util@3.12.5

## 3.12.4

### Patch Changes

- @claudexor/core@3.12.4
- @claudexor/schema@3.12.4
- @claudexor/util@3.12.4

## 3.12.3

### Patch Changes

- @claudexor/core@3.12.3
- @claudexor/schema@3.12.3
- @claudexor/util@3.12.3

## 3.12.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.2
  - @claudexor/core@3.12.2
  - @claudexor/util@3.12.2

## 3.12.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.12.1
  - @claudexor/core@3.12.1
  - @claudexor/util@3.12.1

## 3.12.0

### Patch Changes

- Updated dependencies [217d53f]
  - @claudexor/schema@3.12.0
  - @claudexor/core@3.12.0
  - @claudexor/util@3.12.0

## 3.11.0

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.11.0
  - @claudexor/core@3.11.0
  - @claudexor/util@3.11.0

## 3.10.5

### Patch Changes

- @claudexor/core@3.10.5
- @claudexor/schema@3.10.5
- @claudexor/util@3.10.5

## 3.10.4

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.4
  - @claudexor/core@3.10.4
  - @claudexor/util@3.10.4

## 3.10.3

### Patch Changes

- @claudexor/core@3.10.3
- @claudexor/schema@3.10.3
- @claudexor/util@3.10.3

## 3.10.2

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.2
  - @claudexor/core@3.10.2
  - @claudexor/util@3.10.2

## 3.10.1

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.10.1
  - @claudexor/core@3.10.1
  - @claudexor/util@3.10.1

## 3.10.0

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.10.0
  - @claudexor/schema@3.10.0
  - @claudexor/util@3.10.0

## 3.9.8

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.9.8
  - @claudexor/core@3.9.8
  - @claudexor/util@3.9.8

## 3.9.7

### Patch Changes

- @claudexor/core@3.9.7
- @claudexor/schema@3.9.7
- @claudexor/util@3.9.7

## 3.9.6

### Patch Changes

- dd02e0a: Relativize a bare GNU diff 3.8 `Binary files … differ` record that follows a hunk with no `diff` echo (#252), so an owned binary artifact's absolute paths no longer escape the exact-prefix exclusion and repo-relative policy globs of captured workspace diffs.
  - @claudexor/core@3.9.6
  - @claudexor/schema@3.9.6
  - @claudexor/util@3.9.6

## 3.9.5

### Patch Changes

- @claudexor/core@3.9.5
- @claudexor/schema@3.9.5
- @claudexor/util@3.9.5

## 3.9.4

### Patch Changes

- @claudexor/core@3.9.4
- @claudexor/schema@3.9.4
- @claudexor/util@3.9.4

## 3.9.3

### Patch Changes

- Updated dependencies
  - @claudexor/schema@3.9.3
  - @claudexor/core@3.9.3
  - @claudexor/util@3.9.3

## 3.9.2

### Patch Changes

- @claudexor/core@3.9.2
- @claudexor/schema@3.9.2
- @claudexor/util@3.9.2

## 3.9.1

### Patch Changes

- @claudexor/core@3.9.1
- @claudexor/schema@3.9.1
- @claudexor/util@3.9.1

## 3.9.0

### Patch Changes

- Updated dependencies [d9cccac]
- Updated dependencies [69500f8]
- Updated dependencies [e39c57b]
- Updated dependencies [fd623ff]
- Updated dependencies [278e436]
  - @claudexor/schema@3.9.0
  - @claudexor/core@3.9.0
  - @claudexor/util@3.9.0

## 3.8.4

### Patch Changes

- @claudexor/core@3.8.4
- @claudexor/schema@3.8.4
- @claudexor/util@3.8.4

## 3.8.3

### Patch Changes

- @claudexor/core@3.8.3
- @claudexor/schema@3.8.3
- @claudexor/util@3.8.3

## 3.8.2

### Patch Changes

- @claudexor/core@3.8.2
- @claudexor/schema@3.8.2
- @claudexor/util@3.8.2

## 3.8.1

### Patch Changes

- 2794ec7: Remove the engine-owned outer Seatbelt wrapper and restore each harness's
  native access policy. Delegated mutating runs now keep stable project identity
  separate from their disposable execution workspace, active requests use
  `readonly`, `workspace_write`, or explicitly trusted `full`, and historical
  outer-confinement artifacts remain readable without enabling new retired-mode
  runs.
- Updated dependencies [ce6dba1]
- Updated dependencies [2794ec7]
  - @claudexor/core@3.8.1
  - @claudexor/schema@3.8.1
  - @claudexor/util@3.8.1

## 3.8.0

### Patch Changes

- Updated dependencies [6054b7d]
  - @claudexor/schema@3.8.0
  - @claudexor/core@3.8.0
  - @claudexor/util@3.8.0

## 3.7.0

### Patch Changes

- @claudexor/core@3.7.0
- @claudexor/schema@3.7.0
- @claudexor/util@3.7.0

## 3.6.0

### Minor Changes

- 895967f: Unified account model (INV-135 rewrite, owner-approved). Every account is a
  named registry row — the separate "default"/"CLI login" account type is gone.
  A detected legacy claude/codex default-store login auto-registers at daemon
  start as the ordinary `<harness>-default` row through a crash-recoverable
  migration (typed per-harness run refusal while incomplete; rollback command
  as the supported downgrade path). Unpinned runs route through a quota-aware
  pool of enabled+ready rows with sticky, disclosed thread bindings; explicit
  pins are strict (typed `subscription_window_exhausted` refusal, no silent
  rotation); pool exhaustion is a typed `credential_pool_exhausted` terminal
  carrying the pool's earliest known reset, and the paid API-key route serves
  it only under the explicit `api_key` preference — never silently under
  `auto` (owner Q3=A). New wire: additive `accountPools` pool
  authority plus `GET /v2/account-pools` (the feature marker) and
  `POST /v2/accounts-migration/rollback`; `harnessAccounts` stays on the wire
  as `[]` for legacy strict clients. Cursor host-Keychain logins are retired:
  every cursor account lives in an isolated vendor file-store row, and
  `auth login` becomes bootstrap sugar into the `<harness>-default` row.
  Deleting a row is provable (typed retryable error on partial cleanup) and
  retires migrated legacy aliases in the same operation.

### Patch Changes

- Updated dependencies [895967f]
  - @claudexor/schema@3.6.0
  - @claudexor/core@3.6.0
  - @claudexor/util@3.6.0

## 3.5.0

### Patch Changes

- Updated dependencies [2316ef8]
  - @claudexor/util@3.5.0
  - @claudexor/core@3.5.0
  - @claudexor/schema@3.5.0

## 3.4.2

### Patch Changes

- @claudexor/core@3.4.2
- @claudexor/schema@3.4.2
- @claudexor/util@3.4.2

## 3.4.1

### Patch Changes

- @claudexor/core@3.4.1
- @claudexor/schema@3.4.1
- @claudexor/util@3.4.1

## 3.4.0

### Patch Changes

- @claudexor/core@3.4.0
- @claudexor/schema@3.4.0
- @claudexor/util@3.4.0

## 3.3.16

### Patch Changes

- @claudexor/core@3.3.16
- @claudexor/schema@3.3.16
- @claudexor/util@3.3.16

## 3.3.15

### Patch Changes

- @claudexor/core@3.3.15
- @claudexor/schema@3.3.15
- @claudexor/util@3.3.15

## 3.3.14

### Patch Changes

- @claudexor/core@3.3.14
- @claudexor/schema@3.3.14
- @claudexor/util@3.3.14

## 3.3.13

### Patch Changes

- @claudexor/core@3.3.13
- @claudexor/schema@3.3.13
- @claudexor/util@3.3.13

## 3.3.12

### Patch Changes

- @claudexor/core@3.3.12
- @claudexor/schema@3.3.12
- @claudexor/util@3.3.12

## 3.3.0

### Patch Changes

- @claudexor/core@3.3.0
- @claudexor/schema@3.3.0
- @claudexor/util@3.3.0

## 3.2.1

### Patch Changes

- @claudexor/core@3.2.1
- @claudexor/schema@3.2.1
- @claudexor/util@3.2.1

## 3.2.0

### Patch Changes

- Detect typed Git capability and stub repositories before workspace operations, and preserve that truth through thread workspace creation and initialization.
- @claudexor/core@3.2.0
- @claudexor/schema@3.2.0
- @claudexor/util@3.2.0

## 3.1.2

### Patch Changes

- Updated dependencies
  - @claudexor/core@3.1.2
  - @claudexor/schema@3.1.2
  - @claudexor/util@3.1.2

## 3.1.1

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @claudexor/core@3.1.1
  - @claudexor/schema@3.1.1
  - @claudexor/util@3.1.1

## 3.1.0

### Patch Changes

- Updated dependencies [c3b7ece]
- Updated dependencies [6e36993]
  - @claudexor/schema@3.1.0
  - @claudexor/core@3.1.0
  - @claudexor/util@3.1.0

## 3.0.3

### Patch Changes

- @claudexor/core@3.0.3
- @claudexor/schema@3.0.3
- @claudexor/util@3.0.3

## 3.0.0

### Patch Changes

- @claudexor/core@3.0.0
- @claudexor/schema@3.0.0
- @claudexor/util@3.0.0

## 2.1.3

### Patch Changes

- @claudexor/core@2.1.3
- @claudexor/schema@2.1.3
- @claudexor/util@2.1.3

## 2.1.2

### Patch Changes

- @claudexor/core@2.1.2
- @claudexor/schema@2.1.2
- @claudexor/util@2.1.2

## 2.1.1

### Patch Changes

- @claudexor/core@2.1.1
- @claudexor/schema@2.1.1
- @claudexor/util@2.1.1

## 2.1.0

### Patch Changes

- Updated dependencies
- Updated dependencies [0fc050b]
  - @claudexor/schema@2.1.0
  - @claudexor/core@2.1.0
  - @claudexor/util@2.1.0

## 2.0.2

### Patch Changes

- @claudexor/core@2.0.2
- @claudexor/schema@2.0.2
- @claudexor/util@2.0.2

## 2.0.1

### Patch Changes

- @claudexor/core@2.0.1
- @claudexor/schema@2.0.1
- @claudexor/util@2.0.1

## 2.0.0

### Patch Changes

- @claudexor/core@2.0.0
- @claudexor/schema@2.0.0
- @claudexor/util@2.0.0

## 0.15.0

See the root CHANGELOG.md v0.15.0 entry (stabilization program release: concept freeze, model governance, run honesty, routing/output reality, per-commit review gate, MCP/ACP surface upgrade + integration suite).

## 0.14.1

### Patch Changes

- Updated dependencies
  - @claudexor/core@0.14.1
  - @claudexor/schema@0.14.1
  - @claudexor/util@0.14.1

## 0.14.0

### Patch Changes

- @claudexor/core@0.14.0
- @claudexor/schema@0.14.0
- @claudexor/util@0.14.0

## 0.13.3

### Patch Changes

- @claudexor/core@0.13.3
- @claudexor/schema@0.13.3
- @claudexor/util@0.13.3

## 0.12.1

### Patch Changes

- @claudexor/core@0.12.1
- @claudexor/schema@0.12.1
- @claudexor/util@0.12.1
