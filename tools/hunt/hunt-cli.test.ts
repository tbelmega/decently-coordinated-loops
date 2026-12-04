import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHunt, type CliIO } from "./hunt-cli.ts";
import { appendFiringRow, ledgerTemplate, updateSummary } from "./hunt-ledger.ts";
import { readHuntState } from "./hunt-state.ts";
import { fixtureRepo } from "./test-fixture.ts";

function setup(huntBlock: Record<string, unknown> = {}) {
  const repo = fixtureRepo();
  const base = repo.commit({ "backend/a.ts": "a\n".repeat(60), "frontend/b.ts": "b\n".repeat(60), "yarn.lock": "x\n".repeat(500) });
  const dataRepo = mkdtempSync(join(tmpdir(), "loops-hunt-data-"));
  writeFileSync(
    join(dataRepo, "loops.json"),
    JSON.stringify({
      trackers: { board: { kind: "github-projects", workspace: "Org/app", team: "1", statusMap: { "in-progress": "In progress" } } },
      projects: { app: { repo: repo.dir, tracker: "board" } },
      hunt: { app: { lane: "codex", areaMaxLines: 100, exclude: ["*.lock"], issues: { github: "Org/app" }, ...huntBlock } },
    }),
  );
  const out: string[] = [];
  const io: CliIO = { out: (line) => out.push(line), now: () => new Date("2026-12-05T10:00:00Z"), home: "/nonexistent" };
  const run = (...args: string[]) => {
    out.length = 0;
    runHunt([...args, "--project", "app", "--data-repo", dataRepo, "--ref", "master"], io);
    return out.join("\n");
  };
  const scratch = mkdtempSync(join(tmpdir(), "loops-hunt-start-"));
  let draws = 0;
  /** Runs `next --out` and returns the start file and its parsed start. */
  /** Takes the firing marker for `token` unless it already holds it, runs `next --out` and
   * returns the start file and its parsed start. */
  const draw = (token: string, ...args: string[]) => {
    draws += 1;
    const file = join(scratch, `start-${draws}.json`);
    run("begin", "--token", token);
    run("next", "--token", token, ...args, "--out", file);
    return { file, start: JSON.parse(readFileSync(file, "utf8")) };
  };
  /** Writes a credits file. */
  const credits = (entries: unknown[]) => {
    draws += 1;
    const file = join(scratch, `credits-${draws}.json`);
    writeFileSync(file, JSON.stringify(entries));
    return file;
  };
  return { repo, base, dataRepo, run, draw, credits };
}

