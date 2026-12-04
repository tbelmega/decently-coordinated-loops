import { describe, expect, test } from "bun:test";
import { addPoints, applyRecord, areaFactor, lensFactor, nextStart, type GitView, type NextInput } from "./hunt-draw.ts";
import { buildAreas, type MappedFile } from "./hunt-map.ts";
import { emptyHuntState, membersDigest, type HuntState } from "./hunt-state.ts";

const files: MappedFile[] = [
  { path: "backend/a.ts", lines: 60 },
  { path: "frontend/b.ts", lines: 60 },
  { path: "infra/c.ts", lines: 30 },
];
const areas = buildAreas(files, 100);
const fileLines = new Map(files.map((file) => [file.path, file.lines]));

/** A fake history: commits in order, each with the files it changed (and removed); `since`
 * gives the paths touched after a commit. */
function history(commits: [string, string[], string[]?][], since: Record<string, string[]> = {}): GitView {
  const ids = commits.map(([id]) => id);
  return {
    head: ids[ids.length - 1] ?? "base",
    commitsAfter: (from) => ids.slice(ids.indexOf(from) + 1),
    changesOf: (commit) => {
      const found = commits.find(([id]) => id === commit);
      return { changed: found?.[1] ?? [], removed: (found?.[2] ?? []).map((path) => ({ path, lines: 10 })) };
    },
    pathsTouchedSince: (from) => {
      if (since[from] === undefined) throw new Error(`unknown ${from}`);
      return since[from]!;
    },
  };
}

function input(state: HuntState, git: GitView, overrides: Partial<NextInput> = {}): NextInput {
  return { state, areas, lenses: ["logic-and-state", "adversarial-input"], fileLines, excluded: (path) => path.endsWith(".lock"), maxLines: 100, git, seed: 7, ...overrides };
}

describe("nextStart: changed code", () => {
  test("returns commits after the mark, oldest first, within the size limit", () => {
    const git = history([["base", []], ["c1", ["backend/a.ts"]], ["c2", ["infra/c.ts"]], ["c3", ["frontend/b.ts"]]]);
    const start = nextStart(input(emptyHuntState("base"), git));
    expect(start).toMatchObject({ start: "changed", from: "base", to: "c2", files: ["backend/a.ts", "infra/c.ts"], newMark: "c2", partial: null });
  });

  test("slices an oversized commit and keeps the mark before it until the last slice", () => {
    const git = history([["base", []], ["big", ["backend/a.ts", "frontend/b.ts", "infra/c.ts"]], ["later", ["infra/c.ts"]]]);
    const first = nextStart(input(emptyHuntState("base"), git));
    expect(first).toMatchObject({ start: "changed", files: ["backend/a.ts"], newMark: "base", partial: { commit: "big", remaining: ["frontend/b.ts", "infra/c.ts"] } });

    const afterFirst = applyRecord(emptyHuntState("base"), { at: "t1", start: first, lens: "logic-and-state", credits: [], filed: 0, areas });
    const second = nextStart(input(afterFirst, git));
    // The partial commit is continued before newer commits.
    expect(second).toMatchObject({ start: "changed", files: ["frontend/b.ts", "infra/c.ts"], newMark: "big", partial: null });

    const afterSecond = applyRecord(afterFirst, { at: "t2", start: second, lens: "logic-and-state", credits: [], filed: 0, areas });
    expect(afterSecond.partial).toBeUndefined();
    expect(nextStart(input(afterSecond, git))).toMatchObject({ start: "changed", from: "big", files: ["infra/c.ts"] });
  });

  test("commits that change nothing mapped are skipped and move the mark", () => {
    const git = history([["base", []], ["docs", ["yarn.lock"]]], {});
    const start = nextStart(input(emptyHuntState("base"), git));
    expect(start).toMatchObject({ start: "cell", newMark: "docs" });
  });
});

