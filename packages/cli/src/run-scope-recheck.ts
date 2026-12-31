/**
 * The second look at what a dead daemon's runs left in ONE folder, taken when a start is
 * about to give that folder to another agent (`reused-folder.ts`). The daemon start ends
 * such processes (`run-scope-start.ts`), but a busy machine may not let it finish, and
 * nobody else in this daemon's life looks at the rows it could not settle.
 *
 * Only rows an earlier life opened are candidates, and only those of this very folder. A row
 * names each folder its run worked in as the disk calls it, or as it was given until the disk
 * told; for an older engine's row, which names none, the caller tells them by the run's own
 * records. A run that may have worked here, for all that could be learned now, is answered as one
 * that did, with no process. Without a candidate, no process is read; with no earlier row at all,
 * the disk is not asked either. ONE absolute deadline covers the whole check: placing older rows,
 * resolving names, asking whether a row's daemon still runs, and every reap. Past it, and once the
 * start that asked is stopped, nothing more is read or signalled; what a stopped start found is
 * recorded only as far as it was proven. The reaps are ordinary ones, by measured identity:
 * nothing is ended by its folder, its name or its number.
 */
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  createScopeCensusReader,
  mapBounded,
  ScopeReaper,
  scopeReapDeadlineMs,
  waitForRead,
  type KnownProcessIdentity,
  type ProcessTableReader,
  type ScopeCensusReader,
  type ScopeReapOutcome,
} from "@claudexor/core";
import { absentPath, placedLikeCopy } from "@claudexor/workspace";
import {
  keepingProven,
  reapRow,
  type RunScopeEntry,
  type ScopeReap,
} from "./run-scope-index-rows.js";
import { boundedRows, RowProof, sharedLook, type RowObserver } from "./run-scope-start.js";

/** Questions the disk may leave open, of all checks together: each keeps a thread of the daemon. */
const ASKED_AT_ONCE = 2;

/** An earlier run the check could not clear. */
export interface UnclearedRun {
  runId: string;
  /** Processes proven to be the run's that could not be confirmed stopped. None: nobody of
   * it was found, but the look for them could not finish, or whether it worked in this folder
   * could not be told. */
  pids: number[];
}

/** The folders a run worked in that a later start may be given. */
export interface PlacedRun {
  /** Those its request tells at once: none for a run that only had copies of its own. */
  folders: readonly string[];
  /** Where it worked instead if it was only to read, which its request left to `more`. */
  mayHaveRead?: string;
  /** Reads what its own files add, if there are any: null when no record tells, a rejection
   * when that cannot be read now. */
  more?: (going: () => boolean) => Promise<readonly string[] | null>;
}

/** Tells them, by run id, for runs whose rows do not: nothing for one no record tells about.
 * Like `more`, it reads only while `going`. */
export type PlaceUnrecorded = (
  runIds: readonly string[],
  going: () => boolean,
) => ReadonlyMap<string, PlacedRun>;

export interface FolderRecheckDeps {
  /** The start that asks: the check ends with it. */
  signal: AbortSignal;
  deadlineMs: number;
  place?: PlaceUnrecorded;
  /** Whether the daemon that opened a row still runs; null when that cannot be read. */
  ownerLive: (owner: KnownProcessIdentity | null) => Promise<boolean | null>;
  /** The rows of the index as it is now. */
  entries: () => readonly RunScopeEntry[];
  reap?: ScopeReap;
  /** Null, like the census, on a host without one (Windows): nothing is checked there. */
  table: ProcessTableReader | null;
  census?: ScopeCensusReader | null;
  /** Retire or keep the row by its outcome. */
  record: (entry: RunScopeEntry, outcome: ScopeReapOutcome) => void;
  /** Write the rows as they are now: whether that is on disk. Never throws. */
  publish: (what: string) => Promise<boolean>;
  log: (message: string) => void;
}

