import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomically } from "./atomic-write.ts";

describe("writeFileAtomically", () => {
  test("a cleanup error cannot fail a write whose rename succeeded", async () => {
    const directory = mkdtempSync(join(tmpdir(), "loops-atomic-write-"));
    const path = join(directory, "ledger.json");
    const failingCleanup = {
      writeFile,
      rename,
      rm: async (): Promise<void> => {
        throw Object.assign(new Error("EACCES: cleanup refused"), {code: "EACCES"});
      },
    };

    await writeFileAtomically(path, "committed\n", failingCleanup);

    expect(readFileSync(path, "utf8")).toBe("committed\n");
    expect(readdirSync(directory)).toEqual(["ledger.json"]);
  });

  test("removes the temp file when the rename fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "loops-atomic-write-"));
    const occupied = join(directory, "ledger.md");
    mkdirSync(join(occupied, "occupied"), {recursive: true});

    await expect(writeFileAtomically(occupied, "evidence\n")).rejects.toThrow();

    expect(readdirSync(directory)).toEqual(["ledger.md"]);
  });

  test("keeps the rename error when the temp cleanup also fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "loops-atomic-write-"));
    const occupied = join(directory, "ledger.md");
    mkdirSync(join(occupied, "occupied"), {recursive: true});
    const failingCleanup = {
      writeFile,
      rename,
      rm: async (): Promise<void> => {
        throw new Error("cleanup refused");
      },
    };

    await expect(writeFileAtomically(occupied, "evidence\n", failingCleanup)).rejects.toThrow(/EISDIR|ENOTEMPTY|EEXIST/);
    await rm(directory, {recursive: true, force: true});
  });
});
