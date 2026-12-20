import { describe, expect, test } from "bun:test";
import { claimedEvent, outcomeEvent, revivedEvent, type JournalEvent } from "./dispatch-journal.ts";
import { buildStatus, cleanLine, parseDispatchSlack, type StatusInput } from "./dispatch-slack.ts";
import { TEST_IDENTITIES } from "./test-identities.ts";

const START = new Date("2026-12-07T05:07:00.000Z");
const END = new Date("2026-12-07T05:09:00.000Z");
const TS = "2026-12-07T05:08:00.000Z";
const project = TEST_IDENTITIES.projects.household;
let tokens = 0;
const token = () => `d-${(++tokens).toString(16).padStart(8, "0")}`;

function claim(slug: string, kind = "verify"): JournalEvent {
  return claimedEvent({ ts: TS, token: token(), slug, project, kind, worker: "worker-a", lane: "claude", executor: "t3", state: kind === "hunt" ? "" : "merged" });
}

function ended(slug: string, result: "advanced" | "hold" | "parked" | "interrupted" | "released" | "completed", stateBefore = "merged", stateAfter = "tested", snoozedUntil?: string): JournalEvent {
  return outcomeEvent({ ts: TS, token: token(), slug, result, stateBefore, stateAfter, snoozedUntil });
}

function status(extra: Partial<StatusInput> & { items?: Record<string, { title: string; nextActor: string; awaiting?: string; snoozedUntil?: string }> } = {}): string {
  const { items = {}, ...rest } = extra;
  return buildStatus({
    start: START,
    end: END,
    exitCode: 0,
    timedOut: false,
    paused: false,
    stderr: "",
    output: "DISPATCHED=2 STARTED_THIS_TICK=0\n",
    events: [],
    item: (slug) => items[slug] ?? null,
    timeZone: "America/New_York",
    ...rest,
  } as StatusInput);
}

const HEAD = "*Central Dispatch, Mon 12:07 AM*";

