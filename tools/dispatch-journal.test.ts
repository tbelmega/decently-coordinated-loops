import { describe, expect, test } from "bun:test";
import { appendJournal, claimedEvent, outcomeEvent, parseJournal, revivedEvent } from "./dispatch-journal.ts";

const TS = "2026-11-22T12:00:00.000Z";

const claimed = claimedEvent({ ts: TS, token: "d-00000001", slug: "a", project: "household-app", kind: "verify", worker: "worker-a", lane: "claude", executor: "t3", state: "merged" });
const outcome = outcomeEvent({ ts: TS, token: "d-00000001", slug: "a", result: "hold", stateBefore: "merged", stateAfter: "merged", snoozedUntil: "2026-11-29T12:00:00.000Z" });
const revived = revivedEvent({ ts: TS, slug: "b", to: "spec-filed" });

describe("journal events", () => {
  test("carry the documented ids and fields", () => {
    expect(claimed).toEqual({ id: "d-00000001:claimed", event: "claimed", ts: TS, token: "d-00000001", slug: "a", project: "household-app", kind: "verify", worker: "worker-a", lane: "claude", executor: "t3", state: "merged" });
    expect(outcome).toEqual({ id: "d-00000001:outcome", event: "outcome", ts: TS, token: "d-00000001", slug: "a", result: "hold", stateBefore: "merged", stateAfter: "merged", snoozedUntil: "2026-11-29T12:00:00.000Z" });
    expect(revived).toEqual({ id: `revive:b:${TS}`, event: "revived", ts: TS, slug: "b", from: "blocked", to: "spec-filed" });
  });

  test("an outcome without a snooze has no snoozedUntil key", () => {
    expect(Object.hasOwn(outcomeEvent({ ts: TS, token: "d-1", slug: "a", result: "advanced", stateBefore: "idea", stateAfter: "implemented" }), "snoozedUntil")).toBe(false);
  });
});

describe("appendJournal", () => {
  test("starts a missing journal and appends one line per event", () => {
    const first = appendJournal(null, [claimed]);
    expect(first).toEqual({ text: `${JSON.stringify(claimed)}\n`, added: 1 });
    const second = appendJournal(first.text, [outcome, revived]);
    expect(second.added).toBe(2);
    expect(second.text.split("\n").filter(Boolean)).toHaveLength(3);
  });

  test("skips an id already present, also within one batch", () => {
    const text = appendJournal(null, [claimed]).text;
    expect(appendJournal(text, [claimed, outcome, outcome])).toEqual({ text: `${text}${JSON.stringify(outcome)}\n`, added: 1 });
  });

  test("keeps malformed lines and ends a journal missing its final newline before appending", () => {
    expect(appendJournal("not json", [claimed]).text).toBe(`not json\n${JSON.stringify(claimed)}\n`);
  });
});

describe("parseJournal", () => {
  test("reads events once per id and reports malformed lines without failing", () => {
    const text = [JSON.stringify(claimed), "{broken", JSON.stringify(claimed), JSON.stringify({ event: "claimed" }), "", JSON.stringify(outcome)].join("\n");
    const parsed = parseJournal(text);
    expect(parsed.events).toEqual([claimed, outcome]);
    expect(parsed.malformed.map((m) => m.line)).toEqual([2, 4]);
  });

  test("checks every field of each event kind; a damaged line never takes a valid line's id", () => {
    const badTs = { ...claimed, ts: "yesterday" };
    const noWorker: Record<string, unknown> = { ...claimed, id: "d-2:claimed" };
    delete noWorker.worker;
    const badResult = { ...outcome, result: "exploded" };
    const unknownEvent = { ...revived, event: "renamed" };
    const text = [badTs, claimed, noWorker, badResult, unknownEvent].map((v) => JSON.stringify(v)).join("\n");
    const parsed = parseJournal(text);
    expect(parsed.events).toEqual([claimed]);
    expect(parsed.malformed).toEqual([
      { line: 1, reason: "ts is not an ISO UTC time" },
      { line: 3, reason: "worker is missing or not a string" },
      { line: 4, reason: "result is not a known outcome" },
      { line: 5, reason: "event is not claimed, revived or outcome" },
    ]);
  });

  test("an impossible date or a revival not from blocked is reported, and the valid line with its id is kept", () => {
    const badDay = { ...claimed, ts: "2026-02-30T10:00:00Z" };
    const badRevival = { ...revived, from: "dropped" };
    const parsed = parseJournal([badDay, claimed, badRevival, revived].map((v) => JSON.stringify(v)).join("\n"));
    expect(parsed.events).toEqual([claimed, revived]);
    expect(parsed.malformed).toEqual([
      { line: 1, reason: "ts is not an ISO UTC time" },
      { line: 3, reason: 'from is not "blocked"' },
    ]);
  });

  test.each([
    ["an unparseable deadline", { ...outcome, snoozedUntil: "soon" }, outcome],
    ["a state that does not exist", { ...outcome, stateAfter: "exploded" }, outcome],
    ["an id of another token", { ...outcome, token: "d-00000002" }, outcome],
    ["a claim of an unknown kind", { ...claimed, kind: "guess" }, claimed],
    ["a claim with an unknown executor", { ...claimed, executor: "hand" }, claimed],
    ["a revival to a state dispatch never restores", { ...revived, to: "dropped" }, revived],
    ["a revival whose id names another item", { ...revived, slug: "c" }, revived],
  ])("%s is reported and never hides the valid line with its id", (_name, bad, good) => {
    const parsed = parseJournal(`${JSON.stringify(bad)}\n${JSON.stringify(good)}\n`);
    expect(parsed.events).toEqual([good]);
    expect(parsed.malformed.map((m) => m.line)).toEqual([1]);
  });

  test.each(["__proto__", "constructor", "toString", "renamed"])("an event named %s is malformed, and neither reading nor appending fails", (name) => {
    const text = `${JSON.stringify(claimed).replace('"event":"claimed"', `"event":"${name}"`)}\n`;
    expect(parseJournal(text)).toEqual({ events: [], malformed: [{ line: 1, reason: "event is not claimed, revived or outcome" }] });
    expect(appendJournal(text, [claimed])).toEqual({ text: `${text}${JSON.stringify(claimed)}\n`, added: 1 });
  });

  test("reports invalid JSON without echoing the line", () => {
    expect(parseJournal("secret-token-123").malformed).toEqual([{ line: 1, reason: "not valid JSON" }]);
  });
});