describe("nextStart: deletions", () => {
  test("a deletion-only commit is a changed start with the removed paths", () => {
    const git = history([["base", []], ["rm", [], ["backend/old.ts"]]]);
    expect(nextStart(input(emptyHuntState("base"), git))).toMatchObject({ start: "changed", files: [], removed: ["backend/old.ts"], newMark: "rm" });
  });
});

describe("nextStart: weighted draw", () => {
  const quiet = history([["base", []]], { base: [] });

  test("the same state and seed give the same cell", () => {
    const a = nextStart(input(emptyHuntState("base"), quiet, { seed: 42 }));
    const b = nextStart(input(emptyHuntState("base"), quiet, { seed: 42 }));
    expect(a).toEqual(b);
    expect(a.start).toBe("cell");
  });

  test("a cell examined 3 times since its files changed is never drawn; a change makes it eligible again", () => {
    const state = emptyHuntState("base");
    for (const area of areas) for (const lens of ["logic-and-state", "adversarial-input"]) {
      state.cells[`${area.key}|${lens}`] = { examinedSinceChange: 3, lastCommit: "base", members: membersDigest(area.files) };
    }
    state.cells["infra|adversarial-input"]!.examinedSinceChange = 2;
    for (let seed = 0; seed < 20; seed += 1) {
      expect(nextStart(input(state, quiet, { seed }))).toMatchObject({ start: "cell", area: "infra", lens: "adversarial-input", examinedSinceChange: 2 });
    }
    state.cells["infra|adversarial-input"]!.examinedSinceChange = 3;
    expect(nextStart(input(state, quiet))).toMatchObject({ start: "none", newMark: "base" });

    const changed = history([["base", []]], { base: ["frontend/b.ts"] });
    const drawn = new Set<string>();
    for (let seed = 0; seed < 40; seed += 1) {
      const start = nextStart(input(state, changed, { seed }));
      if (start.start === "cell") drawn.add(`${start.area}|${start.examinedSinceChange}`);
    }
    expect([...drawn]).toEqual(["frontend|0"]);
  });

  test("a reverted edit or a deleted file in an exhausted area makes its cells eligible again", () => {
    const state = emptyHuntState("base");
    for (const area of areas) for (const lens of ["logic-and-state", "adversarial-input"]) {
      state.cells[`${area.key}|${lens}`] = { examinedSinceChange: 3, lastCommit: "base", members: membersDigest(area.files) };
    }
    // A member the history touched, though the net diff may be empty.
    const edited = history([["base", []]], { base: ["frontend/b.ts"] });
    expect(nextStart(input(state, edited, { seed: 5 }))).toMatchObject({ start: "cell", area: "frontend", examinedSinceChange: 0 });
    // A member examined then and deleted since: the member list differs.
    for (const lens of ["logic-and-state", "adversarial-input"]) state.cells[`frontend|${lens}`]!.members = membersDigest(["frontend/b.ts", "frontend/gone.ts"]);
    const deleted = history([["base", []]], { base: ["frontend/gone.ts"] });
    expect(nextStart(input(state, deleted, { seed: 5 }))).toMatchObject({ start: "cell", area: "frontend", examinedSinceChange: 0 });
  });

  test("a drawn cell carries its exact files", () => {
    const start = nextStart(input(emptyHuntState("base"), quiet, { seed: 1 }));
    if (start.start !== "cell") throw new Error("expected a cell");
    expect(start.files).toEqual(areas.find((a) => a.key === start.area)!.files);
    expect(start.lines).toBe(areas.find((a) => a.key === start.area)!.lines);
  });

  test("an unknown last commit counts as changed rather than excluding the cell", () => {
    const state = emptyHuntState("base");
    for (const area of areas) for (const lens of ["logic-and-state", "adversarial-input"]) {
      state.cells[`${area.key}|${lens}`] = { examinedSinceChange: 3, lastCommit: "gone", members: membersDigest(area.files) };
    }
    expect(nextStart(input(state, quiet)).start).toBe("cell");
  });

  test("weights follow the factors: a high-yield area is drawn more often", () => {
    const state = emptyHuntState("base");
    state.areas.backend = { points: 6, examinations: 2, inheritedFactor: 1 };
    state.areas.frontend = { points: 0, examinations: 6, inheritedFactor: 1 };
    state.areas.infra = { points: 0, examinations: 6, inheritedFactor: 1 };
    const counts: Record<string, number> = {};
    for (let seed = 0; seed < 400; seed += 1) {
      const start = nextStart(input(state, quiet, { seed }));
      if (start.start === "cell") counts[start.area] = (counts[start.area] ?? 0) + 1;
    }
    expect(counts.backend!).toBeGreaterThan(counts.frontend! * 3);
    expect(counts.frontend!).toBeGreaterThan(0);
  });
});