describe("buildStatus", () => {
  test("a run in which nothing happened is one line", () => {
    expect(status()).toBe(`🔵 FYI\n${HEAD}\nNothing changed, 2 jobs running.`);
    expect(status({ output: "DISPATCHED=1 STARTED_THIS_TICK=0\n" })).toContain("1 job running.");
  });

  test("owner actions and run failures outrank decisions regardless of order", () => {
    for (const awaiting of ["approve", "decide"]) {
      const items = { a: { title: "A", nextActor: "owner", awaiting }, b: { title: "B", nextActor: "owner", awaiting: "unblock" } };
      const events = [ended("a", "advanced")];
      expect(status({ items, events })).toStartWith("🟡 Decision needed\n");
      expect(status({ items, events, exitCode: 1 })).toStartWith("🔴 Action needed\n");
      expect(status({ items, events, timedOut: true })).toStartWith("🔴 Action needed\n");
      const both = [...events, ended("b", "advanced")];
      expect(status({ items, events: both })).toStartWith("🔴 Action needed\n");
      expect(status({ items, events: both.reverse() })).toStartWith("🔴 Action needed\n");
    }
  });

  test("a busy run lists each item once, in the first section that fits", () => {
    const agent = (title: string) => ({ title, nextActor: "agent" });
    const text = status({
      output: "STARTED a worker=worker-a executor=codex-cli job=d-1\nSTARTED e worker=worker-a thread=t lane=claude\nDISPATCHED=2 STARTED_THIS_TICK=2\n",
      events: [
        ended("a", "advanced"),
        claim("a", "merge"),
        ended("b", "parked", "spec-filed", "blocked", "2026-12-14T05:08:00.000Z"),
        ended("c", "hold", "merged", "merged", "2026-12-14T03:00:00.000Z"),
        revivedEvent({ ts: TS, slug: "d", to: "spec-filed" }),
        claim("e", "build"),
        ended(`hunt:${project}`, "completed", "", ""),
        ended("f", "interrupted", "merged", "merged"),
      ],
      items: { a: agent("Item A"), b: { title: "Item B", nextActor: "owner", awaiting: "decide" }, c: agent("Item C"), d: agent("Item D"), e: agent("Item E"), f: agent("Item F") },
    });
    expect(text).toBe(
      [
        "🔴 Action needed",
        HEAD,
        "*Needs you*",
        "• Item B (your decision)",
        "*Moved forward*",
        "• Item A (merged → tested)",
        `• Bug hunt finished: ${project}`,
        "*Snoozed*",
        "• Item C (until Dec 13)",
        "*Revived*",
        "• Item D (now spec-filed)",
        "*Started*",
        "• Item E (build on worker-a)",
        "*Problems*",
        "• Item F: the run was interrupted",
      ].join("\n"),
    );
  });

  test("events outside the run are left out, its first and last instant included", () => {
    const at = (ts: string, slug: string) => ({ ...claim(slug), ts }) as JournalEvent;
    const text = status({
      output: ["first", "last"].map((slug) => `STARTED ${slug} worker=worker-a thread=t lane=claude`).join("\n"),
      events: [at("2026-12-07T05:06:59.999Z", "before"), at(START.toISOString(), "first"), at(END.toISOString(), "last"), at("2026-12-07T05:09:00.001Z", "after")],
    });
    expect(text).toContain("first");
    expect(text).toContain("last");
    expect(text).not.toContain("before");
    expect(text).not.toContain("after");
  });

  test("a failed run says so with its errors", () => {
    expect(status({ exitCode: 1, output: "ERROR=could not bring the clone up to date: offline\n" })).toBe(
      `🔴 Action needed\n${HEAD}\n*Run failed* (exit code 1)\n• could not bring the clone up to date: offline`,
    );
    expect(status({ exitCode: 1, output: "TypeError: boom\n    at somewhere\n" })).toContain("• TypeError: boom");
  });

  test("a run stopped by the time limit says so", () => {
    expect(status({ exitCode: 1, timedOut: true, output: "" })).toBe(`🔴 Action needed\n${HEAD}\n*Run failed* (stopped after 25 minutes)`);
  });

  test("a paused dispatch says so in the heading", () => {
    expect(status({ paused: true, output: "DISPATCHED=0 STARTED_THIS_TICK=0\n" })).toBe("🔵 FYI\n*Central Dispatch, Mon 12:07 AM (paused)*\nNothing changed, 0 jobs running.");
  });

  test("a quiet run still names its problems", () => {
    const output = [
      "WORKER worker-b kinds=verify slots=0/1 unreachable (ssh: timed out)",
      "WARN journal: not valid UTF-8",
      "UNREACHABLE a worker=worker-a: no answer",
      "DISPATCHED=1 STARTED_THIS_TICK=0",
    ].join("\n");
    expect(status({ output, items: { a: { title: "Item A", nextActor: "agent" } } })).toBe(
      ["🔴 Action needed", HEAD, "Nothing changed, 1 job running.", "*Problems*", "• Item A: worker=worker-a: no answer", "• worker-b is unreachable", "• journal: not valid UTF-8"].join("\n"),
    );
  });

  test("an item whose start failed is a problem, not a start", () => {
    const text = status({ events: [claim("a")], output: "START a failed: no launcher\nDISPATCHED=0 STARTED_THIS_TICK=0\n", items: { a: { title: "Item A", nextActor: "agent" } } });
    expect(text).not.toContain("*Started*");
    expect(text).toContain("• Item A: start failed: no launcher");
  });

  test("a claim without a confirmed start is not a start", () => {
    const text = status({ exitCode: 1, timedOut: true, output: "", events: [claim("a")] });
    expect(text).not.toContain("*Started*");
    expect(text).toContain("• a: claimed, start not confirmed");
  });

  test("a start confirmed in a later run is listed then", () => {
    const earlier = { ...claim("a", "build"), ts: "2026-12-07T03:00:00.000Z" } as JournalEvent;
    expect(status({ events: [earlier], output: "STARTED a worker=worker-a executor=codex-cli job=d-1 (found by its token)\n" })).toContain("*Started*\n• a (on worker-a)");
    expect(status({ events: [earlier], output: "OBSERVE a adopt job d-1\n" })).toContain("*Started*\n• a (found running)");
  });

  test("a failed start that is also released is listed once, with its reason", () => {
    const text = status({ events: [claim("a"), ended("a", "released", "merged", "merged")], output: "START a failed: no launcher\nWARN release a: odd\nDISPATCHED=0 STARTED_THIS_TICK=0\n" });
    expect(text.split("\n").filter((line) => line.startsWith("• "))).toEqual(["• a: start failed: no launcher"]);
  });

  test("a thread that started but got no work is a problem", () => {
    const text = status({ events: [claim("a")], output: "STARTED a worker=worker-a thread=t lane=claude\nSEND a failed: busy (retried next tick)\n" });
    expect(text).not.toContain("*Started*");
    expect(text).toContain("• a: sending its work failed: busy");
  });

  test("a deadline the owner set during the run is shown", () => {
    const items = { a: { title: "Item A", nextActor: "agent", snoozedUntil: "2027-01-05T12:00:00.000Z" } };
    expect(status({ events: [ended("a", "hold", "merged", "merged")], items })).toContain("• Item A (until Jan 5)");
  });

  test("a failed run that paused dispatch says so", () => {
    expect(status({ exitCode: 1, paused: true, output: "" })).toContain("(paused)*\n*Run failed*");
  });

  test("different items with the same title are all listed", () => {
    const same = { title: "Same", nextActor: "owner", awaiting: "decide" };
    const text = status({ events: [ended("a", "advanced"), ended("b", "advanced")], items: { a: same, b: same } });
    expect(text.split("\n").filter((line) => line === "• Same (your decision)")).toHaveLength(2);
  });

  test("a run refused because another one holds the lock reports none of that one's work", () => {
    const text = status({ exitCode: 1, output: "ERROR=another sync, tick or pause holds the data repo lock\n", events: [ended("a", "advanced")] });
    expect(text).toBe(`🔴 Action needed\n${HEAD}\n*Run failed* (exit code 1)\n• another sync, tick or pause holds the data repo lock`);
  });

  test("a failed run without a marked error shows the first thing it complained about", () => {
    expect(status({ exitCode: 2, output: "", stderr: "loops.json: broken\nusage: x\n" })).toContain("• loops.json: broken");
  });

  test("a released run is a problem, and an item no longer on the board goes by its slug", () => {
    expect(status({ events: [ended("gone", "released", "merged", "")] })).toContain("• gone: released without starting");
    expect(status({ events: [ended("gone", "advanced", "merged", "")] })).toContain("• gone (left the board)");
  });

  test("an interrupted run that needs the owner is listed once", () => {
    const text = status({ events: [ended("a", "interrupted", "merged", "blocked")], items: { a: { title: "Item A", nextActor: "owner", awaiting: "unblock" } } });
    expect(text).toBe(`🔴 Action needed\n${HEAD}\n*Needs you*\n• Item A (to unblock it)`);
  });

  test("a long report is cut with a count of what is missing", () => {
    const events = Array.from({ length: 200 }, (_, n) => claim(`item-number-${n}`));
    const text = status({ events, output: events.map((event) => `STARTED ${event.slug} worker=worker-a thread=t lane=claude`).join("\n") });
    expect(text.length).toBeLessThanOrEqual(3500);
    const shown = text.split("\n").filter((line) => line.startsWith("• ")).length;
    expect(text.endsWith(`\n...and ${200 - shown} more`)).toBe(true);
  });
});

