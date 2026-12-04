// The machine state of one project's bug hunt: `hunt/<project>.json` in the data repo, written
// only by `cli-hunt.ts` and read by central dispatch for the backoff. Live coordination data.
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import type { HuntConfig } from "./hunt-config.ts";
import type { FiringRow } from "./hunt-ledger.ts";

export interface HuntYield {
  /** Severity points of findings that stood refutation (P0 3, P1 2, P2 1). */
  points: number;
  examinations: number;
}

export interface HuntAreaState extends HuntYield {
  /** The factor a split area's children start from: the parent's factor at the split. */
  inheritedFactor: number;
  /** True once the area no longer exists in the map; its history is kept, it is not drawn. */
  gone?: boolean;
}

export interface HuntCellState {
  /** Examinations since any of the area's files last changed. */
  examinedSinceChange: number;
  /** Integration-branch commit of the cell's last examination. */
  lastCommit: string;
  /** `membersDigest` of the area's files at that examination: a cell whose area gained or
   * lost a file since counts as changed. Absent in older state, which then counts as changed. */
  members?: string;
}

/** A digest of an area's member list, order-independent. */
export function membersDigest(files: readonly string[]): string {
  return createHash("sha256").update([...files].sort().join("\0")).digest("hex").slice(0, 16);
}

/** The value stored under `key`, never one inherited from `Object.prototype`: keys come from
 * repository paths, and a folder may be called `constructor`. */
export function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

export interface HuntPartial {
  /** An oversized commit after the mark, examined in slices. */
  commit: string;
  remaining: string[];
}

export interface HuntState {
  version: 1;
  /** Changes up to this integration-branch commit were examined. */
  mark: string;
  partial?: HuntPartial;
  lastFiring: { at: string; commit: string } | null;
  /** Firings in a row that filed no P0 or P1 finding. */
  emptyStreak: number;
  areas: Record<string, HuntAreaState>;
  lenses: Record<string, HuntYield>;
  /** Keyed `<area>|<lens>`. */
  cells: Record<string, HuntCellState>;
  /** Claim tokens of the most recent recorded firings, newest last, so a retried record of
   * the same firing changes nothing. */
  recorded?: string[];
  /** Counts records; a start computed at another revision is stale. Absent means 0. */
  revision?: number;
  /** The ledger firing row of the last record. The state is written first, so a record cut
   * off before its ledger write is completed from here by the next command that writes. */
  lastRow?: FiringRow;
  /** Points credited to each candidate that stood, keyed by its candidate id, so a confirmed
   * false positive is taken back exactly once, whichever firing publishes it. */
  findings?: Record<string, FindingCredit>;
}

export interface FindingCredit {
  start: string;
  lens: string;
  severity: "P0" | "P1" | "P2";
  /** Set once the points were taken back. */
  uncredited?: string;
}

/** How many recorded firing tokens the state keeps. */
export const RECORDED_TOKENS_KEPT = 50;

/** A project key is one safe path component, so hunt paths stay inside `hunt/`. */
export const PROJECT_KEY = /^[a-z0-9][a-z0-9-]*$/;

function huntDir(dataRepo: string): string {
  return join(dataRepo, "hunt");
}

/** Refuses a symlink at `path`: hunt files are written with the hunt account's rights, and a
 * planted link would redirect them elsewhere. */
function refuseSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`${path} is a symlink; hunt files must be regular files`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Reads a hunt file, or null when absent. Refuses symlinks at the file and at `hunt/`. */
export function readHuntFile(dataRepo: string, relative: string): string | null {
  const path = join(dataRepo, relative);
  refuseSymlink(huntDir(dataRepo));
  refuseSymlink(dirname(path));
  refuseSymlink(path);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** Writes a hunt file atomically (a temporary file renamed over it), so an interrupted write
 * never leaves a truncated file. Refuses symlinks at the file and its directories. */
export function writeHuntFile(dataRepo: string, relative: string, content: string): void {
  const path = join(dataRepo, relative);
  refuseSymlink(huntDir(dataRepo));
  mkdirSync(dirname(path), { recursive: true });
  refuseSymlink(dirname(path));
  refuseSymlink(path);
  // A fresh, unpredictable name opened exclusively and without following links, so nothing
  // planted in the directory can redirect the write.
  const temporary = `${path}.tmp-${randomBytes(8).toString("hex")}`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    writeAll(fd, content);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temporary, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Writes all of `content`, however many calls a short write takes. */
function writeAll(fd: number, content: string): void {
  const bytes = Buffer.from(content, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("a hunt file write made no progress");
    offset += written;
  }
}

/** Runs `work` holding the project's writer lock, `hunt/<project>.lock`, so two writers on
 * one checkout cannot read the same state and lose each other's update. A lock left by a
 * crash is not broken automatically: the error names it, and removing it is a deliberate
 * step once no hunt command runs. Writers on other hosts are serialized by the data repo's
 * push instead. */
export function withHuntLock<T>(dataRepo: string, project: string, work: () => T): T {
  checkProject(project);
  const path = join(dataRepo, "hunt", `${project}.lock`);
  refuseSymlink(huntDir(dataRepo));
  mkdirSync(huntDir(dataRepo), { recursive: true });
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Never read: whatever is at the path, a link included, stays unread.
    throw new Error(`${path} exists: another hunt command is writing; if none is, remove the file and retry`);
  }
  try {
    writeAll(fd, `${hostname()} pid ${process.pid}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    return work();
  } finally {
    unlinkSync(path);
  }
}

function checkProject(project: string): void {
  if (!PROJECT_KEY.test(project)) throw new Error(`"${project}" is not a valid hunt project key`);
}

export function huntStateFile(project: string): string {
  checkProject(project);
  return join("hunt", `${project}.json`);
}

export function huntLedgerFile(project: string): string {
  checkProject(project);
  return join("hunt", `${project}.md`);
}

export function emptyHuntState(mark: string): HuntState {
  return { version: 1, mark, lastFiring: null, emptyStreak: 0, areas: {}, lenses: {}, cells: {} };
}

/** The project's state, or null when the hunt was never set up. Throws on a malformed file
 * rather than starting over, which would erase the coverage history. */
export function readHuntState(dataRepo: string, project: string): HuntState | null {
  const path = huntStateFile(project);
  const text = readHuntFile(dataRepo, path);
  if (text === null) return null;
  const raw = JSON.parse(text) as Partial<HuntState>;
  if (raw.version !== 1 || typeof raw.mark !== "string" || typeof raw.emptyStreak !== "number" || typeof raw.areas !== "object" || typeof raw.lenses !== "object" || typeof raw.cells !== "object") {
    throw new Error(`${path} is not a version 1 hunt state file`);
  }
  return raw as HuntState;
}

export function writeHuntState(dataRepo: string, project: string, state: HuntState): void {
  writeHuntFile(dataRepo, huntStateFile(project), `${JSON.stringify(state, null, 2)}\n`);
}

/** Empty firings in a row that keep the base interval; each one after them doubles it. */
export const EMPTY_FIRINGS_BEFORE_BACKOFF = 3;

/**
 * Hours between scheduled starts. `everyHours` through the third empty firing in a row, or
 * when the project's integration branch moved since the last firing; then it doubles with
 * each further empty firing (10, 20, 40, ... at a 5-hour base), capped at `maxBackoffHours`.
 */
export function huntIntervalHours(
  config: Pick<HuntConfig, "everyHours" | "maxBackoffHours">,
  emptyStreak: number,
  headMoved: boolean,
): number {
  if (headMoved || emptyStreak <= EMPTY_FIRINGS_BEFORE_BACKOFF) return config.everyHours;
  const doubled = config.everyHours * 2 ** (emptyStreak - EMPTY_FIRINGS_BEFORE_BACKOFF);
  return Math.min(doubled, config.maxBackoffHours);
}

/** Hours after which a firing marker no record ended is taken as left by a crash. */
export const FIRING_STALE_HOURS = 12;

export interface FiringMarker {
  token: string;
  started: string;
}

export function huntFiringFile(project: string): string {
  checkProject(project);
  return join("hunt", `${project}.firing.json`);
}

export function readFiringMarker(dataRepo: string, project: string): FiringMarker | null {
  const text = readHuntFile(dataRepo, huntFiringFile(project));
  if (text === null) return null;
  const raw = JSON.parse(text) as Partial<FiringMarker>;
  if (typeof raw.token !== "string" || typeof raw.started !== "string") throw new Error(`${huntFiringFile(project)} is not a firing marker`);
  return { token: raw.token, started: raw.started };
}
