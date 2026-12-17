#!/usr/bin/env python3
"""Qualify a Claudexor runtime upgrade and its restore-back on synthetic state.

 rehearsal.py (Python 3.9+, standard library only; disposable Linux test host only)

WHAT IT DOES
  Two unpacked runtime closures (old = 6.7.0, new = the 6.8.0 candidate) are driven only
  through their own CLI. The old build creates a store in a fresh config root, the new
  build migrates it, and the old build must then fail to serve it twice:
    4a. on the real migrated root, refused by the serving floor, with no answering daemon;
    4b. on a throwaway copy whose marker still carries the pre-migration floor (the state a
        crash between the store migration and the floor advance leaves), the daemon COMES UP
        (exit 0, ready) in `recovery_only`. That successful start is a refusal of the product
        only if its genuine reason is proven: the daemon log names the unsupported newer
        schema, and the old build's OWN CLI then refuses product work with
        `daemon_recovery_only`. That refusal is raised by the CLI's own admission after its
        handshake (ensureDaemon in daemon-run.ts); one CLI call cannot prove whether an HTTP
        request followed, so the step claims the CLI refusal and nothing about a route.
  Compare the stopped SQLite main file and WAL (including WAL absence) around the refusals.
  This checks final file bytes, not intervening writes. Restore the pre-upgrade copy to its
  original absolute paths and prove the old build serves the same record again.

WHAT IT NEVER DOES
  Opening a store in place (SQL runs on throwaway copies), looking up or signalling a process
  (the product `daemon stop` is the only stop), network, accounts, real user data.

HOW THE CLI IS CALLED (contracts read from both source trees, v6.7.0 and the 6.8.0 candidate)
  * The config root is addressed ONLY by the environment (`CLAUDEXOR_CONFIG_DIR`, set on each
    child). It is never a command-line argument: `--json` is a BOOLEAN flag, so a token after
    it becomes a positional, and `project register` / `project list` refuse any extra
    positional (`args._.length` checks in project-command.ts).
  * `--json` prints ONE pretty multi-line JSON object on stdout, including a typed failure
    envelope (`renderCliFailure`). Non-JSON failures use stderr. The whole stdout is parsed
    first; the last line is only a fallback for `--json-stream` output.
  * A runtime closure has no `claudexord.js` beside the CLI bundle: the CLI's default daemon
    entry is `./claudexord.js` relative to its own file. The daemon is therefore started
    through the explicit `CLAUDEXOR_DAEMON_ENTRY` pointing at `claudexord.bundle.cjs`.
  * `daemon start` waits up to 90 s for NORMAL admission and still exits 0 with
    `servingMode: "recovery_only"` when the daemon only serves recovery.
  * A successful `daemon start --json` carries `ready`, `servingMode`, and the `pid`
    and `socket` of the daemon it brought up. `alreadyRunning` is printed only when
    a daemon was already serving (then `pid` is null). An absent flag or explicit
    false is required for a fresh start.
  * `daemon status --json` on a root no daemon serves answers exit 1 with the CLI's
    failure envelope: `daemon not initialized — run: claudexor daemon start` when no
    token is readable, else `claudexord not reachable (daemon RPC unavailable
    (claudexor.health))` without a code. The status command wraps the RPC error in
    a plain Error. A timeout is a different message. The status check confirms CLI
    nonresponse; it is not independent proof of exit.

  * A floor refusal happens before the daemon opens its log: the evidence is the CLI failure
    envelope (`daemon_start_failed`, `context.failure.kind = preclaim_exit`, the retained
    pre-authority stderr).
  * `daemon floor [--json]` exists only in the 6.8.0 candidate: a read of the recorded serving
    floor with no daemon, token or lease, `{ok, status: "recorded", floor, epoch}` on stdout.
  * A product command of a CLI whose daemon is `recovery_only` is refused by that CLI with
    `daemon_recovery_only` after it has re-handshaken for its admission budget (up to 90 s).
  * A preconditions failure does not make a work directory. The launcher emits only a typed
    report; CLI stdout and logs in the work root are private runner evidence.

RUN (disposable OS; nothing here is installed or downloaded)
  python3 rehearsal.py \
    --node /opt/node-v24.24.0-linux-x64/bin/node --expect-node v24.24.0 \
    --old /opt/cx-6.7.0 --new /opt/cx-6.8.0 \
    --old-archive /opt/claudexor-runtime-6.7.0.tar.gz \
    --old-sha256 <sha256 of the 6.7.0 closure> \
    --new-archive /opt/claudexor-runtime-6.8.0.tar.gz --new-sha256 <sha256 of 6.8.0> \
    --work /tmp/cxr
  Exit 0: every step held. Exit 1: first mismatch, followed by owned-daemon cleanup only.
  A typed REHEARSAL_REPORT line includes precondition failures without writing to a refused
  --work. `<work>/logs/` stays on the disposable runner.
  `python3 rehearsal.py --self-check` exercises the rehearsal on an in-process fake CLI.

  Each runtime directory must hold `claudexor.bundle.cjs` and `claudexord.bundle.cjs` (at its
  root, as the runtime archives do, or under `lib/`). The shell must not carry any
  `CLAUDEXOR_*` variable. Children get a clean environment: HOME, TMPDIR and the config root
  are inside `--work`, which must be new or empty and short enough for a Unix socket.

ARCHIVE HELPERS (standard library only; used by the one-use GitHub transport, not by the
rehearsal itself). Every failure is one typed code on stderr; no path, member name or raw
text is printed.)
  python3 rehearsal.py --unzip <artifact.zip> --digest <sha256 of the zip> \
      --names name1,name2 --out <dir>
      The archive digest must match first, then exactly the named top-level members are
      extracted, each present once and regular.
  python3 rehearsal.py --untar <closure.tar.gz> --out <dir>
      Regular files and directories only: symlinks, hard links and devices, duplicate names,
      absolute and parent-traversal entries are refused before anything of them is written.

Every step records its own typed `mismatch` codes (a closed vocabulary of the checks below)
next to its final boolean, so a distilled result can name WHY a step failed without any raw
report, log, path or text.
"""

import argparse
import contextlib
import hashlib
import io
import json
import math
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile
from pathlib import Path

CLI_BUNDLE = "claudexor.bundle.cjs"
DAEMON_BUNDLE = "claudexord.bundle.cjs"
STORE = Path("daemon") / "engine.sqlite"
SIDECARS = ("engine.sqlite-wal", "engine.sqlite-shm")
LOG = Path("daemon") / "claudexord.log"
MARKER = "root-authority-v2.json"
CACHE_FILE = Path(".cache") / "claudexor" / "qa-6.7-to-6.8-sentinel.bin"
APP_ID = 0x4358454E  # PRAGMA application_id of every engine store ("CXEN")
OLD_SCHEMA, NEW_SCHEMA = 8, 9  # PRAGMA user_version at v6.7.0 and at the 6.8.0 candidate
OLD_FLOOR, NEW_FLOOR = "6.7.0", "6.8.0"  # CLAUDEXOR_VERSION of each build = the floor it proves
NEW_TABLES = ("start_claim",)  # the only table schema.ts adds between the two trees
FLOOR_SIGN = "below the proven serving floor"  # root-authority.ts assertRootAuthorityAdmits
SCHEMA_REASON = re.compile(r"SQL startup remains recovery-only:.*store schema unsupported:.*"
                           r"written by a newer engine.*application_id (\d+), user_version (\d+)")