/** A look at a row is shared as a whole (`Look`), never its reap with one of another caller. */
const ownReap: ScopeReap = (opts) => new ScopeReaper().reap(opts);

/** A path as it was given, tidied only where its text can tell: `link/..` is the parent of
 * what the link points at, which only the disk knows. */
const asGiven = (path: string): string => (path.split(sep).includes("..") ? path : resolve(path));

/** A folder as the disk knows it: its one path, and which directory that is, because two paths can
 * be one directory without any link (a macOS firmlink). No `id`: the disk did not tell which, or
 * there is none (`gone`). */
interface OnDisk {
  path: string;
  id?: string;
  gone?: true;
}

/** What does not exist keeps its name under its parent. Not `..`, though: where that leads is told
 * by the link before it, which is gone then. Rejects when the disk does not tell the path.
 * Asynchronous: an offline volume holds this read, never the daemon. */
async function onDisk(folder: string, going: () => boolean): Promise<OnDisk> {
  let path: string;
  try {
    path = await realpath(folder);
  } catch (error) {
    const [parent, name] = [dirname(folder), basename(folder)];
    if (!absentPath(error) || parent === folder || name === ".." || !going()) throw error;
    return { path: join((await onDisk(parent, going)).path, name), gone: true };
  }
  const at = going() && (await stat(path, { bigint: true }).catch(() => undefined));
  return at && at.ino && at.isDirectory() ? { path, id: `${at.dev}:${at.ino}` } : { path };
}

/** Whether the folder of a start is this one of a run. Null when that is not told: their paths
 * differ, and which directory one of them is, is unknown. One that is gone may have been moved to
 * where the start is, except a copy of the engine's own: that was removed. */
function sameFolder(start: OnDisk, run: OnDisk): boolean | null {
  if (start.path === run.path) return true;
  if (run.id) return start.id ? start.id === run.id : start.gone ? false : null;
  return run.gone && placedLikeCopy(run.path) && !placedLikeCopy(start.path) ? false : null;
}

/** From now on the row calls the folder `name` as the disk does. Whether it did not already. */
function renamed(row: RunScopeEntry, name: string, canonical: string): boolean {
  if (canonical === name || !row.folders?.includes(name)) return false;
  row.folders = [...new Set(row.folders.map((it) => (it === name ? canonical : it)))];
  return true;
}

/** What is left of a check's one deadline. */
interface Budget {
  /** Aborted by the deadline and by the stop of the start that asks. */
  over: AbortSignal;
  left: () => number;
  going: () => boolean;
}

/** What the disk was asked and has not answered yet, by what it is about. `turn` ends with the
 * answer, or when whoever asked gives up (`over`). */
const asking = new Map<string, { over: AbortSignal; turn: Promise<unknown> }>();

/** Ask the disk as soon as there is a place. A question keeps its place until it is answered, also
 * when nobody waits for that any more. Rejects at once when only such questions are in the way: a
 * volume that is away must not hold up one start after the other. */
async function askDisk<T>(
  about: string,
  question: () => Promise<T>,
  { over, going }: Pick<Budget, "over" | "going">,
): Promise<T> {
  while (asking.has(about) || asking.size >= ASKED_AT_ONCE) {
    const awaited = [...asking.values()].filter((other) => !other.over.aborted);
    if (asking.get(about)?.over.aborted || awaited.length === 0)
      throw new Error("the disk has not answered earlier questions");
    await waitForRead(Promise.race(awaited.map((other) => other.turn)), over);
  }
  if (!going()) throw new Error("there was no time to ask the disk");
  const answer = question();
  const told = waitForRead(answer, over);
  asking.set(about, { over, turn: told.catch(() => {}) });
  const answered = () => void asking.delete(about);
  answer.then(answered, answered);
  return told;
}

/** Record on a run's row a folder it works in: as it is given at once, and as the disk calls it
 * as soon as that is told, which no start waits for. */
