import { describe, expect, test } from "bun:test";
import { cleanupSnooze, revivalOf, snoozeEnd, snoozeProblem } from "./dispatch-snooze.ts";
import { parseItemFileText } from "./parse.ts";
import { parseIsoDateTime, type ItemFile } from "./types.ts";

const NOW = new Date("2026-11-22T12:00:00Z");

function item(fields: Record<string, string> = {}, links: Record<string, string> = {}): ItemFile {
  const merged: Record<string, string> = {
    title: "Parked work",
    project: "household-app",
    state: "blocked",
    assignee: "-",
    autonomy: "auto",
    "next-actor": "owner",
    awaiting: "unblock",
    "next-step": "Owner: unblock.",
    updated: "2026-11-10",
    ...fields,
  };
  const yaml = Object.entries(merged).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  const linkLines = Object.entries(links).map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`);
  const text = `---\n${yaml.join("\n")}${linkLines.length ? `\nlinks:\n${linkLines.join("\n")}` : ""}\n---\n`;
  return parseItemFileText("items/parked.md", text);
}

describe("snoozeEnd", () => {
  test("adds whole days to now", () => {
    expect(snoozeEnd(NOW, 7)).toBe("2026-11-29T12:00:00.000Z");
  });

  test("the longest configurable snooze is a timestamp the item parser accepts", () => {
    expect(parseIsoDateTime(snoozeEnd(NOW, 3650), true)).not.toBeNull();
  });
});

describe("snoozeProblem", () => {
  test("names a snooze that has not ended, on any state", () => {
    expect(snoozeProblem(item({ state: "merged", "next-actor": "agent", awaiting: "", "snoozed-until": "2026-11-23T00:00:00Z" }), NOW)).toBe("snoozed until 2026-11-23T00:00:00Z");
  });

  test("is null for an ended or absent snooze", () => {
    expect(snoozeProblem(item({ "snoozed-until": "2026-11-22T11:59:59Z" }), NOW)).toBeNull();
    expect(snoozeProblem(item(), NOW)).toBeNull();
  });

  test("names a malformed field, and snoozed-from on an item that is not blocked", () => {
    expect(snoozeProblem(item({ "snoozed-until": "soon" }), NOW)).toContain("frontmatter error: snoozed-until must be");
    expect(snoozeProblem(item({ state: "merged", "snoozed-from": "merged" }), NOW)).toBe("snoozed-from belongs only on a blocked item (state is merged)");
  });
});

describe("revivalOf", () => {
  test("waits while snoozed-until is in the future", () => {
    expect(revivalOf(item({ "snoozed-until": "2026-11-30T00:00:00Z", "snoozed-from": "merged" }), NOW)).toEqual({
      action: "wait",
      reason: "snoozed until 2026-11-30T00:00:00Z",
    });
  });

  test("restores snoozed-from once snoozed-until has passed", () => {
    expect(revivalOf(item({ "snoozed-until": "2026-11-21T00:00:00Z", "snoozed-from": "spec-filed" }), NOW)).toEqual({ action: "revive", to: "spec-filed" });
  });

  test("revives now when the owner deleted snoozed-until and snoozed-from remains", () => {
    expect(revivalOf(item({ "snoozed-from": "implemented", updated: "2026-11-22" }), NOW)).toEqual({ action: "revive", to: "implemented" });
  });

  test("a block without snoozed-from waits for the owner, whatever its age, deadline or links", () => {
    const wait = { action: "wait" as const, reason: "blocked (no snoozed-from: waits for the owner)" };
    expect(revivalOf(item({ updated: "2020-01-01" }, { spec: "docs/spec.md", "head-sha": "bbbb" }), NOW)).toEqual(wait);
    expect(revivalOf(item({ "snoozed-until": "2026-11-21T00:00:00Z" }), NOW)).toEqual(wait);
  });
});

describe("cleanupSnooze", () => {
  const base = { now: NOW, snoozeDays: 7, stateBefore: "spec-filed", claimed: { snoozedUntil: null, snoozedFrom: null } };

  test("a hold snoozes the item", () => {
    expect(cleanupSnooze({ ...base, result: "hold", current: item({ state: "merged" }) })).toEqual({ snoozedUntil: "2026-11-29T12:00:00.000Z" });
  });

  test("a park snoozes the item and remembers the state before the claim", () => {
    expect(cleanupSnooze({ ...base, result: "parked", current: item() })).toEqual({ snoozedUntil: "2026-11-29T12:00:00.000Z", snoozedFrom: "spec-filed" });
  });

  test("a park from a state dispatch never restores writes no snoozed-from", () => {
    expect(cleanupSnooze({ ...base, stateBefore: "in-progress", result: "parked", current: item() })).toEqual({ snoozedUntil: "2026-11-29T12:00:00.000Z", snoozedFrom: null });
  });

  test("an advance clears both fields, and writes nothing when neither is set", () => {
    expect(cleanupSnooze({ ...base, claimed: { snoozedUntil: "2026-11-01T00:00:00Z", snoozedFrom: null }, result: "advanced", current: item({ state: "implemented", "snoozed-until": "2026-11-01T00:00:00Z" }) })).toEqual({
      snoozedUntil: null,
      snoozedFrom: null,
    });
    expect(cleanupSnooze({ ...base, result: "advanced", current: item({ state: "implemented" }) })).toBeNull();
  });

  test("an interrupted, released or completed run writes nothing", () => {
    for (const result of ["interrupted", "released", "completed"] as const) expect(cleanupSnooze({ ...base, result, current: item() })).toBeNull();
  });

  test("leaves both fields alone when the owner changed either during the run", () => {
    const edited = item({ state: "merged", "snoozed-until": "2027-01-01T00:00:00Z" });
    expect(cleanupSnooze({ ...base, result: "hold", current: edited })).toBeNull();
    expect(cleanupSnooze({ ...base, claimed: { snoozedUntil: "2026-11-01T00:00:00Z", snoozedFrom: null }, result: "hold", current: item({ state: "merged" }) })).toBeNull();
  });

  test("a legacy entry without recorded snooze values counts them as absent", () => {
    expect(cleanupSnooze({ ...base, claimed: {}, result: "hold", current: item({ state: "merged" }) })).toEqual({ snoozedUntil: "2026-11-29T12:00:00.000Z" });
  });
});
