// The two files central dispatch keeps besides configuration: the committed control file
// (pause flags, live coordination data in the data repo) and the state file outside the
// repository (what the program has dispatched and lane cooldowns). The state file is
// written atomically and only while the data repo's lock is held.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ClaimFieldValues } from "./claim.ts";
import type { ExecutorType } from "./dispatch-config.ts";
import type { Route } from "./dispatch-remote.ts";

/** The kinds that work a board item. */
export type ItemKind = "verify" | "merge" | "build";

/** `hunt` starts a scheduled bug hunt (the loops-hunt skill) and claims no board item. */
export type DispatchKind = ItemKind | "hunt";

/** starting: claimed, the start not confirmed (no thread id, or no launcher answer);
 * started: thread id recorded, work not confirmed sent (T3 only); sending: a hunt's work
 * message is being sent and is never sent again, whatever the send's outcome; running: work
 * message sent, or the Codex job confirmed started. */
export type EntryPhase = "starting" | "started" | "sending" | "running";

export interface DispatchEntry {
  /** The item's slug, or `hunt:<project>` for a hunt (see `huntSlug`). */
  slug: string;
  project: string;
  kind: DispatchKind;
  /** The T3 lane, or "codex" for a Codex CLI job; the slot tool and the claim's assignee. */
  lane: string;
  /** The claim token, which also names a Codex job on its worker. */
  token: string;
  /** The worker host the entry runs on. Absent: a legacy entry, made before workers existed,
   * on the control host; it is observed but never sent work or a continue. */
  worker?: string;
  /** Absent on legacy entries, which are T3 threads. */
  executor?: ExecutorType;
  /** How the worker was reached when the entry was claimed; observation uses it. */
  route?: Route;
  /** The working directory of a Codex job on its worker. */
  cwd?: string;
  /** The Codex job's log file on its worker, as the launcher reported it. */
  jobLog?: string;
  /** The permanent slot a hunt was given at its start; the work message names it. */
  slot?: string;
  /** The project path a T3 thread was started with, so a lost start is looked up where it
   * was made even after the project's path changes in configuration. */
  threadProject?: string;
  phase: EntryPhase;
  /** The thread title, which ends with the claim tag. */
  title: string;
  threadId?: string;
  /** ISO time the claim was made. */
  claimedAt: string;
  /** The item's state right after the claim; empty for a hunt, which claims no item. */
  claimState: string;
  /** Values the claim replaced, restored by a release where unchanged since. */
  replaced: ClaimFieldValues;
  /** Values the claim wrote. */
  wrote: ClaimFieldValues;
  /** Every claim field right after the claim; cleanup that overwrites fields (park)
   * happens only while the item still matches it. */
  claimed: ClaimFieldValues;
  /** True once the start command was run, so a start that is later found to have failed
   * still cools the worker down. */
  startAttempted: boolean;
  /** Successful "continue" sends or Codex resumes. */
  resumes: number;
  /** Failed "continue" sends or Codex resumes. */
  sendFailures: number;
}

export interface DispatchState {
  version: 1;
  entries: DispatchEntry[];
  /** Worker host (or, from before workers, lane name) -> ISO time its cooldown ends. */
  cooldowns: Record<string, string>;
  /** Project -> when dispatch last started its scheduled hunt. Absent in files written before
   * the hunt kind existed; a project without an entry has never been started. */
  hunts?: Record<string, HuntStart>;
}

export interface HuntStart {
  /** ISO time the start was committed to this file, before the thread was launched. */
  lastStartAt: string;
}

export function emptyState(): DispatchState {
  return { version: 1, entries: [], cooldowns: {} };
}

/** The entry slug of a project's hunt. No item slug contains a colon, so it never names one. */
export function huntSlug(project: string): string {
  return `hunt:${project}`;
}

export const CONTROL_FILE = "dispatch-control.json";

export interface DispatchControl {
  paused: boolean;
  pausedProjects: string[];
  note: string;
}

export function defaultControl(): DispatchControl {
  return { paused: false, pausedProjects: [], note: "" };
}

/** Reads the control file; absent means not paused. Throws on a malformed file, since a
 * pause that cannot be read must not be taken for "not paused". */
export function readControl(root: string): DispatchControl {
  const path = join(root, CONTROL_FILE);
  if (!existsSync(path)) return defaultControl();
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DispatchControl>;
  if (typeof raw !== "object" || raw === null) throw new Error(`${CONTROL_FILE} must be an object`);
  if (raw.paused !== undefined && typeof raw.paused !== "boolean") throw new Error(`${CONTROL_FILE}: paused must be a boolean`);
  if (raw.pausedProjects !== undefined && (!Array.isArray(raw.pausedProjects) || !raw.pausedProjects.every((p) => typeof p === "string"))) {
    throw new Error(`${CONTROL_FILE}: pausedProjects must be a list of project names`);
  }
  return { paused: raw.paused ?? false, pausedProjects: raw.pausedProjects ?? [], note: typeof raw.note === "string" ? raw.note : "" };
}

export function controlText(control: DispatchControl): string {
  return `${JSON.stringify(control, null, 2)}\n`;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The state file for a data repo clone: under DCL_DISPATCH_STATE_DIR, else the user's state
 * directory, keyed by the clone's canonical path (a moved clone has no state file). */
export function statePath(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.DCL_DISPATCH_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(env.HOME ?? homedir(), ".local", "state"), "dcl", "dispatch");
  const key = createHash("sha256").update(canonical(root)).digest("hex").slice(0, 16);
  return join(base, `${key}.json`);
}

export function readState(path: string): DispatchState | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as DispatchState;
  if (raw.version !== 1 || !Array.isArray(raw.entries)) throw new Error(`${path}: not a dispatch state file`);
  const state: DispatchState = { version: 1, entries: raw.entries, cooldowns: raw.cooldowns ?? {} };
  if (raw.hunts !== undefined) state.hunts = raw.hunts;
  return state;
}

export function writeState(path: string, state: DispatchState): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, path);
}