describe("factors", () => {
  test("start at 1, are clamped to [0.25, 4], and new split areas inherit", () => {
    const state = emptyHuntState("base");
    expect(areaFactor(state, "backend")).toBe(1);
    expect(lensFactor(state, "logic-and-state")).toBe(1);
    state.areas.backend = { points: 30, examinations: 1, inheritedFactor: 1 };
    state.areas.frontend = { points: 0, examinations: 40, inheritedFactor: 1 };
    expect(areaFactor(state, "backend")).toBe(4);
    expect(areaFactor(state, "frontend")).toBe(0.25);
    // `backend/api` was split out of `backend` and has no history yet.
    expect(areaFactor(state, "backend/api")).toBe(4);
  });
});

describe("applyRecord", () => {
  const quiet = history([["base", []]], { base: [] });

  test("a drawn cell is credited, the streak grows on an empty firing and resets on a filed one", () => {
    const start = nextStart(input(emptyHuntState("base"), quiet));
    if (start.start !== "cell") throw new Error("expected a cell");
    const empty = applyRecord(emptyHuntState("base"), { at: "t1", start, credits: [], filed: 0, areas });
    expect(empty.emptyStreak).toBe(1);
    expect(empty.areas[start.area]!.examinations).toBe(1);
    expect(empty.lenses[start.lens]!.examinations).toBe(1);
    expect(empty.cells[`${start.area}|${start.lens}`]).toEqual({ examinedSinceChange: 1, lastCommit: "base", members: membersDigest(start.files) });
    expect(empty.lastFiring).toEqual({ at: "t1", commit: "base" });

    const filed = applyRecord(empty, { at: "t2", start, credits: [{ start: start.area, lens: start.lens, severity: "P1" }], filed: 1, areas });
    expect(filed.emptyStreak).toBe(0);
    expect(filed.areas[start.area]!.points).toBe(2);
    expect(filed.lenses[start.lens]!.points).toBe(2);
  });

  test("a minor finding earns points but leaves the firing empty", () => {
    const start = nextStart(input(emptyHuntState("base"), quiet));
    if (start.start !== "cell") throw new Error("expected a cell");
    const state = applyRecord(emptyHuntState("base"), { at: "t", start, credits: [{ start: start.area, lens: start.lens, severity: "P2" }], filed: 0, areas });
    expect(state.emptyStreak).toBe(1);
    expect(state.areas[start.area]!.points).toBe(1);
  });

  test("a changed-code firing needs a lens and moves no weights", () => {
    const git = history([["base", []], ["c1", ["infra/c.ts"]]]);
    const start = nextStart(input(emptyHuntState("base"), git));
    expect(() => applyRecord(emptyHuntState("base"), { at: "t", start, credits: [], filed: 0, areas })).toThrow("needs --lens");
    const credits = [{ start: "changed", lens: "previous-release-state", severity: "P1" as const }];
    const state = applyRecord(emptyHuntState("base"), { at: "t", start, lens: "previous-release-state", credits, filed: 1, areas });
    expect(state.lenses["previous-release-state"]).toBeUndefined();
    expect(state.areas.infra!.examinations).toBe(0);
    expect(state.mark).toBe("c1");
    expect(state.emptyStreak).toBe(0);
  });

  test("area and lens factors share one project baseline", () => {
    const state = emptyHuntState("base");
    state.areas.infra = { points: 4, examinations: 2, inheritedFactor: 1 };
    state.areas.backend = { points: 0, examinations: 6, inheritedFactor: 1 };
    state.lenses["logic-and-state"] = { points: 4, examinations: 2 };
    state.lenses["adversarial-input"] = { points: 0, examinations: 6 };
    // Project rate (4+1)/(8+1); infra's and the lens's rate (4+1)/(2+1): the same factor.
    expect(areaFactor(state, "infra")).toBeCloseTo(lensFactor(state, "logic-and-state"));
    expect(areaFactor(state, "infra")).toBeCloseTo((5 / 3) / (5 / 9));
  });

  test("areas missing from the map are kept as gone; split children inherit the parent's factor", () => {
    const state = emptyHuntState("base");
    state.areas.backend = { points: 30, examinations: 1, inheritedFactor: 1 };
    state.areas.frontend = { points: 0, examinations: 40, inheritedFactor: 1 };
    const split = buildAreas([{ path: "backend/api/a.ts", lines: 80 }, { path: "backend/jobs/b.ts", lines: 80 }, { path: "frontend/b.ts", lines: 10 }], 100);
    const start = { start: "none" as const, head: "base", baseMark: "base", basePartial: null, baseRevision: 0, newMark: "base", partial: null };
    const next = applyRecord(state, { at: "t", start, credits: [], filed: 0, areas: split });
    expect(next.areas.backend!.gone).toBe(true);
    expect(next.areas["backend/api"]).toEqual({ points: 0, examinations: 0, inheritedFactor: 4 });
    expect(next.areas.frontend!.gone).toBeUndefined();
  });

  test("chunks of a loose-file area inherit its factor", () => {
    const state = emptyHuntState("base");
    state.areas["x/*"] = { points: 30, examinations: 1, inheritedFactor: 1 };
    state.areas.other = { points: 0, examinations: 40, inheritedFactor: 1 };
    const chunked = buildAreas([{ path: "x/a.ts", lines: 80 }, { path: "x/b.ts", lines: 80 }, { path: "x/sub/c.ts", lines: 80 }], 100);
    const start = { start: "none" as const, head: "base", baseMark: "base", basePartial: null, baseRevision: 0, newMark: "base", partial: null };
    const next = applyRecord(state, { at: "t", start, credits: [], filed: 0, areas: chunked });
    expect(next.areas["x/*:a.ts"]).toEqual({ points: 0, examinations: 0, inheritedFactor: 4 });
    expect(next.areas["x/*:b.ts"]!.inheritedFactor).toBe(4);
  });

  test("a confirmed false positive takes its points back", () => {
    const state = emptyHuntState("base");
    state.areas.infra = { points: 2, examinations: 1, inheritedFactor: 1 };
    state.lenses["logic-and-state"] = { points: 2, examinations: 1 };
    addPoints(state, { start: "infra", lens: "logic-and-state", severity: "P1" }, -1);
    expect(state.areas.infra!.points).toBe(0);
    expect(state.lenses["logic-and-state"]!.points).toBe(0);
  });
});