describe("cleanLine", () => {
  test("removes credentials, control characters and excess length", () => {
    for (const url of ["https://me:secret@example.com/x.git", "ssh://secret@host/x", "https://h/x?token=secret", "https://h?mail=a@b&key=secret", "https://h#secret", "https://a/b:secret@h/x"]) {
      expect(cleanLine(`get ${url} failed`)).toBe(`get ${url.split("://")[0]}://*** failed`);
    }
    expect(cleanLine("see https://example.com/x.git")).toBe("see https://example.com/x.git");
    expect(cleanLine("Authorization: Bearer abc.def")).toBe("Authorization: Bearer ***");
    expect(cleanLine("token xoxb-1-abc here")).toBe("token *** here");
    expect(cleanLine("a\u0007b\nc")).toBe("a b c");
    expect(cleanLine("x".repeat(500)).length).toBe(200);
  });
});

describe("parseDispatchSlack", () => {
  const good = { user: "U0000001", tokenFile: "~/.secrets/bot" };
  test("accepts a user and a token file, and absence", () => {
    expect(parseDispatchSlack(good)).toEqual(good);
    expect(parseDispatchSlack(undefined)).toBeUndefined();
  });
  test.each([
    [{ ...good, user: "C0000001" }, "dispatch.slack.user"],
    [{ ...good, user: "D0000001" }, "dispatch.slack.user"],
    [{ ...good, user: "U0000001,C0000001" }, "dispatch.slack.user"],
    [{ ...good, tokenFile: "bot" }, "dispatch.slack.tokenFile"],
    [{ ...good, channel: "C0000001" }, "dispatch.slack.channel"],
    ["x", "dispatch.slack"],
  ])("refuses %j", (raw, named) => {
    expect(() => parseDispatchSlack(raw)).toThrow(named);
  });
});
