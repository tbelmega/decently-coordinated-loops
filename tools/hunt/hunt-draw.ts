// Where a firing starts, and what its record changes. Pure: git answers come in through
// `GitView`, randomness through a seed, so every pick can be checked and repeated.
//
// Order: an oversized commit already being examined in slices; else changed code after the
// mark, oldest commits first, within the area size limit; else a weighted random draw among
// the eligible area x lens cells; else nothing. The skill handles queued candidates before it
// asks for a start at all.
import type { HuntLens } from "./hunt-config.ts";
import { ancestorKeys, type Area, type CommitChanges } from "./hunt-map.ts";
import { membersDigest, own, type HuntPartial, type HuntState, type HuntYield } from "./hunt-state.ts";

/** A cell with this many examinations since its area's files last changed is not drawn. */
export const MAX_EXAMINATIONS_SINCE_CHANGE = 3;
export const FACTOR_FLOOR = 0.25;
export const FACTOR_CEILING = 4;
export const SEVERITY_POINTS = { P0: 3, P1: 2, P2: 1 } as const;
export type Severity = keyof typeof SEVERITY_POINTS;

export interface GitView {
  head: string;
  commitsAfter(from: string): string[];
  changesOf(commit: string): CommitChanges;
  /** Every path a commit after `from` up to the head touched, deleted ones included;
   * throws when `from` is unknown. */
  pathsTouchedSince(from: string): string[];
}

interface Common {
  /** Integration-branch head this start was computed at. */
  head: string;
  /** The state's mark and partial commit when this start was computed; `record` refuses a
   * start whose base no longer matches, so a stale or replayed start cannot move them. */
  baseMark: string;
  basePartial: HuntPartial | null;
  /** The state's revision when this start was computed; any record since makes it stale. */
  baseRevision: number;
  /** The mark `record` writes: changes up to here count as examined after this firing. */
  newMark: string;
  /** The partial commit `record` writes; null clears it. */
  partial: HuntPartial | null;
}

export type HuntStart =
  | (Common & { start: "changed"; from: string; to: string; files: string[]; removed: string[] })
  | (Common & { start: "cell"; area: string; lens: HuntLens; files: string[]; lines: number; seed: number; weight: number; examinedSinceChange: number })
  | (Common & { start: "none" });

export interface NextInput {
  state: HuntState;
  areas: readonly Area[];
  lenses: readonly HuntLens[];
  /** Line count of every mapped file at the head. */
  fileLines: ReadonlyMap<string, number>;
  /** Whether a path is left out of the map by the configured excludes. */
  excluded: (path: string) => boolean;
  maxLines: number;
  git: GitView;
  seed: number;
}

/** mulberry32: small, fast and deterministic for a 32-bit seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(value: number): number {
  return Math.min(FACTOR_CEILING, Math.max(FACTOR_FLOOR, value));
}

function rate(entry: HuntYield): number {
  return (entry.points + 1) / (entry.examinations + 1);
}

function totalRate(entries: readonly HuntYield[]): number {
  const points = entries.reduce((sum, e) => sum + e.points, 0);
  const examinations = entries.reduce((sum, e) => sum + e.examinations, 0);
  return (points + 1) / (examinations + 1);
}

function unexamined(entry: HuntYield | undefined): boolean {
  return entry === undefined || (entry.points === 0 && entry.examinations === 0);
}

/** The project's rate over all cell examinations. Every examination and every credited point
 * lands on exactly one area and one lens, so the area totals are the cell totals. */
function projectRate(state: HuntState): number {
  return totalRate(Object.values(state.areas));
}

/** A lens's weight factor: its rate over the project's, clamped; 1 before it has history. */
export function lensFactor(state: HuntState, lens: string): number {
  const entry = own(state.lenses, lens);
  if (unexamined(entry)) return 1;
  return clamp(rate(entry!) / projectRate(state));
}

/** An area's weight factor: its rate over the project's, clamped. Before it has history it
 * keeps the factor it inherited at a split, or takes its nearest recorded ancestor's. */
export function areaFactor(state: HuntState, key: string): number {
  const entry = own(state.areas, key);
  if (!unexamined(entry)) return clamp(rate(entry!) / projectRate(state));
  if (entry !== undefined) return entry.inheritedFactor;
  for (const ancestor of ancestorKeys(key)) {
    if (own(state.areas, ancestor) !== undefined) return areaFactor(state, ancestor);
  }
  return 1;
}

