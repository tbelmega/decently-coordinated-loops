import { describe, expect, test } from "bun:test";
import { claimedEvent, outcomeEvent, revivedEvent } from "./dispatch-journal.ts";
import { buildReport, parseWindowBound, renderReport } from "./dispatch-report.ts";

const NOW = new Date("2026-11-22T12:00:00.000Z");

describe("parseWindowBound", () => {
  test("counts relative windows back from now", () => {
    expect(parseWindowBound("24h", NOW).toISOString()).toBe("2026-11-21T12:00:00.000Z");
    expect(parseWindowBound("10d", NOW).toISOString()).toBe("2026-11-12T12:00:00.000Z");
  });

  test("reads a date as 00:00 UTC that day", () => {
    expect(parseWindowBound("2026-11-20", NOW).toISOString()).toBe("2026-11-20T00:00:00.000Z");
  });

  test("refuses anything else", () => {
    for (const bad of ["", "24", "3w", "-1d", "0h", "2026-02-30", "yesterday", "99999999999999d"]) expect(() => parseWindowBound(bad, NOW)).toThrow(/24h, 10d or YYYY-MM-DD/);
  });
});

function line(value: unknown): string {
  return JSON.stringify(value);
}

const claim = (token: string, slug: string, ts: string, worker = "worker-a") =>
  claimedEvent({ ts, token, slug, project: "household-app", kind: "verify", worker, lane: "claude", executor: "t3", state: "merged" });
const outcome = (token: string, slug: string, ts: string, result: Parameters<typeof outcomeEvent>[0]["result"], before = "merged", after = "merged", snoozedUntil?: string) =>
  outcomeEvent({ ts, token, slug, result, stateBefore: before, stateAfter: after, ...(snoozedUntil ? { snoozedUntil } : {}) });

const JOURNAL = [
  // Before the window: excluded.
  line(claim("d-00000001", "early", "2026-11-19T23:59:59.999Z")),
  // At the inclusive start.
  line(claim("d-00000002", "busy", "2026-11-20T00:00:00.000Z")),
  line(outcome("d-00000002", "busy", "2026-11-20T01:00:00.000Z", "hold", "merged", "merged", "2026-11-27T01:00:00.000Z")),
  line(claim("d-00000003", "busy", "2026-11-20T02:00:00.000Z", "worker-b")),
  line(claim("d-00000003", "busy", "2026-11-20T02:00:00.000Z", "worker-b")),
  "{not json",
  line(claim("d-00000004", "busy", "2026-11-20T03:00:00.000Z")),
  line(outcome("d-00000004", "busy", "2026-11-20T04:00:00.000Z", "advanced", "merged", "tested")),
  line(claim("d-00000005", "build", "2026-11-20T05:00:00.000Z")),
  line(outcome("d-00000005", "build", "2026-11-20T06:00:00.000Z", "parked", "spec-filed", "blocked", "2026-11-27T06:00:00.000Z")),
  line(revivedEvent({ ts: "2026-11-21T00:00:00.000Z", slug: "old", to: "idea" })),
  line(outcome("d-00000006", "stuck", "2026-11-21T01:00:00.000Z", "interrupted")),
  line(outcome("d-00000007", "gone", "2026-11-21T02:00:00.000Z", "released", "merged", "merged")),
  line(outcomeEvent({ ts: "2026-11-21T03:00:00.000Z", token: "d-00000008", slug: "hunt:daybook", result: "completed", stateBefore: "", stateAfter: "" })),
  // At the exclusive end: excluded.
  line(claim("d-00000009", "late", "2026-11-22T00:00:00.000Z")),
].join("\n");

describe("buildReport", () => {
  const report = buildReport(JOURNAL, new Date("2026-11-20T00:00:00.000Z"), new Date("2026-11-22T00:00:00.000Z"));

  test("keeps the window's events once per id: inclusive since, exclusive until", () => {
    expect(report.dispatches).toEqual([
      { slug: "busy", count: 3, repeated: true },
      { slug: "build", count: 1, repeated: false },
    ]);
    expect(report.workers).toEqual([
      { worker: "worker-a", count: 3 },
      { worker: "worker-b", count: 1 },
    ]);
  });

  test("sorts outcomes into their sections", () => {
    expect(report.advanced).toEqual([{ slug: "busy", from: "merged", to: "tested", ts: "2026-11-20T04:00:00.000Z" }]);
    expect(report.holds).toEqual([{ slug: "busy", until: "2026-11-27T01:00:00.000Z", ts: "2026-11-20T01:00:00.000Z" }]);
    expect(report.parks).toEqual([{ slug: "build", from: "spec-filed", until: "2026-11-27T06:00:00.000Z", ts: "2026-11-20T06:00:00.000Z" }]);
    expect(report.revivals).toEqual([{ slug: "old", to: "idea", ts: "2026-11-21T00:00:00.000Z" }]);
    expect(report.interrupted).toEqual([{ slug: "stuck", ts: "2026-11-21T01:00:00.000Z" }]);
    expect(report.released).toEqual([{ slug: "gone", ts: "2026-11-21T02:00:00.000Z" }]);
    expect(report.huntsCompleted).toEqual([{ slug: "hunt:daybook", ts: "2026-11-21T03:00:00.000Z" }]);
  });

  test("reports malformed lines without failing", () => {
    expect(report.malformed).toEqual([{ line: 6, reason: expect.any(String) }]);
  });

  test("renders every section as text, marking repeated items", () => {
    const text = renderReport(report);
    for (const heading of ["ADVANCED (1)", "HOLDS (1)", "PARKS (1)", "REVIVALS (1)", "INTERRUPTED (1)", "RELEASED (1)", "HUNTS COMPLETED (1)", "DISPATCHES PER ITEM", "DISPATCHES PER WORKER", "MALFORMED (1)"]) {
      expect(text).toContain(heading);
    }
    expect(text).toContain("  busy: merged -> tested");
    expect(text).toContain("  busy: 3 dispatches (repeated)");
    expect(text).toContain("  build: 1 dispatch\n");
    expect(text).toContain("  worker-a: 3");
    expect(text).toContain("WINDOW 2026-11-20T00:00:00.000Z .. 2026-11-22T00:00:00.000Z");
  });

  test("an empty journal renders every section as none", () => {
    const text = renderReport(buildReport("", new Date("2026-11-20T00:00:00.000Z"), NOW));
    expect(text).toContain("ADVANCED (0)\n  none");
    expect(text).not.toContain("MALFORMED");
  });

  test("escapes control characters a hand-edited line carries", () => {
    const forged = line(revivedEvent({ ts: "2026-11-21T00:00:00.000Z", slug: "x\nADVANCED (9)", to: "idea" }));
    const text = renderReport(buildReport(forged, new Date("2026-11-20T00:00:00.000Z"), NOW));
    expect(text).toContain("  x\\u000aADVANCED (9): blocked -> idea");
    expect(text).not.toContain("\nADVANCED (9)");
  });
});