describe("cli-hunt", () => {
  test("init, next, record: a full firing on a drawn cell", () => {
    const { base, dataRepo, run, draw } = setup();
    expect(run("init")).toContain(`mark ${base}`);
    expect(existsSync(join(dataRepo, "hunt", "app.md"))).toBe(true);
    expect(() => run("init")).toThrow("already exist");

    const map = run("map");
    expect(map).toContain("backend\t60 lines");
    expect(map).not.toContain("yarn.lock");

    expect(() => run("next", "--token", "tok1")).toThrow("no firing holds");
    run("begin", "--token", "tok1");
    expect(existsSync(join(dataRepo, "hunt", "app.firing.json"))).toBe(true);
    const startText = run("next", "--token", "tok1", "--seed", "3");
    const start = JSON.parse(startText);
    expect(start).toMatchObject({ start: "cell", seed: 3, head: base });
    expect(run("next", "--token", "tok1", "--seed", "3")).toBe(startText);
    const { file } = draw("tok1", "--seed", "3");

    run("record", "--start-file", file, "--outcome", "nothing", "--token", "tok1", "--filed", "0");
    expect(existsSync(join(dataRepo, "hunt", "app.firing.json"))).toBe(false);
    const state = readHuntState(dataRepo, "app")!;
    expect(state.emptyStreak).toBe(1);
    expect(state.areas[start.area].examinations).toBe(1);
    const ledger = readFileSync(join(dataRepo, "hunt", "app.md"), "utf8");
    expect(ledger).toContain(`| 2026-12-05 | tok1 | ${base.slice(0, 12)} | ${start.area} | ${start.lens} | 3 | nothing | - |`);
    expect(ledger).toContain("Last 30 days: 1 firings, 0 filed");
  });

  test("new commits come first as changed code, then the mark moves past them", () => {
    const { repo, run, dataRepo, draw, credits } = setup();
    run("init");
    const change = repo.commit({ "frontend/b.ts": "c\n".repeat(10), "yarn.lock": "y\n" });
    const { file, start } = draw("t");
    expect(start).toMatchObject({ start: "changed", to: change, files: ["frontend/b.ts"] });
    expect(() => run("record", "--start-file", file, "--outcome", "nothing", "--token", "t", "--filed", "0")).toThrow("needs --lens");
    run("record", "--start-file", file, "--outcome", "filed app-x", "--token", "t", "--filed", "1", "--lens", "logic-and-state", "--credits-file", credits([{ candidate: "c1", start: "changed", lens: "logic-and-state", severity: "P1" }]));
    const state = readHuntState(dataRepo, "app")!;
    expect(state.mark).toBe(change);
    expect(state.emptyStreak).toBe(0);
    // A changed-code firing has no cell, so it moves no weights.
    expect(state.lenses["logic-and-state"]).toBeUndefined();
    expect(draw("t2").start.start).toBe("cell");
  });

  test("uncredit takes a false positive's points back exactly once", () => {
    const { run, dataRepo, draw, credits } = setup();
    run("init");
    const { file, start } = draw("t", "--seed", "1");
    const earned = credits([
      { candidate: "y", start: start.area, lens: start.lens, severity: "P0" },
      { candidate: "w", start: start.area, lens: start.lens, severity: "P1" },
    ]);
    run("record", "--start-file", file, "--outcome", "filed app-y, app-w", "--token", "t", "--filed", "2", "--credits-file", earned);
    expect(readHuntState(dataRepo, "app")!.areas[start.area].points).toBe(5);
    expect(run("uncredit", "--candidate", "y")).toContain("took back 3 points");
    expect(run("uncredit", "--candidate", "y")).toContain("already taken back");
    // The repeat leaves w's points alone.
    expect(readHuntState(dataRepo, "app")!.areas[start.area].points).toBe(2);
    expect(run("uncredit", "--candidate", "unknown")).toContain("nothing to take back");
  });

  test("refuses a missing block, a refused block, and a missing state file", () => {
    const { run, dataRepo } = setup();
    expect(() => run("next", "--token", "x")).toThrow("run init first");
    writeFileSync(join(dataRepo, "loops.json"), JSON.stringify({ projects: { app: { repo: "/x" } }, hunt: { app: { lane: "codex" } } }));
    expect(() => run("next", "--token", "x")).toThrow("hunt section refused");
    writeFileSync(join(dataRepo, "loops.json"), JSON.stringify({ projects: { app: { repo: "/x" } } }));
    expect(() => run("next", "--token", "x")).toThrow("no hunt.app block");
  });
});

describe("ledger", () => {
  test("the summary counts the last 30 days of firings and confirmed false positives", () => {
    let text = ledgerTemplate("app");
    text = text.replace(
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n| 1 | c-a | P1 | app-a | #1 | 2026-12-01 | - | - | confirmed 2026-12-03 | yes | auto | 0 |\n| 2 | c-b | P1 | app-b | #2 | 2026-10-01 | - | - | confirmed 2026-10-02 | no | auto | 0 |",
    );
    const row = (date: string, outcome: string) => ({ date, token: "t", commit: "c", start: "s", lens: "l", seed: "-", outcome, refs: "-" });
    text = appendFiringRow(text, row("2026-10-01", "filed app-old"));
    text = appendFiringRow(text, row("2026-12-01", "filed app-a, minor, refuted"));
    text = appendFiringRow(text, row("2026-12-02", "refuted, refuted"));
    text = appendFiringRow(text, row("2026-12-03", "nothing | pipe"));
    const summary = updateSummary(text, "2026-12-05").split("\n").find((line) => line.startsWith("Last 30 days:"));
    expect(summary).toBe("Last 30 days: 3 firings, 1 filed, 1 minor, 3 refuted, 1 false positives");
  });
});

