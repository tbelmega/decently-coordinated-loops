import { createHash } from "node:crypto";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Serializes ledger mutations for one (repository, branch): a second reviewer on the
// same branch fails fast rather than interleaving rounds. Locks live in the OS temp
// dir keyed by a hash of repo+branch; a lock held by a dead pid is reclaimed.

const LOCK_DIR = join(tmpdir(), "loops-review-locks");

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function reviewLockPath(repository: string, branch: string): string {
  const key = createHash("sha256").update(repository).update("\0").update(branch).digest("hex");
  return join(LOCK_DIR, `${key}.lock`);
}

/** The calls lock creation makes; a test passes its own to inject a fault. */
export interface LockFileOperations {
  open: (path: string, flags: "wx") => Promise<{writeFile: (data: string) => Promise<void>; close: () => Promise<void>}>;
  unlink: (path: string) => Promise<void>;
}

const LOCK_FILESYSTEM: LockFileOperations = {open, unlink};

/** Creates the lock and records this process as its owner. An owner write that fails
 * removes the lock again: an empty lock names no process, so nothing could reclaim it.
 * When that removal fails too, the error names the lock so an operator can remove it. */
export async function createOwnedLockFile(path: string, operations: LockFileOperations = LOCK_FILESYSTEM): Promise<void> {
  const handle = await operations.open(path, "wx");
  try {
    await handle.writeFile(`${process.pid}\n`);
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    try {
      await operations.unlink(path);
    } catch (cleanupError: unknown) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; the review lock ${path} could not be removed either ` +
          `(${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}); remove it by hand`,
      );
    }
    throw error;
  }
  await handle.close();
}

export async function acquireReviewLock(repository: string, branch: string): Promise<() => Promise<void>> {
  const path = reviewLockPath(repository, branch);
  await mkdir(LOCK_DIR, { recursive: true });
  try {
    await createOwnedLockFile(path);
  } catch (error: unknown) {
    if (!hasErrorCode(error, "EEXIST")) throw error;
    const owner = (await readFile(path, "utf8")).trim();
    const ownerPid = Number(owner);
    if (Number.isInteger(ownerPid) && ownerPid > 0) {
      try {
        process.kill(ownerPid, 0);
      } catch (processError: unknown) {
        if (hasErrorCode(processError, "ESRCH")) {
          await unlink(path);
          return acquireReviewLock(repository, branch);
        }
      }
    }
    throw new Error(`review ledger is locked by process ${owner || "unknown"}`);
  }

  let released = false;
  return async (): Promise<void> => {
    if (released) return;
    released = true;
    await unlink(path).catch((error: unknown): void => {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    });
  };
}