export async function nameFolder(
  entry: RunScopeEntry,
  folder: string,
  publish: FolderRecheckDeps["publish"],
  requireDurable = false,
): Promise<void> {
  const [given, what] = [asGiven(folder), `folder of ${entry.run_id}`];
  if (!entry.folders?.includes(given)) {
    entry.folders = [...(entry.folders ?? []), given];
    const over = AbortSignal.timeout(scopeReapDeadlineMs());
    const rename = async () => {
      if (renamed(entry, given, (await onDisk(given, () => true)).path)) void publish(what);
    };
    // Untold, the name stays as it was given.
    askDisk(given, rename, { over, going: () => !over.aborted }).catch(() => {});
  } else if (!requireDurable) return;
  // A parallel caller or immediate retry can see an in-memory name whose
  // write is pending or failed. Only the publisher can confirm its revision.
  if (!(await publish(what)) && requireDurable)
    throw new Error(`Could not record Windows Job ${what} before launch`);
}

/** Only this row's first read uses the shared answer. */
function firstThen<A extends unknown[], T>(
  first: () => Promise<T>,
  own: (...args: A) => Promise<T>,
): (...args: A) => Promise<T> {
  let asked = false;
  return (...args) => {
    if (asked) return own(...args);
    asked = true;
    return first();
  };
}

/** What a look at a row came to. */
interface Seen {
  /** The pids of `UnclearedRun`, or null for a row there is nothing to say about. */
  pids: number[] | null;
  /** Its start was stopped before the end, or it ran out of time with nobody found. */
  cut: boolean;
}

/** One start's look at a row. Another start that reaches the row meanwhile takes over its answer:
 * by a look of its own it could retire the row while this one knows a process of it. */
interface Look {
  over: AbortSignal;
  proven: RowProof;
  answer: Promise<Seen>;
}

/** Keep one destination for pending peer lists until the last participant
 * leaves, including the gap between a cut look and its successor. */
interface SharedRow extends RowObserver {
  users: number;
  look?: Look;
}
const looks = new WeakMap<RunScopeEntry, SharedRow>();

/** The answer of another start's look, or whom that has proven when this start's time is over. */
const toldBy = (look: Look, over: AbortSignal, stop: AbortSignal): Promise<Seen> =>
  waitForRead(look.answer, over).catch(() =>
    // Both ran out of time: that answer is about to come, as one of its own would.
    look.over.aborted && !stop.aborted ? look.answer : { pids: [...look.proven], cut: false },
  );

/** End what these rows still run, with one shared look at the processes. Returns the runs it
 * could not clear. */