describe("record without a start", () => {
  test("keeps the mark and a partial commit, and still counts the firing", () => {
    const { repo, run, dataRepo, draw } = setup();
    run("init");
    const big = repo.commit({ "backend/a.ts": "z\n".repeat(80), "frontend/b.ts": "z\n".repeat(80) });
    const { file, start } = draw("t");
    expect(start.partial).toMatchObject({ commit: big });
    run("record", "--start-file", file, "--outcome", "nothing", "--token", "t", "--filed", "0", "--lens", "logic-and-state");
    const before = readHuntState(dataRepo, "app")!;
    run("begin", "--token", "t2");
    run("record", "--outcome", "braked", "--token", "t2", "--filed", "0");
    const after = readHuntState(dataRepo, "app")!;
    expect(after.mark).toBe(before.mark);
    expect(after.partial).toEqual(before.partial);
    expect(after.emptyStreak).toBe(2);
  });
});

describe("firing marker", () => {
  test("a second firing is refused while one holds the marker, however old", () => {
    const { run, dataRepo } = setup();
    run("init");
    run("begin", "--token", "scheduled-1");
    expect(() => run("begin", "--token", "attended-1")).toThrow("holds the marker");
    expect(() => run("next", "--token", "attended-1")).toThrow("holds the marker");
    expect(() => run("record", "--outcome", "nothing", "--token", "attended-1", "--filed", "0")).toThrow("holds the marker");
    // The holder re-running begin only confirms it.
    expect(run("begin", "--token", "scheduled-1")).toContain("still holds");
    // An old marker is never taken over; the refusal asks for the owner.
    writeFileSync(join(dataRepo, "hunt", "app.firing.json"), JSON.stringify({ token: "scheduled-1", started: "2026-12-04T09:00:00Z" }));
    expect(() => run("begin", "--token", "attended-1")).toThrow("ask the owner to remove");
    expect(JSON.parse(readFileSync(join(dataRepo, "hunt", "app.firing.json"), "utf8")).token).toBe("scheduled-1");
  });
});

