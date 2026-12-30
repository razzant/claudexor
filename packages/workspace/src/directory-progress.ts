export type DirectoryMessage = string | { base: string; error: unknown };

/** One timer per copy, independent of entry count, even while a disk call waits. */
export class DirectoryProgress {
  private timer: NodeJS.Timeout;
  private stage: "saving" | "copying" | "rechecking" | "cleaning" = "saving";
  private entries = 0;

  constructor(
    private readonly notify: (message: DirectoryMessage) => void,
    private readonly signal?: AbortSignal,
  ) {
    this.timer = setTimeout(this.report, 5_000).unref();
  }

  start(stage: "copying" | "rechecking"): void {
    this.stage = stage;
    this.entries = 0;
  }

  readonly count = (entries: number) => {
    this.entries = entries;
  };

  copied(): void {
    this.entries++;
  }

  private readonly report = () => {
    if (this.stage === "cleaning") this.send("Cleanup still in progress.");
    else if (this.signal?.aborted) this.send("Stopping preparation. Waiting for directory I/O.");
    else if (this.stage === "saving")
      this.send(`Saving baseline (${this.entries} ${this.entries === 1 ? "entry" : "entries"}).`);
    else if (this.stage === "copying")
      this.send(`Copying selected entries (${this.entries} copied).`);
    else this.send(`Rechecking source entries (${this.entries} read).`);
    this.timer = setTimeout(this.report, 30_000).unref();
  };

  cleanup(): void {
    this.stage = "cleaning";
    this.send("Cleanup started.");
  }

  dispose(): void {
    clearTimeout(this.timer);
  }

  send(message: DirectoryMessage): void {
    try {
      this.notify(message);
    } catch {
      // The journal cannot veto preparation or cleanup.
    }
  }
}