RECOVERY_REFUSAL = "daemon_recovery_only"  # cli-error envelopes and serving-admission.ts
START_MODES = ("normal", "recovery_only")  # servingMode of a `daemon start` answer
UNSTARTED_MESSAGE = "daemon not initialized — run: claudexor daemon start"  # ops-commands.ts: no readable token
UNREACHABLE_MESSAGE = "claudexord not reachable (daemon RPC unavailable (claudexor.health))"  # a dead socket
FLOOR_RECORDED = "recorded"  # `daemon floor` answer for a root a runtime proved it serves
FLOOR_EPOCH = 2
START_READY_TIMEOUT_MS = 90_000  # daemon-run.ts DAEMON_START_READY_TIMEOUT_MS
MEMBER_LIMIT = 1 << 29  # one archive member may not exceed 512 MiB


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def parse_cli_output(stdout):
    """(object, how): the whole stdout when it is one JSON object (the `--json` contract),
    else the last line that is one (`--json-stream`); (None, why) when nothing is."""
    text = (stdout or "").strip()
    if not text:
        return None, "empty"
    try:
        value = json.loads(text)
    except ValueError:
        value = None
    if isinstance(value, dict):
        return value, "json"
    for line in reversed(text.splitlines()):
        try:
            line_value = json.loads(line)
        except ValueError:
            continue
        if isinstance(line_value, dict):
            return line_value, "last-line"
    return None, "unparsed"


def floor_refusal_envelope(answer):
    """True for a `daemon start` failure envelope whose retained pre-authority stderr carries
    the floor refusal (daemon-launch.ts callerError)."""
    if not isinstance(answer, dict) or answer.get("ok") is not False or answer.get("code") != "daemon_start_failed":
        return False
    context = answer.get("context")
    failure = context.get("failure") if isinstance(context, dict) else None
    if not isinstance(failure, dict) or failure.get("kind") != "preclaim_exit":
        return False
    stderr = failure.get("stderr")
    return isinstance(stderr, dict) and stderr.get("kind") == "retained" \
        and FLOOR_SIGN in str(stderr.get("message", ""))


def fresh_start(answer):
    """(servingMode, pid, socket) of a fresh successful `daemon start --json` answer, else
    None. daemon-start-report.ts prints `alreadyRunning` only for an already serving
    daemon: a fresh start omits it. Absent or exactly
    false is fresh; true, null, a string or another value is not a fresh start."""
    if not isinstance(answer, dict) or answer.get("ready") is not True:
        return None
    if answer.get("alreadyRunning", False) is not False:
        return None
    mode, pid, socket = answer.get("servingMode"), answer.get("pid"), answer.get("socket")
    if mode not in START_MODES or type(pid) is not int or pid <= 0 \
            or not isinstance(socket, str) or not Path(socket).is_absolute():
        return None
    return mode, pid, socket


def classify_start(code, answer, text):
    """One named outcome per `daemon start`; anything unrecognised stays `other`/`refused`."""
    if code is None:
        return "timeout"
    if code != 0:
        return "floor_regression" if floor_refusal_envelope(answer) else "refused"
    fresh = fresh_start(answer)
    if fresh:
        return "started" if fresh[0] == "normal" else "recovery_only"
    if isinstance(answer, dict) and answer.get("alreadyRunning") is True:
        return "alive_not_ready"
    return "other"


def offline_answer(result):
    """True when a `daemon status --json` call answered with the CLI's own failure
    envelope for a root no daemon serves (cli-error.ts renderCliFailure: exit 1, ok
    false, exitCode 1, the same text as `message` and `error`): no readable token, or a
    health RPC reported unavailable by the CLI."""
    answer = result["answer"]
    if result["code"] != 1 or not isinstance(answer, dict) or answer.get("ok") is not False \
            or answer.get("exitCode") != 1:
        return False
    message = answer.get("message")
    if not isinstance(message, str) or answer.get("error") != message:
        return False
    return message in (UNSTARTED_MESSAGE, UNREACHABLE_MESSAGE) and "code" not in answer


def status_state(result):
    """What one `daemon status --json` call proves about a root: `running` (the daemon
    answered its health), `offline` (the CLI's own envelope for no serving daemon),
    `timeout`, or `unproven` for anything else."""
    answer = result["answer"]
    if result["code"] == 0 and isinstance(answer, dict) and answer.get("ok") is True:
        return "running"
    if result["code"] is None:
        return "timeout"
    return "offline" if offline_answer(result) else "unproven"


def command_line(node, cli, args, cfg):
    """The argv of one CLI call: the config root travels in the environment only."""
    argv = [str(node), str(cli), *args]
    if str(cfg) in argv:
        raise Fail("config_root_on_command_line")
    return argv


def floor_reading(result):
    """Typed reading of one `daemon floor --json` call (never starts anything)."""
    answer = result["answer"] if isinstance(result["answer"], dict) else None
    if result["code"] != 0 or answer is None or answer.get("ok") is not True:
        return {"read": False, "exit": result["code"]}
    status, floor, epoch = answer.get("status"), answer.get("floor"), answer.get("epoch")
    return {"read": True, "exit": result["code"],
            "status": status if status in ("recorded", "none_recorded", "unreadable") else "other",
            "floor": floor if floor in (OLD_FLOOR, NEW_FLOOR) else None,
            "epoch": epoch if type(epoch) is int else None}


def recorded_floor(reading, floor):
    return reading.get("read") is True and reading.get("status") == FLOOR_RECORDED \
        and reading.get("floor") == floor and reading.get("epoch") == FLOOR_EPOCH


def safe_member_name(name):
    """No absolute path, no drive letter, no backslash, no parent traversal."""
    parts = name.rstrip("/").split("/")
    return bool(name) and not name.startswith("/") and "\\" not in name and ".." not in parts \
        and re.match(r"^[A-Za-z]:", name) is None


def unzip_members(zip_path, digest, names, out_dir):
    """Verify the archive digest, then extract exactly the named top-level members."""
    if not digest or sha256(zip_path) != digest:
        raise Fail("zip_digest_mismatch")
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as archive:
        infos = archive.infolist()
        for name in names:
            hits = [info for info in infos if info.filename == name]
            if len(hits) != 1:
                raise Fail("zip_member_count")
            info = hits[0]
            kind = info.external_attr >> 16  # the Unix mode a zip creator may have stored
            if info.is_dir() or stat.S_ISLNK(kind):
                raise Fail("zip_member_kind")
            if info.file_size > MEMBER_LIMIT:
                raise Fail("zip_member_too_large")
            (out / name).write_bytes(archive.read(info))


def untar(archive_path, out_dir):
    """Regular files and directories only; one unsafe entry refuses the whole archive."""
    root = Path(out_dir)
    root.mkdir(parents=True, exist_ok=True)
    seen = set()
    with tarfile.open(archive_path, "r:gz") as archive:
        # The whole entry table is judged before the first byte is written.
        members = archive.getmembers()
        for member in members:
            if not safe_member_name(member.name):
                raise Fail("tar_entry_name_unsafe")
            normalized = Path(member.name).as_posix()
            if normalized in seen:
                raise Fail("tar_entry_duplicated")
            seen.add(normalized)
            if member.type not in (tarfile.DIRTYPE, tarfile.REGTYPE, tarfile.AREGTYPE):
                raise Fail("tar_entry_kind_unsupported")
        for member in members:
            if member.isdir():
                (root / member.name).mkdir(parents=True, exist_ok=True)
            else:
                target = root / member.name
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, open(target, "wb") as sink:
                    shutil.copyfileobj(source, sink, 1 << 20)
                os.chmod(target, member.mode & 0o777)


def manifest(root, skip_sockets=False):
    """[relative path, kind, mode bits, uid, links, size, digest or link target] of every
    entry under root. Directories are rows too (mode and owner), sockets only when kept."""
    rows = []
    root = Path(root)
    for base, dirs, files in os.walk(root, followlinks=False):
        dirs.sort()
        names = files + [d for d in dirs if os.path.islink(os.path.join(base, d))]
        for name in sorted(names):
            full = Path(base) / name
            info = os.lstat(full)
            kind = ("link" if stat.S_ISLNK(info.st_mode) else "socket" if stat.S_ISSOCK(info.st_mode)
                    else "file" if stat.S_ISREG(info.st_mode) else "other")
            if kind == "socket" and skip_sockets:
                continue
            rows.append([str(full.relative_to(root)), kind, stat.S_IMODE(info.st_mode), info.st_uid,
                         info.st_nlink, info.st_size,
                         os.readlink(full) if kind == "link" else sha256(full) if kind == "file" else ""])
        for name in dirs:
            if not os.path.islink(os.path.join(base, name)):
                info = os.lstat(os.path.join(base, name))
                rows.append([str((Path(base) / name).relative_to(root)), "dir",
                             stat.S_IMODE(info.st_mode), info.st_uid, None, None, ""])
    rows.sort()
    return rows