describe("record safety", () => {
  test("a retried record of the same firing changes nothing", () => {
    const { run, dataRepo, draw, credits } = setup();
    run("init");
    const { file, start } = draw("tok", "--seed", "2");
    const args = ["record", "--start-file", file, "--outcome", "filed app-z", "--token", "tok", "--filed", "1", "--credits-file", credits([{ candidate: "z", start: start.area, lens: start.lens, severity: "P1" }])];
    run(...args);
    const once = readFileSync(join(dataRepo, "hunt", "app.json"), "utf8");
    const ledger = readFileSync(join(dataRepo, "hunt", "app.md"), "utf8");
    expect(run(...args)).toContain("already recorded");
    expect(readFileSync(join(dataRepo, "hunt", "app.json"), "utf8")).toBe(once);
    expect(readFileSync(join(dataRepo, "hunt", "app.md"), "utf8")).toBe(ledger);
  });

  test("a record cut off after its state write is completed from the state by the next writer", () => {
    const { run, dataRepo, draw } = setup();
    run("init");
    const ledgerPath = join(dataRepo, "hunt", "app.md");
    const before = readFileSync(ledgerPath, "utf8");
    const { file } = draw("tok", "--seed", "2");
    run("record", "--start-file", file, "--outcome", "nothing", "--token", "tok", "--filed", "0");
    writeFileSync(ledgerPath, before); // as if the process died before writing the ledger
    // A later worker has none of the original arguments; any writing command completes it.
    run("uncredit", "--candidate", "none");
    const ledger = readFileSync(ledgerPath, "utf8");
    expect(ledger.split("| tok |").length).toBe(2);
    expect(ledger).toContain("| nothing |");
    expect(readHuntState(dataRepo, "app")!.emptyStreak).toBe(1);
  });

  test("a start computed before another firing recorded is refused", () => {
    const { repo, run, draw } = setup();
    run("init");
    repo.commit({ "frontend/b.ts": "q\n" });
    const { file } = draw("a");
    run("record", "--start-file", file, "--outcome", "nothing", "--token", "a", "--filed", "0", "--lens", "adversarial-input");
    run("begin", "--token", "b");
    expect(() => run("record", "--start-file", file, "--outcome", "nothing", "--token", "b", "--filed", "0", "--lens", "adversarial-input")).toThrow("no longer matches");
  });

  test("two cell draws from the same state: the second record is refused", () => {
    const { run, dataRepo, draw } = setup();
    run("init");
    const one = draw("a", "--seed", "1");
    const two = draw("a", "--seed", "2");
    run("record", "--start-file", one.file, "--outcome", "nothing", "--token", "a", "--filed", "0");
    run("begin", "--token", "b");
    expect(() => run("record", "--start-file", two.file, "--outcome", "nothing", "--token", "b", "--filed", "0")).toThrow("no longer matches");
    expect(readHuntState(dataRepo, "app")!.recorded).toEqual(["a"]);
  });

  test("a held writer lock refuses a second writer without reading the lock", () => {
    const { run, dataRepo, draw } = setup();
    run("init");
    const { file } = draw("a");
    const secret = join(dataRepo, "secret.txt");
    writeFileSync(secret, "TOKEN-VALUE\n");
    symlinkSync(secret, join(dataRepo, "hunt", "app.lock"));
    let message = "";
    try {
      run("record", "--start-file", file, "--outcome", "nothing", "--token", "a", "--filed", "0");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("another hunt command is writing");
    expect(message).not.toContain("TOKEN-VALUE");
    rmSync(join(dataRepo, "hunt", "app.lock"));
    run("record", "--start-file", file, "--outcome", "nothing", "--token", "a", "--filed", "0");
    expect(existsSync(join(dataRepo, "hunt", "app.lock"))).toBe(false);
  });

  test("paths and credits with shell syntax travel in files untouched", () => {
    const { repo, run, dataRepo, draw, credits } = setup();
    run("init");
    repo.commit({ "frontend/it's $(x).ts": "q\n" });
    const { file, start } = draw("a");
    expect(start.files).toEqual(["frontend/it's $(x).ts"]);
    run("record", "--start-file", file, "--outcome", "nothing", "--token", "a", "--filed", "0", "--lens", "adversarial-input");
    expect(readHuntState(dataRepo, "app")!.emptyStreak).toBe(1);
    const cell = draw("b", "--seed", "4");
    run("record", "--start-file", cell.file, "--outcome", "filed x", "--token", "b", "--filed", "1", "--credits-file", credits([{ candidate: "q", start: cell.start.area, lens: cell.start.lens, severity: "P1" }]));
    expect(readHuntState(dataRepo, "app")!.findings?.q?.start).toBe(cell.start.area);
  });

  test("a malformed credits file is refused before anything is written", () => {
    const { run, dataRepo, draw, credits } = setup();
    run("init");
    const { file } = draw("a");
    const before = readFileSync(join(dataRepo, "hunt", "app.json"), "utf8");
    for (const bad of [[{ candidate: "Bad Id", start: "x", lens: "logic-and-state", severity: "P1" }], [{ candidate: "c", start: "x", lens: "nope", severity: "P1" }], [{ candidate: "c", start: "x", lens: "logic-and-state", severity: "P3" }]]) {
      expect(() => run("record", "--start-file", file, "--outcome", "x", "--token", "a", "--filed", "0", "--credits-file", credits(bad))).toThrow("--credits-file entry 0");
    }
    expect(readFileSync(join(dataRepo, "hunt", "app.json"), "utf8")).toBe(before);
  });

  test("changed code may be recorded with a catalogue lens outside the configured draw lenses", () => {
    const { repo, run, dataRepo, draw } = setup({ lenses: ["adversarial-input"] });
    run("init");
    repo.commit({ "frontend/b.ts": "q\n" });
    run("record", "--start-file", draw("a").file, "--outcome", "nothing", "--token", "a", "--filed", "0", "--lens", "previous-release-state");
    expect(readHuntState(dataRepo, "app")!.emptyStreak).toBe(1);
  });

  test("init completes an interrupted first run and refuses symlinked hunt files", () => {
    const { run, dataRepo } = setup();
    run("init");
    rmSync(join(dataRepo, "hunt", "app.md"));
    expect(run("init")).toContain("initialized");
    expect(existsSync(join(dataRepo, "hunt", "app.md"))).toBe(true);

    const other = setup();
    const target = join(other.dataRepo, "target.md");
    writeFileSync(target, "# not a ledger\n");
    mkdirSync(join(other.dataRepo, "hunt"));
    symlinkSync(target, join(other.dataRepo, "hunt", "app.md"));
    expect(() => other.run("init")).toThrow("is a symlink");
    expect(readFileSync(target, "utf8")).toBe("# not a ledger\n");
  });
});
