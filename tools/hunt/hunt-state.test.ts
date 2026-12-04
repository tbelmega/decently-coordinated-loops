import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyHuntState, huntIntervalHours, readHuntState, writeHuntState } from "./hunt-state.ts";

const schedule = { everyHours: 5, maxBackoffHours: 168 };

describe("huntIntervalHours", () => {
  test.each([
    [0, 5],
    [2, 5],
    [3, 5],
    [4, 10],
    [5, 20],
    [6, 40],
    [8, 160],
    [9, 168],
    [30, 168],
  ])("after %i empty firings the interval is %i hours", (streak, hours) => {
    expect(huntIntervalHours(schedule, streak, false)).toBe(hours);
  });

  test("new commits reset the interval", () => {
    expect(huntIntervalHours(schedule, 6, true)).toBe(5);
  });
});

describe("hunt state file", () => {
  test("round-trips and reads null when absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "loops-hunt-state-"));
    expect(readHuntState(dir, "app")).toBeNull();
    const state = emptyHuntState("abc");
    state.emptyStreak = 2;
    writeHuntState(dir, "app", state);
    expect(readHuntState(dir, "app")).toEqual(state);
  });

  test("refuses a malformed file instead of starting over", () => {
    const dir = mkdtempSync(join(tmpdir(), "loops-hunt-state-"));
    mkdirSync(join(dir, "hunt"));
    writeFileSync(join(dir, "hunt", "app.json"), JSON.stringify({ version: 2 }));
    expect(() => readHuntState(dir, "app")).toThrow("is not a version 1 hunt state file");
  });
});

describe("hunt file writes", () => {
  test("leave no temporary file behind and keep a pre-planted link's target untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "loops-hunt-state-"));
    mkdirSync(join(dir, "hunt"));
    const target = join(dir, "outside.txt");
    writeFileSync(target, "keep\n");
    // The temporary name a predictable writer would have used.
    symlinkSync(target, join(dir, "hunt", `app.json.tmp-${process.pid}`));
    writeHuntState(dir, "app", emptyHuntState("abc"));
    expect(readFileSync(target, "utf8")).toBe("keep\n");
    expect(readdirSync(join(dir, "hunt")).filter((name) => name.includes(".tmp-") && !name.endsWith(`tmp-${process.pid}`))).toEqual([]);
  });
});