async function clearRows(
  rows: readonly RunScopeEntry[],
  readers: { census: ScopeCensusReader; table: ProcessTableReader },
  { over, left, going }: Budget,
  deps: FolderRecheckDeps,
): Promise<UnclearedRun[]> {
  const { signal, ownerLive, entries, record, publish, log } = deps;
  const { census, table } = readers;
  const expiry = new Promise<void>((resolve) =>
    over.addEventListener("abort", () => resolve(), { once: true }),
  );
  const first = sharedLook(rows, table, left, expiry);
  const owners = boundedRows();
  // A later eligible row receives the bulk observations when it registers.
  // A slow owner must not hold up confirmation for the rows already admitted.
  const scan = () => first.scan(census, () => !going());
  const reap = keepingProven(deps.reap ?? ownReap, entries, publish);
  const attempt = async (
    row: RunScopeEntry,
    observer: RowObserver,
    repeat: boolean,
  ): Promise<number[] | null> => {
    const { proven } = observer;
    const result = await reapRow(row, first.run(reap, observer, repeat), {
      proven,
      deadlineTimer: () => expiry,
      // Another row may have started both reads before our peer confirmed a member.
      // Only a new look can supersede that proof, even if the peer returned no pids.
      census: repeat
        ? census
        : {
            census: firstThen(scan, census.census.bind(census)),
            confirm: census.confirm.bind(census),
          },
      table: first.reader(observer, repeat),
    }).catch((error: unknown) => {
      // reapRow retained what was learned before the failure. No outcome
      // will reach record() to publish it.
      void publish(`observations of ${row.run_id}`);
      throw error;
    });
    // The writer may have finished an older, empty list after a peer
    // identified a member. That list cannot retire the row.
    for (const { pid } of result.ended) proven.delete(pid);
    const pending = [...proven].filter((pid) => proven.fromPeer(pid));
    const outcome = pending.length
      ? {
          ...result,
          settled: false,
          unreadable: [
            ...result.unreadable.filter(({ pid }) => !proven.fromPeer(pid)),
            ...pending.map((pid) => ({
              pid,
              reason: "peer_birth_unchecked",
              confirmed: true as const,
            })),
          ],
        }
      : result;
    if (outcome.settled || !signal.aborted) record(row, outcome);
    else void publish(`observations of ${row.run_id}`);
    if (outcome.settled) return null;
    // A complete look supersedes a stopped peer. A failed or interrupted
    // follow-up can only add to what it knew or prove individual exits.
    if (outcome.census === "ok" && !outcome.incomplete && !over.aborted) {
      const unreadable = new Set(outcome.unreadable.map(({ pid }) => pid));
      for (const pid of proven) if (!unreadable.has(pid)) proven.delete(pid);
    }
    for (const { pid } of result.survivors) proven.add(pid);
    for (const { pid, confirmed } of result.unreadable) if (confirmed) proven.add(pid);
    return [...proven];
  };
  const lookAt = async (row: RunScopeEntry, observer: RowObserver, repeat: boolean) => {
    const { proven } = observer;
    const { answer } = await owners(async () => {
      if (!going()) return { answer: [...proven] };
      const ownerRuns = await waitForRead(ownerLive(row.owner), over);
      if (ownerRuns) return { answer: null };
      if (ownerRuns === null || !going() || process.env[row.marker] !== undefined)
        return { answer: [...proven] };
      const answer = attempt(row, observer, repeat);
      // Until the first bulk answer, limit outstanding owner checks and
      // reaps together. After that the reap retains its own reader slot.
      await Promise.race([first.available, answer]);
      return { answer };
    });
    return answer;
  };
  const begin = (row: RunScopeEntry, observer: SharedRow, repeat: boolean): Look => {
    const { proven } = observer;
    const answer = lookAt(row, observer, repeat)
      .catch((error: unknown) => {
        if (going())
          log(`run-scope index: the check of ${row.run_id} failed (${String(error)}); kept`);
        return [...proven];
      })
      .then((pids) => {
        const cut = pids !== null && (signal.aborted || (!going() && pids.length === 0));
        return { pids, cut };
      });
    return { over, proven, answer };
  };
  const clear = async (row: RunScopeEntry): Promise<number[] | null> => {
    const shared: SharedRow = looks.get(row) ?? {
      users: 0,
      proven: new RowProof(),
      waiting: new Set(),
      pending: new Set(),
    };
    looks.set(row, shared);
    shared.users++;
    try {
      let repeat = false;
      while (going()) {
        if (!entries().includes(row)) return null; // retired: its run was seen to have ended
        const other = shared.look;
        if (other && !repeat) first.join(shared);
        const look = (shared.look ??= begin(row, shared, repeat));
        const { pids, cut } = await (other ? toldBy(other, over, signal) : look.answer);
        if (!cut || !pids) return pids;
        // Exactly one waiter replaces the interrupted look. Others join it.
        if (going() && shared.look === look) delete shared.look;
        repeat = true;
      }
      return [...shared.proven];
    } finally {
      if (--shared.users === 0) looks.delete(row);
    }
  };
  const uncleared = await Promise.all(
    rows.map(async (row) => ({ runId: row.run_id, pids: await clear(row) })),
  );
  return uncleared.filter((run): run is UnclearedRun => run.pids !== null);
}

