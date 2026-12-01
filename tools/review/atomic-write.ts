import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** The filesystem calls an atomic write makes; a test passes its own to inject a fault. */
export interface AtomicWriteOperations {
  writeFile: (path: string, content: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  rm: (path: string, options: {force: boolean}) => Promise<void>;
}

const FILESYSTEM: AtomicWriteOperations = {writeFile, rename, rm};

/** Writes `content` to `path` via a temp file + rename, so a concurrent reader
 * never sees a half-written file. The rename is the commit: once it succeeds the write
 * has happened, so nothing after it may report a failure. The temp file is removed only
 * when the rename did not happen, and a failed removal never hides the write's error. */
export async function writeFileAtomically(
  path: string,
  content: string,
  operations: AtomicWriteOperations = FILESYSTEM,
): Promise<void> {
  const temporaryPath = join(dirname(path), `${basename(path)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    await operations.writeFile(temporaryPath, content);
    await operations.rename(temporaryPath, path);
  } catch (error: unknown) {
    await operations.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