def copy_tree(source, target):
    """Independent copy: same modes, owned by the copying user, no hard links, symlinks kept as
    links. A live socket file is not data and is skipped (its paths are returned)."""
    skipped = []

    def walk(src, dst):
        os.mkdir(dst)
        for name in sorted(os.listdir(src)):
            s, d = os.path.join(src, name), os.path.join(dst, name)
            info = os.lstat(s)
            if stat.S_ISLNK(info.st_mode):
                os.symlink(os.readlink(s), d)
            elif stat.S_ISDIR(info.st_mode):
                walk(s, d)
            elif stat.S_ISREG(info.st_mode):
                shutil.copy2(s, d, follow_symlinks=False)
            elif stat.S_ISSOCK(info.st_mode):
                skipped.append(os.path.relpath(s, source))
            else:
                raise Fail("source_state_special_file")
        shutil.copystat(src, dst, follow_symlinks=False)  # directory mode last, after its children

    walk(str(source), str(target))
    return skipped


def ownership_problems(root):
    """Why root cannot be an independent, self-owned backup: foreign owner or a hard link."""
    problems = []
    for rel, kind, _mode, uid, links, _size, _extra in manifest(root):
        if kind == "socket":
            continue
        if uid != os.getuid():
            problems.append(f"{rel}: owner uid {uid} is not {os.getuid()}")
        if kind == "file" and links != 1:
            problems.append(f"{rel}: {links} hard links")
    return problems


def same_bytes(path, blob):
    path = Path(path)
    return path.is_file() and path.stat().st_size == len(blob) and path.read_bytes() == blob


def stopped_store_digests(root):
    main = root / STORE
    wal = main.with_name(f"{main.name}-wal")
    return {"main": sha256(main), "wal": sha256(wal) if wal.exists() else None}


class Fail(Exception):
    def __init__(self, code, exit_code=None):
        super().__init__(code)
        self.exit_code = exit_code


class Engine:
    def __init__(self, label, root, node, env, cwd, logs, timeout):
        self.cli = next((p for p in (root / CLI_BUNDLE, root / "lib" / CLI_BUNDLE) if p.is_file()), None)
        self.daemon = next((p for p in (root / DAEMON_BUNDLE, root / "lib" / DAEMON_BUNDLE)
                            if p.is_file()), None)
        if self.cli is None or self.daemon is None:
            raise Fail("runtime_bundle_missing")
        (self.label, self.node, self.cwd, self.logs, self.timeout, self.count) = (
            label, node, cwd, logs, timeout, 0)
        # The closure has no claudexord.js beside the CLI: name the daemon entry explicitly.
        self.env = {**env, "CLAUDEXOR_DAEMON_ENTRY": str(self.daemon)}

    def run(self, *call):
        """One foreground CLI call (`args..., cfg`) addressed to cfg. The config root is set
        only in the child's environment. A timeout ends only the CLI child; a daemon it may
        have detached is left for `daemon stop`."""
        cfg, args = call[-1], [str(part) for part in call[:-1]]
        self.count += 1
        env = {**self.env, "CLAUDEXOR_CONFIG_DIR": str(cfg)}
        try:
            done = subprocess.run(command_line(self.node, self.cli, args, cfg), env=env, cwd=self.cwd,
                                  capture_output=True, text=True, timeout=self.timeout)
            code, out, err = done.returncode, done.stdout, done.stderr
        except subprocess.TimeoutExpired as expired:
            code = None
            out, err = str(expired.stdout or ""), str(expired.stderr or "")
        answer, how = parse_cli_output(out)
        text = out + err
        name = f"{self.count:02d}-{self.label}-{'-'.join(args[:2])}-{Path(cfg).name}.txt"
        (self.logs / name).write_text(f"exit={code}\n--- stdout\n{out}\n--- stderr\n{err}", encoding="utf-8")
        return {"code": code, "answer": answer, "how": how, "text": text}