/** Rows whose folder no record tells, said once in this daemon's life. */
const untold = new WeakSet<RunScopeEntry>();

/** Older rows that do not say everything yet: a null one may be of any folder, the others of a copy
 * too, or of where they may have read. */
type OpenRows = Map<RunScopeEntry, PlacedRun | null>;

/** Let rows of older engines say themselves where their runs worked, this folder or another: the
 * thread that tells it may get another tree, and this very start may be what gives it one. That is
 * what their requests tell; `readFiles` adds the rest. Whether a row says more than before. */
function placeRows(
  open: OpenRows,
  giveUp: (row: RunScopeEntry) => void,
  { place, log }: FolderRecheckDeps,
  { going }: Budget,
): boolean {
  const rows = [...open.keys()];
  let changed = false;
  try {
    const runIds = rows.map((row) => row.run_id);
    const told = rows.length > 0 ? place?.(runIds, going) : undefined;
    for (const row of rows) {
      const run = told?.get(row.run_id);
      if (!run) {
        if (going()) giveUp(row); // else there was no time to ask about it
        continue;
      }
      changed ||= !row.folders;
      row.folders ??= [...new Set(run.folders.map(asGiven))];
      if (run.more) row.copies_unread = true;
      if (run.more) open.set(row, run);
      else open.delete(row);
    }
  } catch (error) {
    log(
      `run-scope index: the folders of ${rows.length} earlier run(s) are unknown (${String(error)})`,
    );
  }
  return changed;
}

/** Add what the runs' own files tell. A row whose files cannot be read now stays open, and the next
 * check asks again. Whether a row says more than before. */
async function readFiles(
  open: OpenRows,
  giveUp: (row: RunScopeEntry) => void,
  { signal, log }: FolderRecheckDeps,
  budget: Budget,
): Promise<boolean> {
  let changed = false;
  const unread: string[] = [];
  await mapBounded([...open], ASKED_AT_ONCE, async ([row, run]) => {
    const more = run?.more;
    if (!more) return;
    // By its turn another check may have read them.
    const read = async () => (row.copies_unread ? more(budget.going) : []);
    const copies = await askDisk(row.run_id, read, budget).catch(
      (error: unknown) => void unread.push(`${row.run_id}: ${String(error)}`),
    );
    if (copies === undefined) return;
    if (copies === null) return giveUp(row);
    open.delete(row);
    row.folders = [...new Set([...row.folders!, ...copies.map(asGiven)])];
    delete row.copies_unread;
    changed = true;
  });
  if (unread.length > 0 && !signal.aborted)
    log(`run-scope index: the files of ${unread.length} earlier run(s) are unread (${unread[0]})`);
  return changed;
}

/** End what the `earlier` rows (none of them opened by this life) still run in `folder`.
 * Returns the runs it could not clear, and those that may have worked there for all it could
 * learn in time. */