function sliceFiles(files: readonly string[], lines: ReadonlyMap<string, number>, maxLines: number): { taken: string[]; rest: string[] } {
  const taken: string[] = [];
  let total = 0;
  let index = 0;
  for (; index < files.length; index += 1) {
    const size = lines.get(files[index]!) ?? 0;
    if (taken.length > 0 && total + size > maxLines) break;
    taken.push(files[index]!);
    total += size;
  }
  return { taken, rest: files.slice(index) };
}

/** Examinations of a cell that still count: none once the area's member list differs from
 * the one examined (a file added, deleted, or moved to a sibling chunk), once any commit since
 * the cell was last examined touched one of its members (an edit later reverted included),
 * or when that commit can no longer be compared. */
function countSinceChange(input: NextInput, area: Area, lens: string, cache: Map<string, Set<string> | null>): number {
  const cell = own(input.state.cells, `${area.key}|${lens}`);
  if (cell === undefined || cell.examinedSinceChange === 0) return 0;
  if (cell.members !== membersDigest(area.files)) return 0;
  if (!cache.has(cell.lastCommit)) {
    try {
      cache.set(cell.lastCommit, new Set(input.git.pathsTouchedSince(cell.lastCommit)));
    } catch {
      cache.set(cell.lastCommit, null);
    }
  }
  const touched = cache.get(cell.lastCommit);
  if (touched === null || touched === undefined) return 0;
  return area.files.some((path) => touched.has(path)) ? 0 : cell.examinedSinceChange;
}

export function nextStart(input: NextInput): HuntStart {
  const { state, git, maxLines } = input;
  const lines = input.fileLines;
  const mapped = (file: string) => lines.has(file);
  const base = { head: git.head, baseMark: state.mark, basePartial: state.partial ?? null, baseRevision: state.revision ?? 0 };

  let mark = state.mark;
  if (state.partial !== undefined) {
    // A pending file deleted since is returned as removed with the first slice, so its
    // surviving callers are still looked at; one excluded since is dropped.
    const pending = state.partial.remaining.filter((file) => !input.excluded(file));
    const remaining = pending.filter(mapped);
    const deleted = pending.filter((file) => !mapped(file));
    if (remaining.length > 0 || deleted.length > 0) {
      const { taken, rest } = sliceFiles(remaining, lines, maxLines);
      const done = rest.length === 0;
      return {
        start: "changed",
        ...base,
        from: state.mark,
        to: state.partial.commit,
        files: taken,
        removed: deleted,
        newMark: done ? state.partial.commit : state.mark,
        partial: done ? null : { commit: state.partial.commit, remaining: rest },
      };
    }
    mark = state.partial.commit;
  }

  const selected: string[] = [];
  const removed: string[] = [];
  let total = 0;
  let lastTaken = mark;
  for (const commit of git.commitsAfter(mark)) {
    const changes = git.changesOf(commit);
    const files = changes.changed.filter((file) => mapped(file) && !selected.includes(file));
    // A deleted text file counts with its old size: its surviving callers are read against it.
    const goneFiles = changes.removed.filter((file) => !input.excluded(file.path) && !removed.includes(file.path));
    const gone = goneFiles.map((file) => file.path);
    const size = files.reduce((sum, file) => sum + (lines.get(file) ?? 0), 0) + goneFiles.reduce((sum, file) => sum + file.lines, 0);
    if (selected.length === 0 && removed.length === 0 && size > maxLines) {
      // Sliced by the changed files; the removed ones come with the first slice.
      const { taken, rest } = sliceFiles(files, lines, maxLines);
      return {
        start: "changed",
        ...base,
        from: lastTaken,
        to: commit,
        files: taken,
        removed: gone,
        newMark: rest.length === 0 ? commit : lastTaken,
        partial: rest.length === 0 ? null : { commit, remaining: rest },
      };
    }
    if ((files.length > 0 || gone.length > 0) && total + size > maxLines) break;
    selected.push(...files);
    removed.push(...gone);
    total += size;
    lastTaken = commit;
  }
  if (selected.length > 0 || removed.length > 0) {
    return { start: "changed", ...base, from: mark, to: lastTaken, files: selected, removed, newMark: lastTaken, partial: null };
  }

  // Every commit after the mark changed nothing mapped, so the mark moves to the last of them.
  const cache = new Map<string, Set<string> | null>();
  const cells: { area: Area; lens: HuntLens; weight: number; count: number }[] = [];
  for (const area of input.areas) {
    for (const lens of input.lenses) {
      const count = countSinceChange(input, area, lens, cache);
      if (count >= MAX_EXAMINATIONS_SINCE_CHANGE) continue;
      cells.push({ area, lens, weight: areaFactor(state, area.key) * lensFactor(state, lens), count });
    }
  }
  if (cells.length === 0) return { start: "none", ...base, newMark: lastTaken, partial: null };
  const sum = cells.reduce((acc, cell) => acc + cell.weight, 0);
  let point = seededRandom(input.seed)() * sum;
  let chosen = cells[cells.length - 1]!;
  for (const cell of cells) {
    point -= cell.weight;
    if (point < 0) {
      chosen = cell;
      break;
    }
  }
  return {
    start: "cell",
    ...base,
    area: chosen.area.key,
    lens: chosen.lens,
    files: chosen.area.files,
    lines: chosen.area.lines,
    seed: input.seed,
    weight: Number(chosen.weight.toFixed(4)),
    examinedSinceChange: chosen.count,
    newMark: lastTaken,
    partial: null,
  };
}

