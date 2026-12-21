import { existsSync, mkdirSync, renameSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { readJsonFileSoft, writeJsonFileGuarded } from "@future-agi/omega-core";

export const defaultCheckpointPath = resolve("state/checkpoint.json");

export interface Checkpoint<T> {
  readonly version: 1;
  readonly savedAt: string;
  readonly state: T;
}

export interface CheckpointStoreOptions {
  readonly now?: () => Date;
}

function isCheckpoint<T>(value: unknown): value is Checkpoint<T> {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Checkpoint<T>>;
  return candidate.version === 1 && typeof candidate.savedAt === "string" && "state" in candidate;
}

/** Atomic JSON persistence backed by Omega Core's temp-write, fsync, rename, and corruption quarantine primitives. */
export class CheckpointStore<T> {
  readonly filePath: string;
  lastCorruption?: Error;
  private readonly now: () => Date;

  constructor(filePath: string = defaultCheckpointPath, options: CheckpointStoreOptions = {}) {
    this.filePath = resolve(filePath);
    this.now = options.now ?? (() => new Date());
  }

  save(state: T): Checkpoint<T> {
    if (state === undefined) throw new TypeError("Checkpoint state must not be undefined");
    const checkpoint: Checkpoint<T> = { version: 1, savedAt: this.now().toISOString(), state };
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeJsonFileGuarded(this.filePath, checkpoint, 2);
    return checkpoint;
  }

  /**
   * Move the checkpoint into an archive/ folder next to it so the next start is fresh.
   * Returns the new path, or undefined when there was no checkpoint file.
   */
  archive(label: string): string | undefined {
    if (!existsSync(this.filePath)) return undefined;
    const archiveDirectory = join(dirname(this.filePath), "archive");
    mkdirSync(archiveDirectory, { recursive: true });
    const safeLabel = label.replace(/[^A-Za-z0-9._-]/g, "-");
    const stem = basename(this.filePath, extname(this.filePath));
    const target = join(archiveDirectory, `${stem}-${safeLabel}${extname(this.filePath) || ".json"}`);
    renameSync(this.filePath, target);
    return target;
  }

  /** Return undefined for a missing or quarantined corrupt file; inspect lastCorruption for the latter. */
  resume(): Checkpoint<T> | undefined {
    this.lastCorruption = undefined;
    const { value, corruption } = readJsonFileSoft(this.filePath);
    if (corruption) {
      this.lastCorruption = corruption;
      return undefined;
    }
    if (value === undefined) return undefined;
    if (!isCheckpoint<T>(value)) throw new Error(`Invalid checkpoint envelope in ${this.filePath}`);
    return value;
  }
}