export async function recheckRows(
  earlier: readonly RunScopeEntry[],
  folder: string,
  deps: FolderRecheckDeps,
): Promise<UnclearedRun[]> {
  const { signal, deadlineMs, table, publish, log } = deps;
  const { census = createScopeCensusReader() } = deps;
  if (earlier.length === 0 || !census || !table || signal.aborted) return [];
  const end = Date.now() + deadlineMs;
  const over = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
  const left = (): number => (over.aborted ? 0 : Math.max(0, end - Date.now()));
  const budget: Budget = { over, left, going: () => left() > 0 };
  const writes: Array<Promise<boolean>> = [];
  const publishFolders = () => void writes.push(publish("folders of earlier runs"));

  // Rows known to be of this folder are looked through at once, the others as soon as they are.
  const given = asGiven(folder);
  const own = new Set([given]);
  const found = new Set<RunScopeEntry>();
  const clearing: Array<Promise<UnclearedRun[]>> = [];
  const clear = (rows: readonly RunScopeEntry[]): void => {
    const fresh = rows.filter((row) => !found.has(row));
    for (const row of fresh) found.add(row);
    if (fresh.length > 0) clearing.push(clearRows(fresh, { census, table }, budget, deps));
  };
  const sweep = () => clear(earlier.filter((row) => row.folders?.some((name) => own.has(name))));
  const asked = earlier.filter((row) => (!row.folders || row.copies_unread) && !untold.has(row));
  const open: OpenRows = new Map(asked.map((row) => [row, null]));
  const lost: string[] = [];
  const giveUp = (row: RunScopeEntry): void => {
    if (!untold.has(row)) lost.push(row.run_id);
    untold.add(row);
    open.delete(row);
  };
  if (placeRows(open, giveUp, deps, budget)) publishFolders();
  sweep();

  const silent = new Set<string>();
  let changed = false;
  /** A folder as the disk knows it, whose name there these rows then go by. Null when not told. */
  const ask = async (name: string, rows: readonly RunScopeEntry[]): Promise<OnDisk | null> => {
    const at = await askDisk(name, () => onDisk(name, budget.going), budget).catch(() => null);
    if (!at) silent.add(name);
    else for (const row of rows) changed = renamed(row, name, at.path) || changed;
    return at;
  };
  const naming = ask(given, earlier);
  const reading = readFiles(open, giveUp, deps, budget);
  const told = await naming;
  if (told) own.add(told.path);
  sweep();
  if (await reading) publishFolders();
  sweep();
  if (lost.length > 0)
    log(
      `run-scope index: no record tells which folders ${lost.length} earlier run(s) worked in ` +
        `(first ${lost[0]}); what they may have left is not looked for before a folder is reused`,
    );

  const unsure = new Set<RunScopeEntry>();
  const doubt = (rows: readonly RunScopeEntry[]): void => rows.forEach((row) => unsure.add(row));
  /** Each row is named with a folder of its own. If that is this one, whatever its name, the row is
   * `here`; if the disk does not tell, it is in doubt. */
  const compare = async (
    named: ReadonlyArray<readonly [string, RunScopeEntry]>,
    here: (rows: readonly RunScopeEntry[]) => void,
  ): Promise<void> => {
    const rowsBy = new Map<string, RunScopeEntry[]>();
    for (const [name, row] of named) {
      const rows = rowsBy.get(name);
      if (rows) rows.push(row);
      else rowsBy.set(name, [row]);
    }
    await mapBounded([...rowsBy], ASKED_AT_ONCE, async ([name, rows]) => {
      const at = told && (own.has(name) ? told : await ask(name, rows));
      const same = told && at && sameFolder(told, at);
      if (same) here(rows);
      else if (same !== false) doubt(rows);
    });
  };
  const unmatched = earlier.filter((row) => !found.has(row));
  await compare(
    unmatched.flatMap((row) => (row.folders ?? []).map((name) => [name, row] as const)),
    clear,
  );
  await compare(
    [...open].flatMap(([row, run]) =>
      run?.mayHaveRead ? [[asGiven(run.mayHaveRead), row] as const] : [],
    ),
    doubt,
  );
  // Files still unread name copies, and this folder is one, or may be one for all the disk told.
  const inCopy = !told || [...own].some(placedLikeCopy);
  doubt([...open].flatMap(([row, run]) => (!run || inCopy ? [row] : [])));
  if (silent.size > 0 && !signal.aborted)
    log(
      `run-scope index: ${silent.size} folder name(s) could not be resolved (first ${[...silent][0]}); ` +
        `whether an earlier run known only by one of them worked in ${folder} is unknown`,
    );
  if (changed) publishFolders();
  const uncleared = (await Promise.all(clearing)).flat();
  await waitForRead(Promise.all(writes), over).catch(() => {});

  const kept = new Set(deps.entries()); // one that another start retired meanwhile is in no doubt
  for (const row of unsure)
    if (!found.has(row) && kept.has(row)) uncleared.push({ runId: row.run_id, pids: [] });
  return uncleared;
}
