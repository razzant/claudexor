---
"@claudexor/schema": patch
"@claudexor/daemon": patch
"@claudexor/cli": patch
---

`claudexor daemon floor [--json]` reads the data root's recorded serving floor without a daemon, token or writer lease, also when an external application owns the daemon lifecycle. It reads the barrier record at the root's canonical default writer address (never a `CLAUDEXOR_DAEMON_SOCK` spelling) and answers `recorded` with the floor and writer epoch, `none_recorded` (`data_root_absent`, `marker_absent` or `vacant`) or `unreadable` (`unsafe_path`, `invalid_marker`, `unsupported_epoch`, `served_without_floor`, `vacant_with_floor`). The schema package defines these answers once (`RootAuthorityFloor`), and the JSON output is the generated `DaemonFloorResponse` schema; the CLI checks every answer against it before printing. A missing root counts as absent only when its nearest existing parent resolves to a directory; a dangling or unreadable parent is `unsafe_path`. The query creates, migrates and advances nothing, prints no path and exits 0 for every typed answer. Older runtimes reject the subcommand as a usage error (exit 2), which is unknown, never "no floor".
