import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnedLockFile } from "./review-lock.ts";

describe("createOwnedLockFile", () => {
  test("removes the lock when recording its owner fails", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "loops-review-lock-")), "branch.lock");
    const failingOwnerWrite = {
      unlink,
      open: async (lockPath: string, flags: "wx") => {
        const handle = await open(lockPath, flags);
        return {
          writeFile: async (): Promise<void> => {
            throw Object.assign(new Error("ENOSPC: owner write refused"), {code: "ENOSPC"});
          },
          close: () => handle.close(),
        };
      },
    };

    await expect(createOwnedLockFile(path, failingOwnerWrite)).rejects.toThrow("ENOSPC");

    expect(existsSync(path)).toBe(false);
  });
});

describe("createOwnedLockFile cleanup failure", () => {
  test("names the lock when it cannot be removed after a failed owner write", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "loops-review-lock-")), "branch.lock");
    const failingBoth = {
      unlink: async (): Promise<void> => {
        throw new Error("EACCES: unlink refused");
      },
      open: async (lockPath: string, flags: "wx") => {
        const handle = await open(lockPath, flags);
        return {
          writeFile: async (): Promise<void> => {
            throw new Error("ENOSPC: owner write refused");
          },
          close: () => handle.close(),
        };
      },
    };

    await expect(createOwnedLockFile(path, failingBoth)).rejects.toThrow(`the review lock ${path} could not be removed`);
    await unlink(path);
  });
});