class Rehearsal:
    def __init__(self, a):
        self.work = Path(a.work).resolve()
        self.home, self.cfg, self.proj = self.work / "home", self.work / "cfg", self.work / "proj"
        self.keep, self.logs, self.tmp = self.work / "backup", self.work / "logs", self.work / "tmp"
        env = {"HOME": str(self.home), "TMPDIR": str(self.tmp), "LANG": "C.UTF-8",
               "PATH": os.environ.get("PATH", os.defpath)}
        self.old = Engine("old", Path(a.old).resolve(), a.node, env, self.home, self.logs, a.timeout)
        self.new = Engine("new", Path(a.new).resolve(), a.node, env, self.home, self.logs, a.timeout)
        self.settle, self.steps, self.ok = a.settle, [], True
        self.phase = "setup"
        self.owner = {}  # config root -> the engine whose daemon last came up there
        self.cache_bytes = b""

    def note(self, name, mismatches, **facts):
        """Callers name failure predicates. Record their true values before aborting the run."""
        if not mismatches:
            raise Fail("step_without_checks")
        failed = sorted(key for key, value in mismatches.items() if value)
        ok = not failed
        self.steps.append({"phase": self.phase, "step": name, "ok": ok, "mismatch": failed, **facts})
        self.ok = self.ok and ok
        print(f"[{'ok' if ok else 'FAIL'}] {self.phase}: {name}", flush=True)
        if not ok:
            raise Fail("step_mismatch")

    def health(self, engine, cfg):
        """Health answer of the daemon on this root's socket, or None when none answers."""
        r = engine.run("daemon", "status", "--json", cfg)
        return r["answer"] if r["code"] == 0 and isinstance(r["answer"], dict) and r["answer"].get("ok") is True else None

    def running(self, engine, cfg):
        return self.health(engine, cfg) is not None

    def floor_answer(self, engine, cfg):
        """The recorded serving floor as the build itself reads it (never starts anything)."""
        return floor_reading(engine.run("daemon", "floor", "--json", cfg))

    def start(self, engine, cfg):
        log = cfg / LOG
        mark = log.stat().st_size if log.is_file() else 0
        r = engine.run("daemon", "start", "--json", cfg)
        r["log_delta"] = log.read_bytes()[mark:].decode(errors="replace") if log.is_file() else ""
        r["outcome"] = classify_start(r["code"], r["answer"], r["text"])
        fresh = fresh_start(r["answer"])
        r["owned"] = r["code"] == 0 and fresh is not None and Path(fresh[2]) == cfg / "daemon" / "claudexord.sock"
        if r["owned"]:
            self.owner[cfg] = engine
        return r

    def stop(self, engine, cfg):
        """Only stop a daemon that our start located inside this root and that still answers."""
        if self.health(engine, cfg) is None or self.owner.get(cfg) is not engine:
            self.note("daemon_stop", {"owned_daemon_not_confirmed_before_stop": True},
                      outcome="not_attempted", exit=None)
        r = engine.run("daemon", "stop", "--json", cfg)
        answer = r["answer"] or {}
        time.sleep(self.settle)
        probe_status = engine.run("daemon", "status", "--json", cfg)
        status = status_state(probe_status)
        outcome = answer.get("outcome")
        if outcome not in ("exited", "killed", "still_alive"):
            outcome = "timeout" if r["code"] is None else "other"
        confirmed = r["code"] == 0 and answer.get("ok") is True and answer.get("stopped") is True
        graceful = confirmed and outcome == "exited"
        if confirmed and outcome in ("exited", "killed"):
            # A failed status probe does not authorize another stop of an already exited owner.
            self.owner.pop(cfg)
        self.note("daemon_stop", {"daemon_still_running": status == "running",
                                  "post_stop_status_timeout": status == "timeout",
                                  "post_stop_status_not_offline": status != "offline",
                                  "exit_not_confirmed": not graceful},
                  outcome=outcome, graceful=graceful, exit=r["code"], post_stop_status=status, status_exit=probe_status["code"])

    def store(self, source):
        """Store facts, read through a throwaway copy; the original is never opened."""
        if not (source / STORE).is_file():
            return {"exists": False}
        scratch = self.tmp / f"store-{time.time_ns()}"
        scratch.mkdir()
        for name in (STORE.name, *SIDECARS):
            if (source / STORE.parent / name).is_file():
                shutil.copy2(source / STORE.parent / name, scratch / name)
        facts = {"engine_sha256": sha256(scratch / STORE.name)}
        try:
            db = sqlite3.connect(str(scratch / STORE.name))
            facts.update(user_version=db.execute("PRAGMA user_version").fetchone()[0],
                         application_id=db.execute("PRAGMA application_id").fetchone()[0],
                         integrity=db.execute("PRAGMA integrity_check").fetchone()[0],
                         tables=sorted(r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")))
            facts["projects"] = [list(r) for r in db.execute("SELECT * FROM project ORDER BY id")]
            db.close()
        except sqlite3.DatabaseError:
            facts["read_error"] = True
        shutil.rmtree(scratch, ignore_errors=True)
        return facts

    @staticmethod
    def floor(cfg):
        markers = list(cfg.rglob(MARKER))
        if len(markers) != 1:
            return None, "marker_count_mismatch"
        info = os.lstat(markers[0])
        private = stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == os.getuid() \
            and info.st_mode & 0o077 == 0  # the marker rule of root-authority.ts readRootAuthority
        if not private:
            raise Fail("marker_not_regular_private_singly_linked")
        return json.loads(markers[0].read_text()).get("floor"), "regular, private, singly linked"

    def listed(self, engine, cfg, project_id):
        """`project list` through engine; it auto-starts a daemon, so it is called only on a root
        whose daemon is already serving."""
        if not self.running(engine, cfg):
            raise Fail("daemon_not_answering_for_project_list")
        result = engine.run("project", "list", "--json", cfg)
        if result["code"] != 0:
            return False
        answer = result["answer"]
        rows = answer.get("projects") if isinstance(answer, dict) else None
        return any(os.path.realpath(str(r.get("root", ""))) == os.path.realpath(str(self.proj))
                   for r in rows or [] if isinstance(r, dict) and r.get("id") == project_id)

    def seed_cache(self):
        """One synthetic file in HOME's cache: the copies must carry it and the restore must
        bring it back."""
        self.cache_bytes = bytes(range(64))
        target = self.home / CACHE_FILE
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(self.cache_bytes)
        os.chmod(target, 0o600)

    def bring_up(self, engine, cfg):
        """Start and prove a normally serving daemon that this call alone brought up. A root
        we initialize here must first give the expected offline response."""
        before = status_state(engine.run("daemon", "status", "--json", cfg))
        if before == "running":
            self.note("daemon_start", {"daemon_already_answering": True},
                      outcome="not_attempted", exit=None, status_before=before)
        elif before != "offline":
            self.note("daemon_start", {"daemon_presence_unproven": True},
                      outcome="not_attempted", exit=None, status_before=before)
        r = self.start(engine, cfg)
        health = self.health(engine, cfg) if r["owned"] else None
        self.note("daemon_start",
                  {"not_started_normal": r["outcome"] != "started",
                   "start_answer_invalid": r["outcome"] == "started" and not r["owned"],
                   "not_healthy_normal": r["owned"] and (health or {}).get("servingMode") != "normal"},
                  outcome=r["outcome"], exit=r["code"])

    def refuse_floor(self, engine, cfg):
        """Old CLI: floor refusal with no answering daemon and unchanged stopped files."""
        before = stopped_store_digests(cfg)
        r = self.start(engine, cfg)
        probe_status = engine.run("daemon", "status", "--json", cfg)
        status = status_state(probe_status)
        self.note("old_start_floor_refused", {"not_a_floor_refusal": r["outcome"] != "floor_regression",
                                             "status_did_not_confirm_nonresponse": status != "offline"},
                  outcome=r["outcome"], exit=r["code"], status_after=status, status_exit=probe_status["code"])
        self.check_stopped_store(cfg, before)

    def check_stopped_store(self, cfg, before):
        after = stopped_store_digests(cfg)
        self.note("stopped_store_unchanged",
                  {"main_changed": before["main"] != after["main"], "wal_changed": before["wal"] != after["wal"]})

    def refuse_schema(self, engine, probe, floor):
        """Old CLI: recovery-only from the new schema, then a typed CLI admission refusal."""
        before = stopped_store_digests(probe)
        probe_floor, _ = self.floor(probe)
        if probe_floor != NEW_FLOOR:
            raise Fail("probe_migrated_marker_mismatch")
        marker = next(probe.rglob(MARKER))
        marker.write_text(json.dumps({**json.loads(marker.read_text()), "floor": floor}) + "\n")
        probe_floor, _ = self.floor(probe)
        reading = self.floor_answer(self.new, probe)
        self.note("probe_floor_read", {"marker_floor_mismatch": probe_floor != floor,
                                      "probe_floor_command_mismatch": not recorded_floor(reading, floor)},
                  floor_command=reading)
        r = self.start(engine, probe)
        self.note("old_start_recovery_only", {"daemon_did_not_come_up_recovery_only": r["outcome"] != "recovery_only",
                                              "start_answer_invalid": not r["owned"]},
                  outcome=r["outcome"], exit=r["code"])
        health = self.health(engine, probe)
        tail = engine.run("daemon", "logs", "--json", probe)
        # Only this launch's log delta can prove the cause. A copied historical tail could
        # match an earlier failure. `daemon logs` is retained privately for corroboration.
        signature = SCHEMA_REASON.search(r["log_delta"])
        schema_reason = signature is not None and tuple(map(int, signature.groups())) == (APP_ID, NEW_SCHEMA)
        # Never auto-start a product command when the recovery-only endpoint is unproven.
        self.note("newer_schema_recovery_reason", {
            "health_not_recovery_only": (health or {}).get("servingMode") != "recovery_only",
            "schema_reason_unproven": not schema_reason},
            exit=tail["code"], user_version=NEW_SCHEMA if schema_reason else None)
        work = engine.run("project", "list", "--json", probe)
        refused = work["code"] not in (0, None) and (work["answer"] or {}).get("code") == RECOVERY_REFUSAL
        self.note("product_cli_refused", {"cli_did_not_refuse_product_work": not refused},
                  exit=work["code"], cli_code=RECOVERY_REFUSAL if refused else None)
        self.stop(engine, probe)
        self.check_stopped_store(probe, before)

    def run(self):
        if (self.cfg / STORE).exists():
            raise Fail("config_root_holds_engine_store")
        # 1. Synthetic state, created and stopped by the old build.
        self.phase = "seed"
        self.bring_up(self.old, self.cfg)
        self.seed_cache()
        register = self.old.run("project", "register", str(self.proj), "--json", self.cfg)
        answer = register["answer"] if isinstance(register["answer"], dict) else {}
        project_id = answer.get("id")
        registered = register["code"] == 0 and bool(project_id)
        listed = bool(project_id) and self.listed(self.old, self.cfg, project_id)
        self.stop(self.old, self.cfg)
        store, (floor, _) = self.store(self.cfg), self.floor(self.cfg)
        rows = store.get("projects", [])
        self.note("seed_store",
                  {"register_refused": not registered, "project_not_listed": not listed,
                   "user_version_not_8": store.get("user_version") != OLD_SCHEMA,
                   "application_id_mismatch": store.get("application_id") != APP_ID,
                   "integrity_not_ok": store.get("integrity") != "ok",
                   "project_row_missing": not any(str(self.proj) in [str(cell) for cell in row] for row in rows),
                   "floor_marker_unreadable": floor is None, "floor_not_6_7_0": floor != OLD_FLOOR},
                  floor=OLD_FLOOR if floor == OLD_FLOOR else None, exit=register["code"],
                  user_version=store.get("user_version"))

        # 2. Independent copy of the complete stopped state: config root and HOME.
        self.phase = "backup"
        problems = ownership_problems(self.cfg) + ownership_problems(self.home)
        self.copy(self.cfg, self.keep / "cfg")
        self.copy(self.home, self.keep / "home")
        original_cfg = manifest(self.cfg, skip_sockets=True)
        same = (original_cfg == manifest(self.keep / "cfg", skip_sockets=True)
                and manifest(self.home, skip_sockets=True) == manifest(self.keep / "home", skip_sockets=True))
        copy_problems = ownership_problems(self.keep)
        leftover_socket = (self.cfg / "daemon" / "claudexord.sock").exists()
        before = self.floor_answer(self.new, self.keep / "cfg")
        self.note("backup_equal",
                  {"source_not_self_owned": problems, "copy_differs": not same,
                   "copy_not_self_owned": copy_problems,
                   "cache_sentinel_not_copied": not same_bytes(self.keep / "home" / CACHE_FILE, self.cache_bytes),
                   "floor_command_before_mismatch": not recorded_floor(before, OLD_FLOOR)},
                  socket_file_left_after_stop=leftover_socket, floor_command=before)

        # 3. The new build migrates the store in place and raises the serving floor.
        self.phase = "upgrade"
        self.bring_up(self.new, self.cfg)
        served = self.listed(self.new, self.cfg, project_id)
        # The old CLI reading the ordinary API of the running new daemon: a read-only fact.
        # The daemon answers, so the old CLI attaches (or gets its typed handshake refusal)
        # and starts nothing.
        skew = self.old.run("project", "list", "--json", self.cfg) if self.running(self.new, self.cfg) else None
        skew_rows = (skew["answer"] or {}).get("projects") if skew and isinstance(skew["answer"], dict) else None
        skew_facts = ({"exit": skew["code"],
                       "listed": any(isinstance(r, dict) and r.get("id") == project_id for r in skew_rows or [])}
                      if skew else {"skipped": "new daemon not answering"})
        self.stop(self.new, self.cfg)
        grown, (new_floor, _) = self.store(self.cfg), self.floor(self.cfg)
        migrated_reading = self.floor_answer(self.new, self.cfg)
        before_tables, after_tables = set(store.get("tables", [])), set(grown.get("tables", []))
        self.note("migrated_store",
                  {"project_not_served_by_new": not served,
                   "old_cli_did_not_list": skew_facts.get("listed") is not True,
                   "old_cli_exit_nonzero": skew_facts.get("exit") != 0,
                   "user_version_not_9": grown.get("user_version") != NEW_SCHEMA,
                   "application_id_mismatch": grown.get("application_id") != APP_ID,
                   "integrity_not_ok": grown.get("integrity") != "ok",
                   "added_tables_unexpected": sorted(after_tables - before_tables) != list(NEW_TABLES),
                   "tables_removed": bool(before_tables - after_tables),
                   "project_rows_changed": grown.get("projects") != store.get("projects"),
                   "floor_not_6_8_0": new_floor != NEW_FLOOR,
                   "floor_command_after_upgrade_mismatch": not recorded_floor(migrated_reading, NEW_FLOOR)},
                  floor=NEW_FLOOR if new_floor == NEW_FLOOR else None, floor_command=migrated_reading,
                  user_version=grown.get("user_version"),
                  added_tables=[table for table in NEW_TABLES if table in after_tables - before_tables],
                  old_cli_against_new_daemon={"exit": skew_facts.get("exit"), "listed": skew_facts.get("listed") is True})

        # 4a. Refused by the floor on the migrated root; 4b. pre-migration floor on a copy.
        self.phase = "floor_refusal"
        self.refuse_floor(self.old, self.cfg)
        self.phase = "schema_refusal"
        probe = self.work / "probe"
        self.copy(self.cfg, probe)
        self.refuse_schema(self.old, probe, floor)

        # 5. The copy returns to its original absolute paths; the migrated state is kept aside.
        self.phase = "restore"
        os.rename(self.cfg, self.work / "migrated-aside")
        os.rename(self.home, self.work / "home-aside")
        self.copy(self.keep / "cfg", self.cfg)
        self.copy(self.keep / "home", self.home)
        restored_store = self.store(self.cfg)
        after = self.floor_answer(self.new, self.cfg)
        self.note("restore_equal",
                  {"config_root_missing": not self.cfg.is_dir(), "home_missing": not self.home.is_dir(),
                   "config_copy_differs": manifest(self.cfg, skip_sockets=True) != original_cfg,
                   "home_copy_differs": manifest(self.home, skip_sockets=True) != manifest(self.keep / "home", skip_sockets=True),
                   "store_digest_differs": restored_store.get("engine_sha256") != store.get("engine_sha256"),
                   "user_version_not_8": restored_store.get("user_version") != OLD_SCHEMA,
                   "cache_sentinel_not_restored": not same_bytes(self.home / CACHE_FILE, self.cache_bytes),
                   "floor_command_after_mismatch": not recorded_floor(after, OLD_FLOOR)},
                  floor_command=after, user_version=restored_store.get("user_version"))

        # 6. The old build serves the restored record.
        self.phase = "old_after_restore"
        self.bring_up(self.old, self.cfg)
        served = self.listed(self.old, self.cfg, project_id)
        self.stop(self.old, self.cfg)
        restored, (restored_floor, _) = self.store(self.cfg), self.floor(self.cfg)
        self.note("restored_old_serves",
                  {"project_not_served": not served,
                   "user_version_not_8": restored.get("user_version") != OLD_SCHEMA,
                   "application_id_mismatch": restored.get("application_id") != APP_ID,
                   "integrity_not_ok": restored.get("integrity") != "ok",
                   "project_rows_changed": restored.get("projects") != store.get("projects"),
                   "floor_changed": restored_floor != floor},
                  floor=OLD_FLOOR if restored_floor == OLD_FLOOR else None, user_version=restored.get("user_version"))

    def copy(self, source, target):
        if target.exists():
            raise Fail("copy_target_exists")
        skipped = copy_tree(source, target)
        if manifest(source, skip_sockets=True) != manifest(target, skip_sockets=True):
            raise Fail("copy_manifest_mismatch")
        return skipped


def preconditions(a):
    for name in ("node", "old", "new", "work", "old_archive", "old_sha256", "new_archive", "new_sha256"):
        if not getattr(a, name):
            raise Fail(f"missing_{name}")
    try:
        a.timeout, a.settle = float(a.timeout or 240), float(a.settle or 3)
    except ValueError as error:
        raise Fail("invalid_timeout_or_settle") from error
    if not (math.isfinite(a.timeout) and a.timeout > START_READY_TIMEOUT_MS / 1000 + 120
            and math.isfinite(a.settle) and a.settle >= 0):
        raise Fail("invalid_timeout_or_settle")
    if sys.platform != "linux":
        raise Fail("disposable_linux_required")
    if any(key.startswith("CLAUDEXOR_") for key in os.environ):
        raise Fail("inherited_claudexor_environment")
    work = Path(a.work).resolve()
    if work.exists() and (not work.is_dir() or any(work.iterdir())):
        raise Fail("work_not_new_or_empty")
    old, new = Path(a.old).resolve(), Path(a.new).resolve()
    if old == new:
        raise Fail("old_new_same_root")
    if any(work == p or work.is_relative_to(p) or p.is_relative_to(work) for p in (old, new)):
        raise Fail("work_overlaps_runtime")
    if len(os.fsencode(str(work / "probe" / "daemon" / "claudexord.sock"))) > 100:
        raise Fail("socket_path_too_long")
    for label in ("old", "new"):
        archive, digest = getattr(a, f"{label}_archive"), getattr(a, f"{label}_sha256")
        try:
            actual = sha256(archive)
        except OSError as error:
            raise Fail(f"{label}_archive_unreadable") from error
        if actual != digest:
            raise Fail(f"{label}_archive_digest_mismatch")
    try:
        node = subprocess.run([a.node, "--version"], capture_output=True, text=True, timeout=30)
    except subprocess.TimeoutExpired as error:
        raise Fail("node_version_timeout") from error
    except OSError as error:
        raise Fail("node_unavailable") from error
    if node.returncode != 0:
        raise Fail("node_version_refused", node.returncode)
    if a.expect_node and node.stdout.strip() != a.expect_node:
        raise Fail("node_version_mismatch", node.returncode)


def error_fact(phase, error):
    if isinstance(error, Fail):
        return {"phase": phase, "code": str(error), "exit": error.exit_code}
    kind = "sqlite_error" if isinstance(error, sqlite3.DatabaseError) else (
        "io_error" if isinstance(error, OSError) else "invalid_evidence")
    return {"phase": phase, "code": kind, "exit": None}


REHEARSAL_ERRORS = (Fail, OSError, ValueError, sqlite3.DatabaseError, KeyError, TypeError, AttributeError)


def rehearse(a, precheck=preconditions, factory=Rehearsal):
    outcome = {"tool": "rehearsal.py", "steps": [], "ok": False}
    rehearsal = None
    phase = "preconditions"
    try:
        precheck(a)
        phase = "setup"
        rehearsal = factory(a)
        for folder in (rehearsal.home, rehearsal.cfg, rehearsal.proj, rehearsal.logs, rehearsal.tmp, rehearsal.keep):
            folder.mkdir(parents=True, exist_ok=True)
        if sha256(rehearsal.old.cli) == sha256(rehearsal.new.cli):
            raise Fail("old_new_same_cli")
        rehearsal.run()
    except REHEARSAL_ERRORS as error:
        outcome["error"] = error_fact(rehearsal.phase if rehearsal else phase, error)
    if rehearsal is not None:
        rehearsal.phase = "cleanup"
        for cfg, engine in list(rehearsal.owner.items()):
            try:
                rehearsal.stop(engine, cfg)
            except REHEARSAL_ERRORS as error:
                outcome.setdefault("cleanup_errors", []).append(error_fact("cleanup", error))
        outcome.update(steps=rehearsal.steps, ok=rehearsal.ok and not ("error" in outcome or "cleanup_errors" in outcome))
    return outcome


def functional_check(base, floor_refusal, schema_log):
    """Drive the production rehearsal callers with canned CLI semantics and synthetic SQLite."""
    from types import SimpleNamespace
    from unittest.mock import patch

    old, new = base / "old", base / "new"
    for root in (old, new):
        root.mkdir()
        (root / CLI_BUNDLE).write_text(root.name)

    def exercise(variant):
        a = SimpleNamespace(old=old, new=new, work=base / variant, node="no-subprocess", timeout=240, settle=0)
        active, calls, tokens, refused, started = {}, [], set(), set(), set()

        class FakeEngine:
            def __init__(self, label, root, *_args):
                self.label, self.cli = label, root / CLI_BUNDLE

            def run(self, *call):
                cfg, args = call[-1], call[:-1]
                assert command_line("no-subprocess", self.cli, list(args), cfg)[-1] == "--json"
                mode = active.get(cfg)
                calls.append((self.label, cfg.name, args[:2]))
                dbpath = cfg / STORE
                marker = dbpath.parent / MARKER

                def reply(exit=0, **payload):
                    return {"code": exit, "answer": payload, "text": ""}

                if args[:2] == ("daemon", "status"):
                    if mode:
                        return reply(ok=True, servingMode=mode)
                    # No daemon serves this root. The CLI's offline envelope, or a bare
                    # non-zero exit that proves nothing about the socket.
                    if variant == "status_crash" or variant == "floor_status_crash" and cfg in refused \
                            or variant == "post_stop_crash" and cfg in started:
                        return reply(1, ok=False)
                    envelope = ({"message": UNREACHABLE_MESSAGE, "error": UNREACHABLE_MESSAGE}
                                if cfg in tokens
                                else {"message": UNSTARTED_MESSAGE, "error": UNSTARTED_MESSAGE})
                    return {"code": 1, "answer": {"ok": False, "exitCode": 1, **envelope}, "text": ""}
                if args[:2] == ("daemon", "floor"):
                    assert self.label == "new"
                    record = json.loads(marker.read_text())
                    mismatch = (variant == "wrong_probe_floor" and cfg.name == "probe"
                                or variant == "wrong_migrated_floor" and record["floor"] == NEW_FLOOR
                                and cfg.name == "cfg")
                    return reply(ok=True, status="recorded", floor="0.0.0" if mismatch else record["floor"],
                                 epoch=record["epoch"])
                if args[:2] == ("daemon", "start"):
                    if variant == "start_timeout":
                        return reply(None)
                    dbpath.parent.mkdir(exist_ok=True)
                    previous_floor = json.loads(marker.read_text())["floor"] if marker.exists() else None
                    if self.label == "old" and previous_floor == NEW_FLOOR:
                        refused.add(cfg)
                        if variant == "floor_wal_change":
                            dbpath.with_suffix(".sqlite-wal").write_bytes(b"unexpected WAL")
                        return reply(1, **floor_refusal)
                    with contextlib.closing(sqlite3.connect(dbpath)) as db:
                        current = db.execute("PRAGMA user_version").fetchone()[0]
                        mode = "normal"
                        if current == 0:
                            db.executescript(f"PRAGMA application_id={APP_ID}; PRAGMA user_version={OLD_SCHEMA};"
                                             "CREATE TABLE project(id TEXT PRIMARY KEY, root TEXT);")
                        elif self.label == "new":
                            assert current == OLD_SCHEMA
                            db.executescript(f"PRAGMA user_version={NEW_SCHEMA}; CREATE TABLE start_claim(id TEXT);")
                        elif current == NEW_SCHEMA:
                            mode = "recovery_only"
                    if mode == "normal":
                        marker.write_text(json.dumps({"floor": NEW_FLOOR if self.label == "new" else OLD_FLOOR,
                                                      "epoch": FLOOR_EPOCH}))
                        marker.chmod(0o600)
                    elif variant != "missing_schema_reason":
                        with (cfg / LOG).open("a") as f:
                            f.write(schema_log)
                    active[cfg] = mode
                    started.add(cfg)
                    tokens.add(cfg)
                    flag = {"alreadyRunning": None} if variant == "malformed_already_running" \
                        else {"alreadyRunning": False} if variant == "explicit_false" else {}
                    return reply(pid=None if variant == "pid_null" else 7, socket=str(cfg / "daemon" / "claudexord.sock"), ready=True,
                                 servingMode=mode, **flag)
                if args[:2] == ("daemon", "stop"):
                    assert mode is not None
                    if variant == "stop_rejected":
                        return reply(1, ok=False, stopped=False, outcome="still_alive")
                    del active[cfg]
                    if cfg.name == "probe" and variant == "schema_wal_change":
                        dbpath.with_suffix(".sqlite-wal").write_bytes(b"unexpected WAL")
                    return reply(ok=True, stopped=True, outcome="killed" if variant == "stop_killed" else "exited")
                if args[:2] == ("daemon", "logs"):
                    return reply(ok=True, log_tail=schema_log)
                if args[:2] == ("project", "list") and mode == "recovery_only":
                    return reply(1, ok=False, code=RECOVERY_REFUSAL)
                assert mode == "normal"
                with contextlib.closing(sqlite3.connect(dbpath)) as db:
                    if args[:2] == ("project", "register"):
                        db.execute("INSERT INTO project VALUES (?, ?)", ("project-1", args[2]))
                        db.commit()
                        return reply(id="project-1")
                    if args[:2] == ("project", "list"):
                        return reply(projects=[{"id": key, "root": root}
                                               for key, root in db.execute("SELECT * FROM project")])
                raise AssertionError(args)

        with patch(f"{__name__}.Engine", FakeEngine), contextlib.redirect_stdout(io.StringIO()):
            report = rehearse(a, precheck=lambda _a: None)
        return report, calls

    report, calls = exercise("happy")
    assert exercise("explicit_false")[0]["ok"]  # also accept an explicit false
    expected = [("seed", "daemon_start"), ("seed", "daemon_stop"), ("seed", "seed_store"),
                ("backup", "backup_equal"), ("upgrade", "daemon_start"), ("upgrade", "daemon_stop"),
                ("upgrade", "migrated_store"), ("floor_refusal", "old_start_floor_refused"),
                ("floor_refusal", "stopped_store_unchanged"), ("schema_refusal", "probe_floor_read"),
                ("schema_refusal", "old_start_recovery_only"), ("schema_refusal", "newer_schema_recovery_reason"),
                ("schema_refusal", "product_cli_refused"), ("schema_refusal", "daemon_stop"),
                ("schema_refusal", "stopped_store_unchanged"), ("restore", "restore_equal"),
                ("old_after_restore", "daemon_start"), ("old_after_restore", "daemon_stop"),
                ("old_after_restore", "restored_old_serves")]
    assert report["ok"] and [(s["phase"], s["step"]) for s in report["steps"]] == expected, report
    assert all(s["ok"] and not s["mismatch"] for s in report["steps"])
    assert [s["outcome"] for s in report["steps"] if s["step"] == "daemon_stop"] == ["exited"] * 4
    assert all(s["post_stop_status"] == "offline" for s in report["steps"] if s["step"] == "daemon_stop")
    assert calls.index(("new", "probe", ("daemon", "floor"))) < calls.index(("old", "probe", ("daemon", "start")))

    for variant, phase, code, mismatch in (
        ("start_timeout", "seed", None, "not_started_normal"),
        ("stop_rejected", "seed", 1, "exit_not_confirmed"),
        ("stop_killed", "seed", 0, "exit_not_confirmed"),
        ("wrong_migrated_floor", "upgrade", None, "floor_command_after_upgrade_mismatch"),
        ("wrong_probe_floor", "schema_refusal", None, "probe_floor_command_mismatch"),
        ("floor_wal_change", "floor_refusal", None, "wal_changed"),
        ("schema_wal_change", "schema_refusal", None, "wal_changed"),
        ("missing_schema_reason", "schema_refusal", 0, "schema_reason_unproven"),
        ("malformed_already_running", "seed", 0, "not_started_normal"),
        ("pid_null", "seed", 0, "not_started_normal"),
        ("status_crash", "seed", None, "daemon_presence_unproven"),
        ("post_stop_crash", "seed", 0, "post_stop_status_not_offline"),
        ("floor_status_crash", "floor_refusal", 1, "status_did_not_confirm_nonresponse"),
    ):
        report, calls = exercise(variant)
        assert not report["ok"] and report["error"]["phase"] == phase, (variant, report)
        failed = next(s for s in report["steps"] if not s["ok"])
        assert mismatch in failed["mismatch"] and failed.get("exit") == code, (variant, failed)
        if variant.startswith("wrong_"):
            assert ("old", "probe", ("daemon", "start")) not in calls
        if variant == "stop_rejected":
            assert failed["outcome"] == "still_alive" and "daemon_still_running" in failed["mismatch"]
        if variant == "stop_killed":
            assert failed["outcome"] == "killed" and "daemon_still_running" not in failed["mismatch"]
            assert failed["post_stop_status"] == "offline"  # the killed daemon's token outlived it
    absent = base / "not-created"
    report = rehearse(SimpleNamespace(node=None, work=absent))
    assert report["error"] == {"phase": "preconditions", "code": "missing_node", "exit": None}
    assert not report["ok"] and report["steps"] == [] and not absent.exists()


def self_check():
    """The output contracts this script relies on, on local samples only."""
    assert parse_cli_output('{\n  "ok": true,\n  "ready": true\n}\n') == ({"ok": True, "ready": True}, "json")
    assert parse_cli_output('{"a":1}\n{"b":2}\n') == ({"b": 2}, "last-line")
    assert parse_cli_output("note: x\n\n") == (None, "unparsed")
    assert parse_cli_output("") == (None, "empty")
    refusal = {"ok": False, "code": "daemon_start_failed", "context": {"failure": {
        "kind": "preclaim_exit", "exitCode": 1, "stderr": {"kind": "retained", "message": "x below the proven serving floor y"}}}}
    assert classify_start(1, refusal, "") == "floor_regression"
    assert classify_start(1, {"code": "daemon_entry_missing"}, "") == "refused"
    sock = "/tmp/cxr/cfg/daemon/claudexord.sock"
    fresh = {"pid": 7, "socket": sock, "ready": True, "servingMode": "recovery_only"}
    assert classify_start(0, fresh, "") == "recovery_only"  # the real fresh-start shape: no `alreadyRunning`
    assert classify_start(0, {**fresh, "servingMode": "normal", "alreadyRunning": False}, "") == "started"
    assert classify_start(0, {**fresh, "alreadyRunning": True}, "") == "alive_not_ready"
    assert classify_start(0, {**fresh, "servingMode": "normal", "alreadyRunning": "false"}, "") == "other"
    for malformed in (None, {}, {**fresh, "pid": None}, {**fresh, "pid": True}, {**fresh, "socket": "relative.sock"},
                      {**fresh, "ready": "yes"}, {**fresh, "servingMode": "other"}):
        assert fresh_start(malformed) is None, malformed
    assert fresh_start(fresh) == ("recovery_only", 7, sock)
    assert classify_start(None, None, "") == "timeout"
    assert classify_start(1, None, "daemon exited before it became ready; x below the proven serving floor 6.8.0") == "refused"
    # The refusal envelope of a CLI admitted against a recovery-only daemon.
    assert floor_refusal_envelope({"code": "daemon_recovery_only"}) is False
    assert classify_start(1, {"ok": False, "code": RECOVERY_REFUSAL}, "") == "refused"

    # `daemon status` without a serving daemon: only the CLI's own envelope is read as offline.
    assert status_state({"code": 1, "answer": {"ok": False, "exitCode": 1,
                                               "message": UNREACHABLE_MESSAGE, "error": UNREACHABLE_MESSAGE}}) == "offline"
    assert status_state({"code": 1, "answer": {"ok": False, "exitCode": 1, "message": UNSTARTED_MESSAGE,
                                               "error": UNSTARTED_MESSAGE}}) == "offline"
    unreachable = {"ok": False, "exitCode": 1, "message": UNREACHABLE_MESSAGE, "error": UNREACHABLE_MESSAGE}
    for unproven in ({"code": 1, "answer": {"ok": False}}, {"code": 1, "answer": None}, {"code": 0, "answer": None},
                     {"code": 2, "answer": {**unreachable, "code": "daemon_unavailable"}},
                     {"code": 1, "answer": {**unreachable, "code": "unexpected"}},
                     {"code": 1, "answer": {**unreachable, "error": "other text"}},
                     {"code": 1, "answer": {**unreachable, "code": "daemon_busy",
                                            "message": "claudexord not reachable (daemon RPC timeout (claudexor.health))"}},
                     {"code": 1, "answer": {**unreachable, "code": "daemon_unavailable",
                                            "message": "claudexord not reachable (handshake refused)"}},
                     {"code": 1, "answer": {**unreachable, "message": UNSTARTED_MESSAGE, "code": "daemon_unavailable"}}):
        assert status_state(unproven) == "unproven", unproven
    assert status_state({"code": 0, "answer": {"ok": True, "servingMode": "normal"}}) == "running"

    # The config root never travels on the command line.
    argv = command_line("node", "cli", ["daemon", "status", "--json"], "/tmp/cxr/cfg")
    assert argv == ["node", "cli", "daemon", "status", "--json"] and "/tmp/cxr" not in " ".join(argv)
    try:
        command_line("node", "cli", ["daemon", "status", "--json", "/tmp/cxr/cfg"], "/tmp/cxr/cfg")
        raise AssertionError("a config root on the command line must be refused")
    except Fail as error:
        assert str(error) == "config_root_on_command_line"

    # `daemon floor` answers: recorded, and every way a reading can fail to be one.
    assert recorded_floor(floor_reading({"code": 0, "answer": {"ok": True, "status": "recorded", "floor": "6.8.0", "epoch": 2}}), "6.8.0")
    assert not recorded_floor(floor_reading({"code": 0, "answer": {"ok": True, "status": "recorded", "floor": "6.8.0", "epoch": 2}}), "6.7.0")
    assert not recorded_floor(floor_reading({"code": 0, "answer": {"ok": True, "status": "unreadable", "reason": "unsafe_path"}}), "6.8.0")
    assert not recorded_floor(floor_reading({"code": 1, "answer": None}), "6.8.0")

    # The log line the old daemon writes for a newer store, reconstructed from its source.
    log = ("SQL startup remains recovery-only: StoreSchemaUnsupportedError: engine store schema unsupported: "
           f"the database was written by a newer engine (application_id {APP_ID}, user_version {NEW_SCHEMA})\n")
    assert tuple(map(int, SCHEMA_REASON.search(log).groups())) == (APP_ID, NEW_SCHEMA)

    assert safe_member_name("lib/x.js") and safe_member_name("./lib") and not safe_member_name("/etc/passwd") \
        and not safe_member_name("../x") and not safe_member_name("a/../../x") and not safe_member_name("C:\\x")

    def failure(call):
        try:
            call()
            return None
        except Fail as error:
            return str(error)

    with tempfile.TemporaryDirectory(prefix="rehearsal-selfcheck-", dir=Path.cwd()) as folder:
        src, dst = Path(folder) / "src", Path(folder) / "dst"
        (src / "daemon").mkdir(parents=True)
        (src / "daemon" / "engine.sqlite").write_bytes(b"synthetic store")
        os.chmod(src / "daemon" / "engine.sqlite", 0o600)
        (src / "home-link").symlink_to("daemon")
        os.chmod(src / "daemon", 0o700)
        assert copy_tree(src, dst) == []
        assert manifest(src) == manifest(dst)
        assert ownership_problems(dst) == []
        (dst / "daemon" / "engine.sqlite").write_bytes(b"changed")
        assert manifest(src) != manifest(dst)

        base = Path(folder)
        # A zip whose digest must match, with exactly the named top-level members.
        zip_path, out = base / "artifact.zip", base / "unzipped"
        with zipfile.ZipFile(zip_path, "w") as archive:
            archive.writestr("closure.tar.gz", b"tarball")
            archive.writestr("SUMS", b"sums")
            archive.writestr("manifest.json", b"{}")
        good = sha256(zip_path)
        assert failure(lambda: unzip_members(zip_path, "0" * 64, ["closure.tar.gz"], out)) == "zip_digest_mismatch"
        assert failure(lambda: unzip_members(zip_path, good, ["closure.tar.gz", "missing"], out)) == "zip_member_count"
        unzip_members(zip_path, good, ["closure.tar.gz", "SUMS"], out)
        assert sorted(p.name for p in out.iterdir()) == ["SUMS", "closure.tar.gz"]
        # A zip symlink member is refused by kind.
        link_zip = base / "link.zip"
        with zipfile.ZipFile(link_zip, "w") as archive:
            info = zipfile.ZipInfo("closure.tar.gz")
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(info, "elsewhere")
        assert failure(lambda: unzip_members(link_zip, sha256(link_zip), ["closure.tar.gz"], base / "link-out")) == "zip_member_kind"

        # A tarball of regular files and directories extracts; any other entry kind, an unsafe
        # name or a duplicate is refused before anything of that archive is written.
        def entry(name, kind):
            info = tarfile.TarInfo(name)
            info.size = 3 if info.isreg() else 0
            if kind == "dir":
                info.type, info.mode = tarfile.DIRTYPE, 0o755
            elif kind == "symlink":
                info.type, info.linkname = tarfile.SYMTYPE, "top.txt"
            elif kind == "hardlink":
                info.type, info.linkname = tarfile.LNKTYPE, "top.txt"
            return info

        def build(path, extras):
            with tarfile.open(path, "w:gz") as archive:
                for info in (entry("top.txt", "regular"), *extras):
                    archive.addfile(info, io.BytesIO(b"abc") if info.isreg() else None)

        plain = base / "plain.tar.gz"
        build(plain, [entry("lib", "dir"), entry("lib/claudexor.bundle.cjs", "regular")])
        untar(plain, base / "untarred")
        extracted = base / "untarred" / "lib" / "claudexor.bundle.cjs"
        assert extracted.read_bytes() == b"abc" and stat.S_IMODE(os.stat(extracted).st_mode) == 0o644 \
            and stat.S_IMODE(os.stat(base / "untarred" / "lib").st_mode) == 0o755
        for name, bad, code in (("symlink", entry("lib/alias", "symlink"), "tar_entry_kind_unsupported"),
                               ("hardlink", entry("lib/alias", "hardlink"), "tar_entry_kind_unsupported"),
                               ("escape", entry("../escape", "regular"), "tar_entry_name_unsafe"),
                               ("duplicate", entry("top.txt", "regular"), "tar_entry_duplicated"),
                               ("alias_duplicate", entry("./top.txt", "regular"), "tar_entry_duplicated")):
            path = base / f"{name}.tar.gz"
            build(path, [bad])
            target = base / f"{name}-out"
            assert failure(lambda: untar(path, target)) == code, name
            assert not target.exists() or not any(target.iterdir()), name
        assert not (base / "escape").exists()

        functional_check(base, refusal, log)
    print("self-check: PASS (CLI contracts, copy and archives; full rehearsal and refusal controls on an in-process fake)")


def main():
    parser = argparse.ArgumentParser(description="Qualify a Claudexor runtime upgrade and its restore-back on synthetic state.")
    for name in ("--node --old --new --work --old-archive --old-sha256 --new-archive --new-sha256".split()
                 + ["--expect-node", "--timeout", "--settle", "--unzip", "--untar", "--digest", "--names", "--out"]):
        parser.add_argument(name, help=name)
    parser.add_argument("--self-check", action="store_true", help="check the output contracts on local samples and exit")
    a = parser.parse_args()
    if a.self_check:
        self_check()
        return 0
    try:
        if a.unzip or a.untar:
            if bool(a.unzip) == bool(a.untar) or not a.out:
                raise Fail("one archive helper and --out are required")
            if a.unzip:
                if not (a.digest and a.names):
                    raise Fail("--unzip needs --digest and --names")
                unzip_members(a.unzip, a.digest, a.names.split(","), a.out)
            else:
                untar(a.untar, a.out)
            return 0
    except (Fail, OSError, ValueError, zipfile.BadZipFile, tarfile.TarError) as error:
        print(f"FAIL: {error if isinstance(error, Fail) else 'archive_unreadable'}", flush=True)
        return 1
    outcome = rehearse(a)
    print("REHEARSAL_REPORT " + json.dumps(outcome, separators=(",", ":")), flush=True)
    print("RESULT:", "PASS" if outcome["ok"] else "FAIL", flush=True)
    return 0 if outcome["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
