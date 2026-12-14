---
"@claudexor/cli": patch
---

On Windows, a vendor install or update command now searches SystemRoot's System32, Windows, Wbem and Windows PowerShell folders before the inherited PATH, after the command's declared values. Started from Git Bash or another MSYS PATH, Codex's installer therefore runs System32's `tar` instead of GNU tar, which reads its `C:\…` archive path as a remote host and left the install without its package (#680). Every spelling of PATH becomes one `PATH`; the other entries, quoted ones included, keep their text and order, and duplicates of the system folders are dropped. Without an absolute SystemRoot or windir nothing changes. Program selection, version probes and runs keep the inherited order, and a receipt command still lists only the declared env values.