describe("review round 2: membership, excludes and pending deletions", () => {
  test("a file of a partial commit deleted since is returned as removed, not dropped", () => {
    const git = history([["base", []], ["big", ["backend/a.ts", "frontend/b.ts", "infra/c.ts"]]]);
    const first = nextStart(input(emptyHuntState("base"), git));
    const after = applyRecord(emptyHuntState("base"), { at: "t1", start: first, lens: "logic-and-state", credits: [], filed: 0, areas });
    // frontend/b.ts was deleted at the head since the first slice.
    const without = new Map([...fileLines].filter(([path]) => path !== "frontend/b.ts"));
    const second = nextStart(input(after, git, { fileLines: without }));
    expect(second).toMatchObject({ start: "changed", files: ["infra/c.ts"], removed: ["frontend/b.ts"], newMark: "big", partial: null });
  });

  test("removed paths matching an exclude do not start a changed-code firing", () => {
    const git = history([["base", []], ["cleanup", [], ["vendor.lock"]]]);
    expect(nextStart(input(emptyHuntState("base"), git)).start).toBe("cell");
  });

  test("an exhausted cell stays out when only an excluded file or a sibling chunk changed", () => {
    const loose = buildAreas([{ path: "x/a.ts", lines: 80 }, { path: "x/b.ts", lines: 80 }, { path: "x/sub/c.ts", lines: 80 }], 100);
    const lines = new Map([["x/a.ts", 80], ["x/b.ts", 80], ["x/sub/c.ts", 80]]);
    const state = emptyHuntState("base");
    for (const area of loose) state.cells[`${area.key}|logic-and-state`] = { examinedSinceChange: 3, lastCommit: "seen", members: membersDigest(area.files) };
    const git = history([["base", []]], { seen: ["x/b.ts", "x/z.lock"] });
    const start = nextStart(input(state, git, { areas: loose, fileLines: lines, lenses: ["logic-and-state"] }));
    // Only x/b.ts's own chunk is open again.
    expect(start).toMatchObject({ start: "cell", area: "x/*:b.ts" });
  });

  test("a chunk that lost or gained a member reopens; a sibling with the same members stays out", () => {
    const loose = buildAreas([{ path: "x/a.ts", lines: 80 }, { path: "x/b.ts", lines: 80 }], 100);
    const lines = new Map([["x/a.ts", 80], ["x/b.ts", 80]]);
    const state = emptyHuntState("base");
    for (const area of loose) state.cells[`${area.key}|logic-and-state`] = { examinedSinceChange: 3, lastCommit: "seen", members: membersDigest(area.files) };
    // x/gone.ts was in the a.ts chunk when it was examined, and was deleted since.
    state.cells["x/*:a.ts|logic-and-state"]!.members = membersDigest(["x/a.ts", "x/gone.ts"]);
    const git = history([["base", []]], { seen: ["x/gone.ts"] });
    for (let seed = 0; seed < 10; seed += 1) {
      expect(nextStart(input(state, git, { areas: loose, fileLines: lines, lenses: ["logic-and-state"], seed }))).toMatchObject({ start: "cell", area: "x/*:a.ts" });
    }
  });

  test("an area named like an Object property has no history until it gets one", () => {
    const odd = buildAreas([{ path: "constructor/a.ts", lines: 80 }, { path: "other/b.ts", lines: 80 }], 100);
    const start = nextStart(input(emptyHuntState("base"), history([["base", []]]), { areas: odd, fileLines: new Map([["constructor/a.ts", 80], ["other/b.ts", 80]]) }));
    expect(start.start).toBe("cell");
    if (start.start === "cell") expect(start.weight).toBe(1);
    expect(areaFactor(emptyHuntState("base"), "constructor")).toBe(1);
  });

  test("a deleted text file counts with its old size against the limit", () => {
    const git = history([["base", []], ["c1", ["backend/a.ts"]], ["c2", [], ["old/big.ts"]]]);
    const big: GitView = { ...git, changesOf: (commit) => (commit === "c2" ? { changed: [], removed: [{ path: "old/big.ts", lines: 90 }] } : git.changesOf(commit)) };
    // 60 lines changed plus 90 deleted exceed the limit of 100: the deletion waits.
    expect(nextStart(input(emptyHuntState("base"), big))).toMatchObject({ start: "changed", files: ["backend/a.ts"], removed: [], newMark: "c1" });
  });

  test("each record advances the revision a start is checked against", () => {
    const git = history([["base", []]]);
    const start = nextStart(input(emptyHuntState("base"), git));
    expect(start.baseRevision).toBe(0);
    const after = applyRecord(emptyHuntState("base"), { at: "t", start, credits: [], filed: 0, areas });
    expect(after.revision).toBe(1);
    expect(nextStart(input(after, git)).baseRevision).toBe(1);
  });
});
