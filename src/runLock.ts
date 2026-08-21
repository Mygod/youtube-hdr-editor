import { DatabaseSync } from "node:sqlite";
import fs from "node:fs/promises";
import path from "node:path";
import { ensureDir } from "./fs-utils.ts";

const RUN_LOCK_SUFFIX = ".run-lock.sqlite";

export class RunAlreadyActiveError extends Error {
  constructor(databasePath: string) {
    super(`Another run is already active for ${path.resolve(databasePath)}.`);
    this.name = "RunAlreadyActiveError";
  }
}

export class RunLock {
  readonly databasePath: string;
  readonly #db: DatabaseSync;
  #released = false;

  private constructor(db: DatabaseSync, databasePath: string) {
    this.#db = db;
    this.databasePath = databasePath;
  }

  static async acquire(databasePath: string): Promise<RunLock> {
    const requestedDatabasePath = path.resolve(databasePath);
    await ensureDir(path.dirname(requestedDatabasePath));
    const databaseFile = await fs.open(requestedDatabasePath, "a");
    await databaseFile.close();
    const databaseStats = await fs.stat(requestedDatabasePath);
    if (databaseStats.nlink > 1) {
      throw new Error(
        `Refusing to run with hard-linked database ${requestedDatabasePath}; use one canonical database path.`,
      );
    }
    const resolvedDatabasePath = await fs.realpath(requestedDatabasePath);
    const lockPath = `${resolvedDatabasePath}${RUN_LOCK_SUFFIX}`;

    const db = new DatabaseSync(lockPath);
    try {
      db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
      return new RunLock(db, resolvedDatabasePath);
    } catch (error) {
      db.close();
      const message = error instanceof Error ? error.message : String(error);
      if (/database is (?:locked|busy)/i.test(message)) {
        throw new RunAlreadyActiveError(resolvedDatabasePath);
      }
      throw error;
    }
  }

  release(): void {
    if (this.#released) {
      return;
    }
    this.#released = true;
    try {
      this.#db.exec("ROLLBACK");
    } finally {
      this.#db.close();
    }
  }
}