export interface Credit {
  /** The start a finding was found from: an area key, or `changed`. */
  start: string;
  lens: string;
  severity: Severity;
}

export interface RecordInput {
  at: string;
  start: HuntStart;
  /** The lens used; required for a changed-code start, taken from a drawn cell otherwise. */
  lens?: string;
  /** Findings that stood refutation this firing, credited where they were found. */
  credits: readonly Credit[];
  /** P0 and P1 findings filed this firing; zero makes the firing empty. */
  filed: number;
  areas: readonly Area[];
}

function yieldOf(record: Record<string, HuntYield>, key: string): HuntYield {
  const existing = own(record, key);
  if (existing !== undefined) return existing;
  const created = { points: 0, examinations: 0 };
  record[key] = created;
  return created;
}

/** Brings the state's areas in line with the current map: new areas inherit the factor of
 * the area they were split from, vanished ones are kept as history and marked gone. */
export function reconcileAreas(state: HuntState, areas: readonly Area[]): void {
  const current = new Set(areas.map((area) => area.key));
  for (const area of areas) {
    const entry = own(state.areas, area.key);
    if (entry === undefined) {
      state.areas[area.key] = { points: 0, examinations: 0, inheritedFactor: areaFactor(state, area.key) };
    } else if (entry.gone) delete entry.gone;
  }
  for (const [key, entry] of Object.entries(state.areas)) if (!current.has(key)) entry.gone = true;
}

/** The state after a firing. Pure: returns a new object. */
export function applyRecord(previous: HuntState, input: RecordInput): HuntState {
  const state: HuntState = structuredClone(previous);
  reconcileAreas(state, input.areas);
  const start = input.start;
  state.mark = start.newMark;
  if (start.partial === null) delete state.partial;
  else state.partial = start.partial;
  state.lastFiring = { at: input.at, commit: start.head };
  state.revision = (previous.revision ?? 0) + 1;
  state.emptyStreak = input.filed > 0 ? 0 : state.emptyStreak + 1;

  if (start.start === "cell") {
    const area = own(state.areas, start.area) ?? (state.areas[start.area] = { points: 0, examinations: 0, inheritedFactor: 1 });
    area.examinations += 1;
    yieldOf(state.lenses, start.lens).examinations += 1;
    state.cells[`${start.area}|${start.lens}`] = {
      examinedSinceChange: start.examinedSinceChange + 1,
      lastCommit: start.head,
      members: membersDigest(start.files),
    };
  } else if (start.start === "changed" && input.lens === undefined) {
    throw new Error("a changed-code firing needs --lens");
  }
  // A changed-code firing has no cell, so it moves no weights; its lens is for the ledger.
  for (const credit of input.credits) addPoints(state, credit, 1);
  return state;
}

/** Adds (sign 1) or takes back (sign -1, a confirmed false positive) a finding's points on
 * the cell it was found from. A finding from changed code has no cell and moves nothing, so
 * the area totals and the lens totals stay the same cell totals. */
export function addPoints(state: HuntState, credit: Credit, sign: 1 | -1): void {
  const area = credit.start === "changed" ? undefined : own(state.areas, credit.start);
  if (area === undefined) return;
  const points = SEVERITY_POINTS[credit.severity] * sign;
  for (const target of [area, yieldOf(state.lenses, credit.lens)]) {
    target.points = Math.max(0, target.points + points);
  }
}
