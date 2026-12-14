// The commands of central dispatch (plan, tick, status, pause, resume) over a data repo
// checkout. cli-dispatch.ts is the thin entry point; everything with IO lives here, behind
// RunDeps, so the tests drive real git fixtures, a fake `ssh`, a fake `t3` and a fake `codex`
// without a process boundary of their own.
//
// Invariants of a tick (the full list: docs/design/central-dispatch-invariants.md):
// - One tick or pause runs at a time: each takes the data repo lock shared with sync
//   (lock.ts: held while its holder lives, taken over only from a gone holder) before the
//   state file is read or created, and holds it until it ends. The state file is written
//   only under it, and a run that finds it lost the lock stops without writing more.
// - Configuration is read again after every fetch, so a pushed disable, pause or config
//   change takes effect before the next start.
// - Jobs run only on configured workers. An entry made before workers existed (no `worker`)
//   is observed on the control host and never sent work or a continue there.
// - An entry is saved with its worker, executor and route before its claim is pushed, and
//   holds a slot of that worker from then on, so a start whose answer is lost is adopted
//   by its claim token on the next tick instead of started twice.
// - An entry is observed through the route it was claimed with. A worker that does not
//   answer keeps every entry and claim it holds and gets nothing new in this tick.
// - Every work-bearing message to a T3 thread (the work message, a continue) is sent only
//   after a fresh read of the thread reports the configured permission mode, and only while
//   the item still carries this claim (dispatch-plan.ts -> decideObservation).
// - Before acting on a stopped thread or job (a continue, a resume or a park), the clone is
//   fetched again and the item re-read, so a result published after the tick began wins.
// - A claim is decided from a freshly planned board after every rejected push; cleanup
//   writes check ownership on the state they are about to change.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { activeClaimToken, applyItemEdit, readClaimFields, type ClaimFieldValues, type ItemEdit } from "./claim.ts";
import { loadConfig, projectLifecycle, type LoopsConfig } from "./config.ts";
import { RosterError, workerRoster, type WorkerEligibility, type WorkerRoster } from "./dispatch-roster.ts";
import type { DispatchConfig, DispatchWorker } from "./dispatch-config.ts";
import { boardWrite, git, repairClone, syncCheckout, TreeReadError, type PlannedWrite, type Reader, type WriteOptions, type WriteOutcome } from "./dispatch-git.ts";
import {
  claimLog,
  claimTag,
  handshakeMessage,
  huntThreadTitle,
  huntWorkMessage,
  parkLog,
  parkNextStep,
  releaseLog,
  resumeMessage,
  snoozeClearedLog,
  snoozeLog,
  threadTitle,
  workMessage,
  type ParkedJob,
} from "./dispatch-messages.ts";
import { appendJournal, claimedEvent, JOURNAL_FILE, outcomeEvent, revivedEvent, type JournalEvent } from "./dispatch-journal.ts";
import { cleanupSnooze, revivalLog, revivalNextStep, snoozeProblem, type RunResult } from "./dispatch-snooze.ts";
import {
  blockedRevival,
  decideHuntObservation,
  decideJobObservation,
  decideObservation,
  executorLane,
  huntStartProblem,
  mergeCheckout,
  planDispatch,
  workerEntries,
  type ItemObservation,
  type ObserveDecision,
  type PlanContext,
  type SlotRoom,
  type T3Answer,
  type ThreadObservation,
  type WorkerView,
} from "./dispatch-plan.ts";
import { remoteRunner, routeFor, type Remote, type Route } from "./dispatch-remote.ts";
import {
  CONTROL_FILE,
  controlText,
  defaultControl,
  emptyState,
  readControl,
  readState,
  statePath,
  writeState,
  type DispatchControl,
  type DispatchEntry,
  type DispatchState,
} from "./dispatch-state.ts";
import { weeklyReports, type WeeklyPost } from "./hunt/weekly.ts";
import { remoteFixes } from "./hunt/weekly-git.ts";
import { readHuntState } from "./hunt/hunt-state.ts";
import { remoteT3Starter, t3Starter, type ThreadStarter } from "./dispatch-t3.ts";
import { checkoutExists, workerJobs, probeWorker, remoteIntegrationHead, remoteSlotRoom, type JobObservation } from "./dispatch-workers.ts";
import { formatSnapshotDate } from "./date.ts";
import { acquireLock, refreshLock, releaseOwnLock } from "./lock.ts";
import { isOpen, parseOutbox } from "./outbox.ts";
import { parseItemFileText } from "./parse.ts";
import { buildUniverse } from "./readiness.ts";
import { expandHome } from "./registration.ts";
import { insertActiveRow, replaceActiveRow } from "./render.ts";
import type { PipelineConfig, PipelineSlackConfig } from "./pipeline/pipeline-config.ts";
import { parsePipelineStatus, type PipelineStatus } from "./pipeline/pipeline-contract.ts";
import { gitContains } from "./pipeline/pipeline-git.ts";
import { parseHandling } from "./pipeline/pipeline-text.ts";
import {
  claimCommandText,
  emptyWatchState,
  eventParts,
  parseWatchState,
  planWatch,
  watchDue,
  watchStatePath,
  watchStateText,
  type ItemView,
  type WatchPlan,
  type WatchState,
} from "./pipeline/pipeline-watch.ts";
import { CANONICAL_STATES, type ItemFile } from "./types.ts";

const LOCK_FILE = ".loops-sync.lock";
const IGNORE = [LOCK_FILE];

export interface RunDeps {
  root: string;
  /** The configuration read at start-up; a tick reads it again after each fetch. */
  config: LoopsConfig;
  now(): Date;
  statePath: string;
  out(line: string): void;
  /** Reads the configuration again; defaults to loops.json in `root`. */
  reload?(): LoopsConfig;
  /** Runs commands on workers; defaults to the system `ssh` (tests pass a fake). */
  remote?: Remote;
  /** Replaces the local `t3` command that observes legacy entries (tests). */
  starter?: ThreadStarter;
  token?(): string;
  beforePush?(attempt: number): void;
  home?: string;
  /** Runs a pipeline status or claim command on the control host through its login shell
   * (tests pass a fake). `status` is null when the command timed out or could not start. */
  pipelineShell?(command: string, timeoutMs: number): ShellResult;
  /** Posts one pipeline watch message unless the channel (or the thread) already has its
   * marker; throws on failure (tests pass a fake). */
  pipelinePost?(slack: PipelineSlackConfig, message: PipelineMessage): PipelinePosted;
  weeklyPost?: WeeklyPost;
  /** Whether `ancestor` is contained in `descendant` in the project's local repository; null
   * when that cannot be told (tests pass a fake). */
  pipelineContains?(project: string, ancestor: string, descendant: string): boolean | null;
}

export interface PipelineMessage {
  /** Ends with `marker` as its last line. */
  text: string;
  marker: string;
  /** Slack timestamp where the lookup for an earlier post starts. */
  oldest: string;
  /** The thread to reply in; absent for a top-level message. */
  thread?: string;
  /** A thread reply also shown in the channel. */
  broadcast: boolean;
}

export interface PipelinePosted {
  how: "posted" | "found";
  /** The message's timestamp. */
  ts: string;
}

export interface ShellResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function loginShell(command: string, timeoutMs: number): ShellResult {
  const result = spawnSync(process.env.SHELL || "/bin/sh", ["-lc", command], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "", stderr: result.error ? result.error.message : (result.stderr ?? "") };
}

const PIPELINE_SLACK_CLI = fileURLToPath(new URL("./cli-pipeline-slack.ts", import.meta.url));

function postWithCli(slack: PipelineSlackConfig, message: PipelineMessage): PipelinePosted {
  const args = [PIPELINE_SLACK_CLI, "--channel", slack.channel, "--token-file", slack.tokenFile, "--marker", message.marker, "--oldest", message.oldest];
  if (message.thread !== undefined) args.push("--thread", message.thread);
  if (message.broadcast) args.push("--broadcast", "yes");
  const result = spawnSync(process.execPath, args, { input: message.text, encoding: "utf8", timeout: 60_000 });
  const answer = /^(POSTED|FOUND)=(\d{10}\.\d{6})$/.exec((result.stdout ?? "").trim());
  if (result.status === 0 && answer) return { how: answer[1] === "POSTED" ? "posted" : "found", ts: answer[2]! };
  throw new Error(((result.stderr ?? "").trim().split("\n")[0] || result.error?.message || `exit ${result.status}`).slice(0, 200));
}

/** A Slack timestamp a minute before `iso`, where a lookup for an uncertain post starts. */
function slackOldest(iso: string): string {
  return `${Math.max(0, Math.floor(Date.parse(iso) / 1000) - 60)}.000000`;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 200) ?? "";
}

export function defaultStatePath(root: string): string {
  return statePath(root);
}

function newToken(): string {
  return `d-${randomBytes(4).toString("hex")}`;
}

/** The real path, resolving symlinks in the longest part of it that exists, so a path that
 * does not exist yet still compares correctly with one that does. */
function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonical(parent), basename(absolute));
  }
}

/** Why an executable the control host itself runs must not be used, or null. One inside the
 * data repo would let anyone who can push to the board choose what the control host runs. */
export function localExecutableProblem(root: string, label: string, bin: string, home = process.env.HOME ?? ""): string | null {
  if (!bin.includes("/")) return null;
  const path = expandHome(bin, home);
  if (!isAbsolute(path)) return `${label} must be a command name, an absolute path or a ~/ path, not ${bin}`;
  const inside = relative(canonical(root), canonical(path));
  if (!inside.startsWith("..") && !isAbsolute(inside)) return `${label} must not point into the data repo`;
  return null;
}

/** The executables the control host runs: the local `t3` for legacy entries, and those of a
 * worker entry without SSH (the control host taking jobs itself). */
function localExecutablesProblem(root: string, dispatch: DispatchConfig, home: string | undefined, checkT3: boolean): string | null {
  const checks: [string, string | undefined][] = checkT3 ? [["dispatch.t3.bin", dispatch.t3.bin]] : [];
  dispatch.workers.forEach((worker, index) => {
    if (worker.ssh !== undefined) return;
    const route = routeFor(worker, dispatch);
    const label = `dispatch.workers[${index}]`;
    checks.push([`${label} t3 executable`, route.t3Bin], [`${label} codex executable`, route.codexBin], [`${label} claude executable`, route.claudeBin], [`${label}.dclHome`, route.dclHome], [`${label}.shell`, route.shell]);
  });
  for (const [label, bin] of checks) {
    const problem = bin === undefined ? null : localExecutableProblem(root, label, bin, home);
    if (problem) return problem;
  }
  return null;
}

/** The project's repository path as configured; a leading `~/` is resolved by whichever
 * host uses it. */
function repoOf(config: LoopsConfig, project: string): string | undefined {
  return config.projects[project]?.repo;
}

function localRepo(config: LoopsConfig, project: string, home: string | undefined): string | undefined {
  const repo = repoOf(config, project);
  return repo === undefined ? undefined : expandHome(repo, home ?? process.env.HOME ?? "");
}

function integrationBranchOf(config: LoopsConfig, project: string): string {
  return config.projects[project]?.integrationBranch ?? config.integrationBranch;
}

/** The commit subject of a revival; the quiet period does not count these commits, so a
 * revived item can be dispatched in the cycle that revived it. */
export function reviveSubject(slug: string): string {
  return `Revive ${slug} from blocked after snooze`;
}
const REVIVE_SUBJECT_PATTERN = "^Revive .* from blocked after snooze$";
/** Every pipeline watch commit ends its subject with this; like a revival, it is the program's
 * own bookkeeping, so it starts no quiet period. */
const PIPELINE_SUBJECT_SUFFIX = " (pipeline watch)";
/** A basic regular expression, as `git log --grep` reads it: there `(` is literal. */
const PIPELINE_SUBJECT_PATTERN = " (pipeline watch)$";

/** True for a diff of an item that only deletes `snoozed-until` (and dates the edit): the
 * owner asking for the item to be taken up at once, so it starts no quiet period. */
function onlyUnsnoozes(diff: string): boolean {
  const changed = diff.split("\n").slice(diff.split("\n").findIndex((line) => line.startsWith("@@"))).filter((line) => /^[+-]/.test(line));
  return changed.some((line) => /^-["']?snoozed-until["']?\s*:/.test(line)) && changed.every((line) => /^(?:-["']?snoozed-until["']?|[+-]updated)\s*:/.test(line));
}

interface Board {
  items: ItemFile[];
  universe: Map<string, ItemFile>;
  /** Item files that do not parse, and finished-item folders that cannot be listed. */
  unparseable: { path: string; reason: string }[];
}

/** Reads the board one file at a time, so one damaged file is reported instead of stopping the
 * scan. A damaged item resolves as missing for dependencies, which never satisfies. */
function loadBoard(root: string): Board {
  const unparseable: Board["unparseable"] = [];
  const load = (folder: string): ItemFile[] => {
    const dir = join(root, folder);
    const loaded: ItemFile[] = [];
    for (const name of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).sort() : []) {
      const path = `${folder}/${name}`;
      try {
        loaded.push(parseItemFileText(path, readFileSync(join(dir, name), "utf8")));
      } catch (error) {
        unparseable.push({ path, reason: (error as Error).message.split("\n")[0]! });
      }
    }
    return loaded;
  };
  // Finished items only resolve dependencies, so a folder of them may fail without stopping the scan.
  const loadFinished = (folder: string): ItemFile[] => {
    try {
      return load(folder);
    } catch (error) {
      unparseable.push({ path: folder, reason: (error as Error).message.split("\n")[0]! });
      return [];
    }
  };
  const items = load("items");
  return { items, universe: buildUniverse([...loadFinished("archive"), ...loadFinished("for-delivery"), ...items]), unparseable };
}

function stoppedAsks(root: string, universe: Map<string, ItemFile>): number {
  const path = join(root, "OUTBOX.md");
  if (!existsSync(path)) return 0;
  return parseOutbox(readFileSync(path, "utf8"), universe).entries.filter((entry) => entry.kind === "ask" && isOpen(entry)).length;
}

interface Session {
  deps: RunDeps;
  config: LoopsConfig;
  dispatch: DispatchConfig;
  remote: Remote;
  roster: WorkerRoster | null;
  mode: "read" | "tick" | "watch";
  eligible?: WorkerEligibility;
  /** The local `t3` command, for legacy entries on the control host. */
  local: ThreadStarter;
}

/** One probed worker, kept for the whole run. */
interface Probed {
  view: WorkerView;
  route: Route;
  /** The project paths the probe checked; a changed path means probing again. */
  repos: Record<string, string>;
  detail?: string;
}

function sameRoute(a: Route, b: Route): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Probes each configured worker once per run, reusing an earlier answer for an unchanged
 * route when the configuration is read again. */
class Workers {
  private readonly probed = new Map<string, Probed>();

  constructor(private session: Session) {}

  setSession(session: Session): void {
    this.session = session;
  }

  private repos(): Record<string, string> {
    const repos: Record<string, string> = {};
    for (const [name, project] of Object.entries(this.session.config.projects)) {
      if (project?.repo) repos[name] = project.repo;
    }
    return repos;
  }

  private probe(worker: DispatchWorker): Probed {
    const route = routeFor(worker, this.session.dispatch);
    const repos = this.repos();
    const known = this.probed.get(worker.host);
    if (known && sameRoute(known.route, route) && JSON.stringify(known.repos) === JSON.stringify(repos)) {
      known.view.worker = worker;
      return known;
    }
    const result = probeWorker(this.session.remote, route, repos);
    const probed: Probed = result.reachable
      ? { view: { worker, probe: result.probe }, route, repos }
      : { view: { worker, probe: null }, route, repos, detail: result.detail };
    this.probed.set(worker.host, probed);
    return probed;
  }

  /** The configured workers in order, probed. */
  all(): Probed[] {
    return this.session.dispatch.workers.map((worker) => this.probe(worker));
  }

  byHost(host: string): Probed | undefined {
    return this.all().find((p) => p.view.worker.host === host);
  }

  /** Marks a worker that stopped answering during the run. */
  markUnreachable(host: string): void {
    const probed = this.probed.get(host);
    if (probed) probed.view.probe = null;
  }

  markT3Down(host: string): void {
    const probed = this.probed.get(host);
    if (probed) probed.view.t3Down = true;
  }
}

function lines(probed: Probed, state: DispatchState): string {
  const { view } = probed;
  const used = workerEntries(state, view.worker.host).length;
  const head = `WORKER ${view.worker.host} kinds=${view.worker.kinds.join(",")} slots=${used}/${view.worker.slots}`;
  if (!view.probe) return `${head} unreachable${probed.detail ? ` (${probed.detail})` : ""}`;
  const repos = [...view.probe.repos].sort().join(",") || "none";
  return `${head} reachable repos=${repos} launcher=${view.probe.launcher ? "yes" : "no"} codex=${view.probe.codex ? "yes" : "no"}${view.probe.claude === undefined ? "" : ` claude=${view.probe.claude ? "yes" : "no"}`}${view.t3Down ? " t3=down" : ""}`;
}

type Context = PlanContext & { board: Board };

function buildContext(session: Session, workers: Workers, state: DispatchState, control: DispatchControl): Context {
  const { deps } = session;
  const board = loadBoard(deps.root);
  const probed = workers.all();
  const routeOf = (host: string) => probed.find((p) => p.view.worker.host === host)!.route;
  return {
    config: session.config,
    items: board.items,
    universe: board.universe,
    board,
    state,
    control,
    now: deps.now(),
    lastCommitAt(path) {
      const commits = ["log", "-1", "--invert-grep", `--grep=${REVIVE_SUBJECT_PATTERN}`, `--grep=${PIPELINE_SUBJECT_PATTERN}`];
      const log = git(deps.root, [...commits, "--format=%cI", "--", path]);
      if (!log.ok || !log.out) return null;
      const diff = git(deps.root, [...commits, "--format=", "-p", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--", path]);
      return diff.ok && onlyUnsnoozes(diff.out) ? null : new Date(log.out);
    },
    workers: probed.map((p) => p.view),
    t3Project(host, project): T3Answer {
      const repo = repoOf(session.config, project);
      if (!repo) return "unknown";
      const listed = remoteT3Starter(session.remote, routeOf(host)).list(repo);
      if (listed.ok) return "known";
      return listed.failure === "unknown-project" ? "unknown" : "unreachable";
    },
    slotRoom(host, project, tool, purpose): SlotRoom {
      const repo = repoOf(session.config, project);
      if (!repo) return { applies: false, idle: 0 };
      const claims = board.items
        .filter((item) => item.project === project)
        .map((item) => ({ slug: item.slug, state: item.state, host: item.execution?.host, worktree: item.execution?.worktree }));
      const room = remoteSlotRoom(session.remote, routeOf(host), { repo, tool, integrationBranch: integrationBranchOf(session.config, project), claims, purpose });
      if (!room.ok) return { applies: true, idle: 0, error: room.detail };
      return room.first === undefined ? { applies: room.applies, idle: room.idle } : { applies: room.applies, idle: room.idle, first: room.first };
    },
    checkout: (host, path) => checkoutExists(session.remote, routeOf(host), path),
    stoppedAsks: stoppedAsks(deps.root, board.universe),
    huntState: (project) => readHuntState(deps.root, project),
    // The control host's checkout first; else the first answering worker that has the
    // project, read-only over the route its probe used.
    integrationHead(project) {
      const branch = integrationBranchOf(session.config, project);
      const local = localRepo(session.config, project, deps.home);
      if (local && existsSync(local)) {
        const listed = git(local, ["ls-remote", "origin", `refs/heads/${branch}`]);
        const head = listed.ok ? listed.out.split(/\s/)[0] : "";
        if (head) return head;
      }
      const repo = repoOf(session.config, project);
      if (!repo) return null;
      for (const p of probed) {
        if (!p.view.probe?.repos.has(project)) continue;
        const head = remoteIntegrationHead(session.remote, p.route, repo, branch);
        if (head) return head;
      }
      return null;
    },
  };
}

const ITEM_FOLDERS = ["items", "for-delivery", "archive"] as const;

function readWatchState(read: Reader, path: string): WatchState {
  const text = read(path);
  return text === null ? emptyWatchState() : parseWatchState(text);
}

function sameWatchState(a: WatchState, b: WatchState): boolean {
  return JSON.stringify({ ...a, checkedAt: null }) === JSON.stringify({ ...b, checkedAt: null });
}

/** The pipeline watch's view of an item in the fetched tree, from any folder. */
function itemView(read: Reader, slug: string): ItemView | null {
  for (const folder of ITEM_FOLDERS) {
    const path = `${folder}/${slug}.md`;
    const text = read(path);
    if (text === null) continue;
    try {
      const item = parseItemFileText(path, text);
      const worktree = item.execution?.worktree?.replace(/\/+$/, "");
      return {
        state: item.state,
        started: activeClaimToken(text) !== null || (item.assignee !== undefined && item.assignee !== "-" && item.assignee !== ""),
        ...(item.execution?.host ? { host: item.execution.host } : {}),
        ...(worktree ? { slot: basename(worktree) } : {}),
        ...(item.assignee ? { assignee: item.assignee } : {}),
        handling: parseHandling(text),
        nextStep: item.nextStep,
        ...(item.links.headSha ? { headSha: item.links.headSha } : {}),
      };
    } catch {
      return { state: "unknown", started: true };
    }
  }
  return null;
}

function itemPath(slug: string): string {
  return `items/${slug}.md`;
}

/** An item's file in the fetched tree. */
interface BoardFile {
  path: string;
  text: string;
  /** On the active board (items/), not moved out of it by sync. */
  active: boolean;
}

type BoardRecord = BoardFile & { item: ItemFile };

/** How a run ended, and the item edit that goes with it. */
interface EndPlan {
  result: RunResult;
  edit?: ItemEdit & { message: string };
}

/** True while the checkout has these files as the fetched tree does. A decision made from the
 * checkout holds for a write onto the fetched tree only then: a checkout that cannot be
 * fast-forwarded lags behind it. */
function checkoutCurrent(root: string, read: Reader, files: string[]): boolean {
  return files.every((file) => {
    const disk = join(root, file);
    return read(file) === (existsSync(disk) ? readFileSync(disk, "utf8") : null);
  });
}

/** The item's file as the fetched tree has it, in whichever folder sync has put it. A symlink
 * there reads as its target's path, never as the file it points at, which the board's readers
 * may not see. */
function boardFile(read: Reader, slug: string): BoardFile | null {
  for (const dir of ["items", "for-delivery", "archive"]) {
    const path = `${dir}/${slug}.md`;
    const text = read(path);
    if (text !== null) return { path, text, active: dir === "items" };
  }
  return null;
}

/** The active item as the checkout has it. A symlink counts as no item, as above. */
function observeItem(root: string, slug: string): ItemObservation {
  const path = join(root, itemPath(slug));
  try {
    if (!lstatSync(path).isFile()) return { location: "elsewhere" };
    const text = readFileSync(path, "utf8");
    return { location: "items", item: parseItemFileText(itemPath(slug), text), text };
  } catch {
    return { location: "elsewhere" };
  }
}

/** The T3 command that reaches an entry's thread: its stored route, or locally for a legacy
 * entry. */
function starterFor(session: Session, entry: DispatchEntry): ThreadStarter {
  return entry.route ? remoteT3Starter(session.remote, entry.route) : session.local;
}

/** The project path T3 Code knows the entry's project by on the entry's host. */
function threadProject(session: Session, entry: DispatchEntry): string | undefined {
  if (entry.threadProject) return entry.threadProject;
  return entry.route ? repoOf(session.config, entry.project) : localRepo(session.config, entry.project, session.deps.home);
}

function findByToken(session: Session, entry: DispatchEntry): ThreadObservation {
  const repo = threadProject(session, entry);
  // Without the project the start was made in, absence proves nothing: the entry waits.
  if (!repo) return { kind: "unreachable" };
  const listed = starterFor(session, entry).list(repo);
  if (!listed.ok) return listed.failure === "unknown-project" ? { kind: "none" } : { kind: "unreachable" };
  const found = listed.value.find((thread) => thread.title.endsWith(claimTag(entry.token)));
  return found ? { kind: "found-by-token", thread: found } : { kind: "none" };
}

function observeThread(session: Session, entry: DispatchEntry): ThreadObservation {
  if (!entry.threadId) return findByToken(session, entry);
  const shown = starterFor(session, entry).show(entry.threadId);
  if (shown.ok) return { kind: "thread", thread: shown.value };
  return shown.failure === "unknown-thread" ? { kind: "unknown-thread" } : { kind: "unreachable" };
}

/** A job still `starting` is looked up with `fence`, so "no such job" stays true: a start
 * request still on its way refuses when it arrives. */
function observeJob(session: Session, entry: DispatchEntry): JobObservation {
  const jobs = workerJobs(session.remote, entry.route!);
  return entry.phase === "starting" ? jobs.fence(entry.token) : jobs.show(entry.token);
}

/** The same lookup, read-only, for plan and status. */
function peekJob(session: Session, entry: DispatchEntry): JobObservation {
  return workerJobs(session.remote, entry.route!).show(entry.token);
}

/** Why a hunt entry that has not had its work must not get it now, from the configuration and
 * the control file as they are now. */
function huntUnauthorized(session: Session, entry: DispatchEntry): string | null {
  let control: DispatchControl;
  try {
    control = readControl(session.deps.root);
  } catch (error) {
    return `${CONTROL_FILE} unreadable: ${(error as Error).message}`;
  }
  return huntStartProblem(entry, session.config, control);
}

/** `startedThisTick`: the hunt entry's thread was started by the tick deciding now. */
function decide(session: Session, entry: DispatchEntry, readOnly = false, startedThisTick = false): ObserveDecision {
  if (excluded(session, entry)) return { action: "keep", note: "roster-excluded" };
  // A hunt claims no item, so no item file is read for it.
  if (entry.kind === "hunt") {
    if (isJob(entry)) {
      const job = readOnly ? peekJob(session, entry) : observeJob(session, entry);
      if (job.kind === "unreachable") return { action: "unreachable" };
      if (job.kind === "none") {
        return entry.phase === "starting"
          ? { action: "release", reason: "the hunt job was never started" }
          : { action: "drop", reason: "the hunt job status is missing", result: "interrupted" };
      }
      entry.jobLog = job.job.log;
      if (entry.phase === "starting") return { action: "adopt", threadId: entry.token };
      if (job.job.alive) return { action: "keep", note: "running" };
      return { action: "drop", reason: "the hunt job ended", result: job.job.exitCode === 0 ? "completed" : "interrupted" };
    }
    const unsent = startedThisTick && (entry.phase === "starting" || entry.phase === "started");
    const thread = observeThread(session, entry);
    return decideHuntObservation({ entry, thread, mode: session.dispatch.t3.mode, startedThisTick, unauthorized: unsent ? huntUnauthorized(session, entry) : null });
  }
  const item = observeItem(session.deps.root, entry.slug);
  if (isJob(entry)) {
    const job = readOnly ? peekJob(session, entry) : observeJob(session, entry);
    if (job.kind === "job") entry.jobLog = job.job.log;
    return decideJobObservation({ entry, item, job });
  }
  return decideObservation({ entry, item, thread: observeThread(session, entry), mode: session.dispatch.t3.mode, now: session.deps.now() });
}

function describe(decision: ObserveDecision): string {
  switch (decision.action) {
    case "keep":
      return `keep (${decision.note})`;
    case "adopt":
      return `adopt ${decision.threadId}`;
    case "mode-mismatch":
      return `mode mismatch (thread reports ${decision.found || "no mode"})`;
    case "release":
    case "drop":
    case "park":
      return `${decision.action} (${decision.reason})`;
    case "unreachable":
      return "keep (its worker does not answer)";
    default:
      return decision.action;
  }
}

/** The default log location of a CLI job, for an entry whose launcher never reported one. */
function defaultJobLog(token: string): string {
  return `~/.local/state/dcl/jobs/${token}.log`;
}

function isJob(entry: DispatchEntry): boolean {
  return entry.executor === "codex-cli" || entry.executor === "claude-cli";
}

function parked(entry: DispatchEntry): ParkedJob {
  if (!isJob(entry)) return { kind: "thread", title: entry.title };
  return { kind: entry.executor === "claude-cli" ? "claude-job" : "codex-job", token: entry.token, worker: entry.worker!, log: entry.jobLog ?? defaultJobLog(entry.token) };
}

function where(entry: DispatchEntry): string {
  return entry.worker === undefined ? "worker=- (legacy, control host)" : `worker=${entry.worker} executor=${entry.executor}`;
}

function hostProblem(dispatch: DispatchConfig, host: string | undefined): string | null {
  if (!host) return "--host is required";
  if (host !== dispatch.host) return `--host ${host} is not the control host ${dispatch.host} in loops.json`;
  return null;
}

/** Takes the data repo lock shared with sync; false after printing why when it is held. */
function enterRun(deps: RunDeps): boolean {
  if (acquireLock(deps.root).acquired) return true;
  deps.out("ERROR=another sync, tick or pause holds the data repo lock");
  return false;
}

/** Thrown when this run no longer holds the data repo lock: whoever holds it now owns the
 * state and the board writes, so this run stops without acting further. */
class LockLost extends Error {}

const LOCK_LOST = "ERROR=another process took over the data repo lock; this run stopped without writing more";

/** Renews the data repo lock, or throws `LockLost` when this run no longer holds it. */
function holdLock(root: string): void {
  if (!refreshLock(root)) throw new LockLost();
}

/** Checks and renews the data repo lock before every T3 Code call, so a tick never acts
 * on a lock it lost. */
function starterWithHeartbeat(starter: ThreadStarter, root: string): ThreadStarter {
  return {
    start: (request) => (holdLock(root), starter.start(request)),
    list: (project) => (holdLock(root), starter.list(project)),
    show: (threadId) => (holdLock(root), starter.show(threadId)),
    send: (threadId, message) => (holdLock(root), starter.send(threadId, message)),
  };
}

/** The same for every command run on a worker. */
function remoteWithHeartbeat(remote: Remote, root: string): Remote {
  return { run: (route, words, options) => (holdLock(root), remote.run(route, words, options)) };
}

function openSession(deps: RunDeps, config: LoopsConfig, mode: Session["mode"], previous?: WorkerRoster | null): Session | string {
  let dispatch = config.dispatch!;
  const roster = mode === "watch" ? null : previous ?? workerRoster(deps.home);
  if (mode !== "watch" && dispatch.requireWorkerRoster && !roster) {
    return "worker roster: required controller policy ~/.config/dcl/worker-roster.json is missing";
  }
  const eligible = roster?.();
  if (eligible) {
    dispatch = { ...dispatch, workers: dispatch.workers.filter(eligible) };
    config = { ...config, dispatch };
  }
  const problem = localExecutablesProblem(deps.root, dispatch, deps.home, !deps.starter);
  if (problem) return problem;
  const local = deps.starter ?? t3Starter(expandHome(dispatch.t3.bin, deps.home ?? process.env.HOME ?? ""));
  const remote = guarded(deps.remote ?? remoteRunner(), guardRoots(deps, config), roster);
  // plan and status hold no lock; a tick checks its lock before every call.
  if (mode === "read") return { deps, config, dispatch, roster, mode, eligible, remote, local };
  return { deps, config, dispatch, roster, mode, eligible, remote: remoteWithHeartbeat(remote, deps.root), local: starterWithHeartbeat(local, deps.root) };
}

/** Where no configured executable may resolve on any host: every project repository, and the
 * data repo (as this host has it, and at the same place under a worker's home). */
function guardRoots(deps: RunDeps, config: LoopsConfig): string[] {
  const roots = Object.values(config.projects).flatMap((project) => (project?.repo ? [project.repo] : []));
  const root = canonical(deps.root);
  roots.push(root);
  const home = deps.home ?? process.env.HOME;
  if (home) {
    const inHome = relative(canonical(home), root);
    if (inHome && !inHome.startsWith("..") && !isAbsolute(inHome)) roots.push(`~/${inHome}`);
  }
  return roots;
}

function excluded(session: Session, entry: DispatchEntry): boolean {
  if (!session.eligible) return false;
  const route = entry.route ?? { host: session.dispatch.host };
  return (entry.worker !== undefined && entry.worker !== route.host) || !session.eligible(route);
}

function guarded(remote: Remote, roots: string[], roster: WorkerRoster | null): Remote {
  return {
    run(route, words, options) {
      // A tick can span several minutes. Recheck even after a successful probe.
      if (roster && !roster()(route)) {
        throw new RosterError("worker roster changed before contacting " + route.host);
      }
      return remote.run(route, words, { ...options, guard: roots });
    },
  };
}

function withRosterErrors(deps: RunDeps, run: () => number): number {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof RosterError)) throw error;
    deps.out("ERROR=" + error.message);
    return 2;
  }
}

function offLine(deps: RunDeps): number {
  deps.out("DISPATCH=off (no dispatch section in loops.json)");
  return 0;
}

function legacyLine(deps: RunDeps, state: DispatchState): void {
  const legacy = state.entries.filter((entry) => entry.worker === undefined).length;
  if (legacy) deps.out(`LEGACY=${legacy} entries on the control host from before workers (observed only; never sent work)`);
}

/** `plan`: what a tick would do, computed from the checkout as it is. Changes nothing on
 * the board, in the state file or on any worker. */
export function runPlan(deps: RunDeps, opts: { host?: string }): number {
  return withRosterErrors(deps, () => runPlanChecked(deps, opts));
}

function runPlanChecked(deps: RunDeps, opts: { host?: string }): number {
  if (!deps.config.dispatch) return offLine(deps);
  const problem = hostProblem(deps.config.dispatch, opts.host);
  if (problem) {
    deps.out(`ERROR=${problem}`);
    return 2;
  }
  const session = openSession(deps, deps.config, "read");
  if (typeof session === "string") {
    deps.out(`ERROR=${session}`);
    return 2;
  }
  const stored = readState(deps.statePath);
  const state = stored ?? emptyState();
  const control = readControl(deps.root);
  deps.out(`DISPATCH=${session.dispatch.enabled ? "enabled" : "disabled (enabled: false; tick refuses)"}`);
  deps.out(`COMMIT=${git(deps.root, ["rev-parse", "HEAD"]).out}`);
  deps.out("NOTE=plan reads this checkout as it is and never pulls; a tick pulls first");
  deps.out(`STATE=${stored ? `${state.entries.length} dispatched` : "missing (a tick needs --init)"}`);
  if (control.paused) deps.out(`PAUSED=yes${control.note ? ` (${control.note})` : ""}`);
  legacyLine(deps, state);
  for (const entry of state.entries) deps.out(`OBSERVE ${entry.slug} ${where(entry)} ${describe(decide(session, entry, true))}`);
  const workers = new Workers(session);
  const ctx = buildContext(session, workers, state, control);
  const plan = planDispatch(ctx);
  for (const probed of workers.all()) deps.out(lines(probed, state));
  let starts = 0;
  for (const row of plan.rows) {
    if (row.start) {
      starts++;
      const passed = row.passed?.length ? ` passed=${row.passed.join("; ")}` : "";
      deps.out(`START ${row.slug} kind=${row.kind} project=${row.project} worker=${row.worker} executor=${row.executor!.type} lane=${row.lane}${passed}`);
    } else deps.out(`SKIP ${row.slug} kind=${row.kind} project=${row.project}${huntLane(row)} reason=${row.reason}`);
  }
  for (const row of plan.ineligible) deps.out(`INELIGIBLE ${row.slug}${row.kind === "hunt" ? " kind=hunt" : ""} project=${row.project}${huntLane(row)} reason=${row.reason}`);
  for (const bad of ctx.board.unparseable) deps.out(`INELIGIBLE ${bad.path} reason=unparseable: ${bad.reason}`);
  deps.out(`STARTS=${starts}`);
  return 0;
}

type Rows = ReturnType<typeof planDispatch>["rows"];

/** The lane of a hunt row that does not start, which the item rows leave out. */
function huntLane(row: Rows[number]): string {
  return row.kind === "hunt" && row.lane ? ` lane=${row.lane}` : "";
}

/** How a run that dispatch did not end itself ended, read from the item. */
function runResultOf(entry: DispatchEntry, record: BoardRecord | null, unreadable: boolean): RunResult {
  if (unreadable) return "interrupted";
  if (!record?.active) return "advanced";
  // A build that puts its item back where the claim found it made no progress either.
  if (record.item.state === entry.claimState || record.item.state === stateBefore(entry)) return "hold";
  return record.item.state === "blocked" ? "parked" : "advanced";
}

/** The item's state before the claim; empty for a hunt, which claims none. */
function stateBefore(entry: DispatchEntry): string {
  return entry.kind === "hunt" ? "" : (entry.replaced.state ?? entry.claimState);
}

class Tick {
  private exitCode = 0;
  /** Journal events not committed yet: those of starts and ends that changed no board file.
   * They go into the next board commit, or their own commit at the end of the tick. */
  private pendingJournal: JournalEvent[] = [];
  private stopReason: string | null = null;
  /** Items this tick already tried to claim, so a claim that turns out wrong is not retried. */
  private readonly attempted = new Set<string>();
  /** Tokens of the hunts this tick started: the only hunts it may send work to. */
  private readonly huntsStarted = new Set<string>();
  readonly workers: Workers;

  constructor(
    public session: Session,
    readonly state: DispatchState,
  ) {
    this.workers = new Workers(session);
  }

  get deps(): RunDeps {
    return this.session.deps;
  }

  get dispatch(): DispatchConfig {
    return this.session.dispatch;
  }

  get code(): number {
    return this.exitCode;
  }

  get stopped(): string | null {
    return this.stopReason;
  }

  /** Ends starting for this tick; `failure` also makes the tick exit 1. */
  stop(reason: string, failure: boolean): void {
    this.stopReason ??= reason;
    if (failure) this.exitCode = 1;
  }

  save(): void {
    holdLock(this.deps.root);
    writeState(this.deps.statePath, this.state);
  }

  today(): string {
    return formatSnapshotDate(this.deps.now());
  }

  /** Reads loops.json again; false when it no longer allows this tick to go on. */
  reload(): boolean {
    let config: LoopsConfig;
    try {
      config = (this.deps.reload ?? (() => loadConfig(this.deps.root)))();
    } catch (error) {
      this.deps.out(`ERROR=loops.json: ${(error as Error).message}`);
      this.stop("configuration unreadable", true);
      return false;
    }
    if (config.dispatchError) {
      this.deps.out(`ERROR=loops.json: ${config.dispatchError}`);
      this.stop("configuration refused", true);
      return false;
    }
    if (!config.dispatch || !config.dispatch.enabled || config.dispatch.host !== this.dispatch.host) {
      this.deps.out("NOTE=the pulled loops.json no longer enables central dispatch on this host; nothing more starts");
      this.stop("disabled", false);
      return false;
    }
    const session = openSession(this.deps, config, this.session.mode, this.session.roster);
    if (typeof session === "string") {
      this.deps.out(`ERROR=${session}`);
      this.stop("configuration refused", true);
      return false;
    }
    this.session = session;
    this.workers.setSession(session);
    return true;
  }

  private writeOptions() {
    return { ignore: IGNORE, beforePush: this.deps.beforePush, heartbeat: () => holdLock(this.deps.root) };
  }

  dropEntry(entry: DispatchEntry): void {
    const index = this.state.entries.findIndex((e) => e.token === entry.token);
    if (index !== -1) this.state.entries.splice(index, 1);
    this.save();
  }

  /** Starts nothing on the entry's worker (or, for a legacy entry, its lane) for a while. */
  coolDown(entry: DispatchEntry): void {
    const key = entry.worker ?? entry.lane;
    this.state.cooldowns[key] = new Date(this.deps.now().getTime() + this.dispatch.retryCooldownMinutes * 60_000).toISOString();
    this.save();
  }

  /** A board write that appends `events`, and any pending ones, to the journal in the same
   * commit. The journal never stops a write: a journal that cannot be read whole is left as
   * it is, and a write that fails or keeps being rejected with the journal in it is decided
   * and made again without it; those events then stay missing (`WARN journal`). With `keep`,
   * the events wait for a later commit when the write turns out to have nothing to change. */
  private write(decide: (read: Reader) => PlannedWrite | null, events: () => JournalEvent[], keep: boolean): WriteOutcome {
    let journal = true;
    let included = false;
    const attempt = () =>
      boardWrite(
        this.deps.root,
        (read) => {
          included = false;
          const planned = decide(read);
          if (!planned || !journal) return planned;
          let existing: string | null;
          try {
            existing = read(JOURNAL_FILE, true);
          } catch (error) {
            if (!(error instanceof TreeReadError)) throw error;
            this.deps.out(`WARN journal: ${error.message}; the journal is left as it is`);
            journal = false;
            return planned;
          }
          const appended = appendJournal(existing, [...this.pendingJournal, ...events()]);
          if (appended.added === 0) return planned;
          included = true;
          return { ...planned, files: { ...planned.files, [JOURNAL_FILE]: appended.text } };
        },
        this.writeOptions(),
      );
    let outcome = attempt();
    if ((outcome.status === "error" || outcome.status === "rejected") && included) {
      this.deps.out(`WARN journal: the write with the journal ${outcome.status === "error" ? `failed (${outcome.detail})` : "kept being rejected"}; it is made again without the journal`);
      journal = false;
      outcome = attempt();
    }
    if (!journal) {
      this.pendingJournal = [];
      return outcome;
    }
    if (outcome.status === "pushed") this.pendingJournal = [];
    else if (keep && (outcome.status === "nothing" || outcome.status === "dropped")) this.pendingJournal.push(...events());
    return outcome;
  }

  /** Commits the journal events no board write took along. Failure is only reported. */
  flushJournal(): void {
    if (!this.pendingJournal.length) return;
    const events = this.pendingJournal;
    this.pendingJournal = [];
    const outcome = boardWrite(
      this.deps.root,
      (read) => {
        // A journal that cannot be read whole fails this write (TreeReadError), never replaced.
        const appended = appendJournal(read(JOURNAL_FILE, true), events);
        return appended.added ? { files: { [JOURNAL_FILE]: appended.text }, message: "Record central dispatch activity" } : null;
      },
      this.writeOptions(),
    );
    if (outcome.status === "pushed" || outcome.status === "nothing") this.deps.out(`WRITE journal ${outcome.status}`);
    else this.deps.out(`WARN journal: ${outcome.status === "error" ? outcome.detail : `the write was ${outcome.status}`}; ${events.length} events stay missing`);
  }

  private claimedEventOf(entry: DispatchEntry): JournalEvent {
    return claimedEvent({
      ts: entry.claimedAt,
      token: entry.token,
      slug: entry.slug,
      project: entry.project,
      kind: entry.kind,
      worker: entry.worker ?? "-",
      lane: entry.lane,
      executor: entry.executor ?? "t3",
      state: stateBefore(entry),
    });
  }

  private outcomeOf(entry: DispatchEntry, result: RunResult, stateAfter: string, ts: string, snoozedUntil?: string): JournalEvent {
    return outcomeEvent({ ts, token: entry.token, slug: entry.slug, result, stateBefore: stateBefore(entry), stateAfter, ...(snoozedUntil ? { snoozedUntil } : {}) });
  }

  report(outcome: WriteOutcome, what: string): void {
    if (outcome.status === "error") {
      this.deps.out(`ERROR=${what}: ${outcome.detail}`);
      this.stop("a board write failed", true);
    } else this.deps.out(`WRITE ${what} ${outcome.status}`);
  }

  private boardFiles(path: string, edited: string, read: Reader): Record<string, string> {
    const files: Record<string, string> = { [path]: edited };
    const board = read("BOARD.md");
    if (board !== null) files["BOARD.md"] = replaceActiveRow(board, parseItemFileText(path, edited));
    return files;
  }

  /** Ends an entry: the one write all three ends (release, park, finish) make. On every
   * attempt `plan` decides, from the item's record in the fetched tree, how the run ended and
   * which edit goes with it; the edit is made only while the claim is still the item's active
   * one. The outcome goes to the journal with the state that record has (after the edit), and
   * the entry is dropped. The entry stays, to be tried again next tick, when the write fails,
   * when its item does not parse, or with `must` when the item cannot be edited as it is
   * (frontmatter the owner has to correct): dropping it would strand the claim. */
  private end(
    entry: DispatchEntry,
    what: string,
    must: boolean,
    plan: (record: BoardRecord | null, owned: boolean, unreadable: boolean) => EndPlan,
  ): "written" | "unwritten" | "kept" {
    const ts = this.deps.now().toISOString();
    let event: JournalEvent | null = null;
    let problem: string | null = null;
    let keep = must;
    const outcome = this.write(
      (read) => {
        problem = null;
        keep = must;
        let unreadable = false;
        const file = boardFile(read, entry.slug);
        const owned = file !== null && activeClaimToken(file.text) === entry.token;
        let record: BoardRecord | null = null;
        try {
          if (file) record = { ...file, item: parseItemFileText(file.path, file.text) };
        } catch (error) {
          unreadable = true;
          if (owned) {
            problem = (error as Error).message.split("\n")[0]!;
            keep = true;
          }
        }
        const { result, edit } = plan(record, owned, unreadable);
        let state = record?.item.state ?? "";
        let until: string | undefined;
        let planned: PlannedWrite | null = null;
        if (record && owned && edit) {
          try {
            const edited = applyItemEdit(record.path, record.text, edit, projectLifecycle(this.session.config, entry.project));
            planned = { files: record.active ? this.boardFiles(record.path, edited, read) : { [record.path]: edited }, message: edit.message };
            state = parseItemFileText(record.path, edited).state;
            until = edit.fields.snoozedUntil ?? undefined;
          } catch (error) {
            if (error instanceof TreeReadError) throw error;
            problem = (error as Error).message;
          }
        }
        event = problem && keep ? null : this.outcomeOf(entry, result, CANONICAL_STATES.has(state) ? state : "", ts, until);
        return planned;
      },
      () => (event ? [event] : []),
      true,
    );
    if (must || outcome.status !== "nothing") this.report(outcome, `${what} ${entry.slug}`);
    if (outcome.status === "error" || outcome.status === "rejected") return "kept";
    if (problem) this.deps.out(`WARN ${what} ${entry.slug}: ${problem}${keep ? "; tried again next tick" : ""}`);
    if (problem && keep) return "kept";
    this.dropEntry(entry);
    return outcome.status === "pushed" ? "written" : "unwritten";
  }

  /** Restores each field the claim wrote, where it still holds that value. A hunt claimed no
   * item, so its entry is only dropped. True when the entry ended. */
  release(entry: DispatchEntry, reason: string): boolean {
    if (entry.kind === "hunt") {
      this.deps.out(`END ${entry.slug} (${reason}); a hunt claims no item`);
      this.endHunt(entry, "released");
      return true;
    }
    const ended = this.end(entry, "release", true, (record, owned) => {
      if (!record?.active || !owned) return { result: "released" };
      const current = readClaimFields(record.item);
      const fields: ClaimFieldValues = {};
      for (const [field, wrote] of Object.entries(entry.wrote) as [keyof ClaimFieldValues, string | null][]) {
        if (current[field] === wrote) fields[field] = entry.replaced[field] ?? null;
      }
      return { result: "released", edit: { fields, log: releaseLog(this.today(), reason, entry.token), message: `Release ${entry.slug} from central dispatch` } };
    });
    return ended !== "kept";
  }

  park(entry: DispatchEntry, reason: string): void {
    if (entry.kind === "hunt") {
      this.release(entry, reason);
      return;
    }
    const previous = stateBefore(entry);
    let parking = false;
    const ended = this.end(entry, "park", true, (record, owned, unreadable) => {
      parking = false;
      const claimed = entry.claimed;
      const item = record?.item;
      const unchanged =
        record?.active &&
        owned &&
        item!.state === entry.claimState &&
        item!.nextActor === claimed.nextActor &&
        (item!.awaiting ?? null) === (claimed.awaiting ?? null) &&
        item!.nextStep === claimed.nextStep;
      // The run ended itself after all: its own outcome stands.
      if (record?.item.state !== entry.claimState) return this.finishPlan(entry, record, owned, unreadable);
      // Not parked after all: the item changed since the claim.
      if (!unchanged) return { result: "interrupted" };
      const snooze = cleanupSnooze({ result: "parked", stateBefore: previous, claimed, current: item!, now: this.deps.now(), snoozeDays: this.dispatch.snoozeDays });
      const fields: ClaimFieldValues = {
        state: "blocked",
        nextActor: "owner",
        awaiting: "unblock",
        nextStep: parkNextStep(this.session.config.owner, parked(entry), reason, previous),
        updated: this.today(),
        ...snooze,
      };
      parking = true;
      return { result: "parked", edit: { fields, log: parkLog(this.today(), reason, parked(entry), entry.token), message: `Park ${entry.slug} for the owner after central dispatch` } };
    });
    if (ended === "written" && parking) this.coolDown(entry);
  }

  private endHunt(entry: DispatchEntry, result: RunResult): void {
    this.pendingJournal.push(this.outcomeOf(entry, result, "", this.deps.now().toISOString()));
    this.dropEntry(entry);
  }

  /** The end of a run that dispatch did not end itself: a hold or a park snoozes the item, an
   * advance clears its snooze. */
  finish(entry: DispatchEntry, hint?: RunResult): void {
    if (entry.kind === "hunt") {
      this.endHunt(entry, hint ?? "completed");
      return;
    }
    this.end(entry, "snooze", false, (record, owned, unreadable) => this.finishPlan(entry, record, owned, unreadable, hint));
  }

  private finishPlan(entry: DispatchEntry, record: BoardRecord | null, owned: boolean, unreadable: boolean, hint?: RunResult): EndPlan {
    const result = hint ?? runResultOf(entry, record, unreadable);
    if (!record || !owned) return { result };
    const fields = cleanupSnooze({ result, stateBefore: stateBefore(entry), claimed: entry.claimed, current: record.item, now: this.deps.now(), snoozeDays: this.dispatch.snoozeDays });
    if (!fields) return { result };
    const until = fields.snoozedUntil;
    const log = until ? snoozeLog(this.today(), until, result === "parked" ? "park" : "hold", entry.token) : snoozeClearedLog(this.today(), entry.token);
    return { result, edit: { fields, log, message: `${until ? "Snooze" : "Clear the snooze of"} ${entry.slug} after central dispatch` } };
  }

  /** The revival step: every expired blocked item returns to a dispatchable state, whether or
   * not anything is then claimed for it. Items with a live entry are left to their run. */
  revive(): void {
    if (!this.reload()) return;
    let control: DispatchControl;
    try {
      control = readControl(this.deps.root);
    } catch (error) {
      this.deps.out(`WARN revive: ${CONTROL_FILE} unreadable: ${(error as Error).message}`);
      return;
    }
    const ctx = { config: this.session.config, control, now: this.deps.now() };
    for (const item of loadBoard(this.deps.root).items) {
      if (this.stopReason) return;
      if (item.state !== "blocked" || item.frontmatterErrors?.length) continue;
      if (this.state.entries.some((entry) => entry.slug === item.slug)) continue;
      const revival = blockedRevival(item, ctx);
      if (revival.action !== "revive") continue;
      const ts = this.deps.now().toISOString();
      let to = revival.to;
      const path = item.path;
      const outcome = this.write(
        (read) => {
          const text = read(path);
          if (text === null) return null;
          let fresh: ItemFile;
          try {
            fresh = parseItemFileText(path, text);
          } catch {
            return null;
          }
          if (fresh.state !== "blocked" || fresh.frontmatterErrors?.length) return null;
          // Configuration and controls as fetched for this attempt: a pause, exclusion or
          // disable published since the scan began wins over the revival.
          if (!checkoutCurrent(this.deps.root, read, ["loops.json", CONTROL_FILE])) return null;
          if (!this.reload()) return null;
          let current: DispatchControl;
          try {
            current = readControl(this.deps.root);
          } catch {
            return null;
          }
          const again = blockedRevival(fresh, { config: this.session.config, control: current, now: this.deps.now() });
          if (again.action !== "revive") return null;
          to = again.to;
          const fields: ClaimFieldValues = { state: to, nextActor: "agent", awaiting: null, nextStep: revivalNextStep(to), snoozedUntil: null, snoozedFrom: null, updated: this.today() };
          let edited: string;
          try {
            edited = applyItemEdit(path, text, { fields, log: revivalLog(this.today(), to) }, projectLifecycle(this.session.config, fresh.project));
          } catch (error) {
            this.deps.out(`REVIVE ${item.slug} failed: ${(error as Error).message}`);
            return null;
          }
          return { files: this.boardFiles(path, edited, read), message: reviveSubject(item.slug) };
        },
        () => [revivedEvent({ ts, slug: item.slug, to })],
        false,
      );
      if (outcome.status === "pushed") this.deps.out(`REVIVE ${item.slug} to=${to}`);
      if (outcome.status !== "nothing") this.report(outcome, `revive ${item.slug}`);
    }
  }

  reportHunts(): void {
    const { config } = this.session;
    if (!config.hunt || config.huntError || !Object.values(config.hunt).some(hunt => hunt.slack?.weekly)) return;
    const { root, statePath, home } = this.deps;
    let control: DispatchControl;
    try {
      control = readControl(root);
    } catch {
      this.deps.out("WARN weekly hunt: dispatch control unreadable");
      return;
    }
    if (control.paused) return;
    const hunts = Object.fromEntries(Object.entries(config.hunt).filter(([project]) =>
      !this.dispatch.excludeProjects.includes(project) && !control.pausedProjects.includes(project)));
    weeklyReports({
      root, statePath, hunts, now: this.deps.now(), out: line => this.deps.out(line),
      fixes: project => remoteFixes(localRepo(config, project, home), integrationBranchOf(config, project)),
      post: (slack, message) => {
        holdLock(root);
        // Building a report can involve multiple remote fetches. A published
        // pause or destination change while doing that cancels this send.
        const synced = syncCheckout(root, IGNORE);
        if (!synced.ok || synced.behind || this.stopped || !this.reload() ||
            JSON.stringify(this.session.config.hunt) !== JSON.stringify(config.hunt) ||
            JSON.stringify(this.session.config.dispatch?.excludeProjects) !== JSON.stringify(config.dispatch?.excludeProjects) ||
            JSON.stringify(readControl(root)) !== JSON.stringify(control)) throw Error("weekly delivery no longer authorized");
        holdLock(root);
        (this.deps.weeklyPost ?? postWithCli)(slack, message);
      },
    });
    holdLock(root);
  }

  /** The pipeline watch: for each due, enabled and unpaused project under `loops.json →
   * pipeline`, run its status command, file or update fix items, then claim the new runs and
   * post pending Slack events. Every failure is a WARN; none stops the tick. */
  watchPipelines(): void {
    if (!this.reload()) return;
    const config = this.session.config;
    if (config.pipelineError) {
      this.deps.out(`WARN pipeline: loops.json pipeline section refused: ${config.pipelineError}`);
      return;
    }
    if (!config.pipeline) return;
    let control: DispatchControl;
    try {
      control = readControl(this.deps.root);
    } catch (error) {
      this.deps.out(`WARN pipeline: ${CONTROL_FILE} unreadable: ${(error as Error).message}`);
      return;
    }
    if (control.paused) return;
    for (const [project, block] of Object.entries(config.pipeline)) {
      if (this.stopReason) return;
      if (!block.enabled || this.dispatch.excludeProjects.includes(project) || control.pausedProjects.includes(project)) continue;
      try {
        this.watchProject(project, block);
      } catch (error) {
        if (error instanceof LockLost) throw error;
        this.deps.out(`WARN pipeline ${project}: ${(error as Error).message}`);
      }
    }
  }

  private checksPath(): string {
    return join(dirname(this.deps.statePath), "pipeline-checks.json");
  }

  /** Last check per project, kept beside the dispatch state so a quiet check commits nothing. */
  private lastChecks(): Record<string, string> {
    try {
      const raw: unknown = JSON.parse(readFileSync(this.checksPath(), "utf8"));
      return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  private recordCheck(project: string): void {
    const checks = { ...this.lastChecks(), [project]: this.deps.now().toISOString() };
    mkdirSync(dirname(this.checksPath()), { recursive: true });
    writeFileSync(this.checksPath(), `${JSON.stringify(checks, null, 2)}\n`);
  }

  private watchProject(project: string, block: PipelineConfig): void {
    const statePath = watchStatePath(project);
    const now = this.deps.now();
    const last = this.lastChecks()[project] ?? null;
    if (watchDue({ ...emptyWatchState(), checkedAt: last }, block.everyMinutes, now)) {
      // Another project's write may have fetched a pause or a changed block for this one.
      if (!this.freshAllowed(project, block)) return;
      const shell = this.deps.pipelineShell ?? loginShell;
      const result = shell(block.statusCommand, block.timeoutSeconds * 1000);
      this.recordCheck(project);
      let status: PipelineStatus | null = null;
      if (result.status !== 0) {
        this.deps.out(`WARN pipeline ${project}: the status command ${result.status === null ? "timed out or did not start" : `exited ${result.status}`}${firstLine(result.stderr) ? `: ${firstLine(result.stderr)}` : ""}`);
      } else {
        try {
          status = parsePipelineStatus(result.stdout);
        } catch (error) {
          this.deps.out(`WARN pipeline ${project}: ${(error as Error).message}`);
        }
      }
      // Without a usable status the board is still observed, so a merged or blocked item gets
      // its post; nothing is filed or dropped.
      this.recordStatus(project, block, statePath, status ?? { version: 1, pipelines: [] });
    }
    if (block.slack) this.postPending(project, block, statePath);
  }

  /** The pipeline watch's one authorization rule: every external action (a status command, each
   * claim command, each Slack post) is preceded by this check, against a fetch made right before
   * it (which also brings the checkout up to date), of the complete block the action came from.
   * An action already running cannot be stopped; the next one sees what was published meanwhile. */
  private freshAllowed(project: string, expected: PipelineConfig): boolean {
    let allowed = false;
    const outcome = this.write(
      (read) => {
        allowed = this.watchAllowed(project, expected, read);
        return null;
      },
      () => [],
      false,
    );
    if (outcome.status !== "nothing") {
      this.report(outcome, `pipeline ${project} check`);
      return false;
    }
    return allowed;
  }

  private recordStatus(project: string, block: PipelineConfig, statePath: string, status: PipelineStatus): void {
    const contains = (ancestor: string, descendant: string): boolean | null =>
      this.deps.pipelineContains ? this.deps.pipelineContains(project, ancestor, descendant) : this.repoContains(project, ancestor, descendant);
    let plan: WatchPlan | null = null;
    const outcome = this.write(
      (read) => {
        plan = null;
        if (!this.watchAllowed(project, block, read)) return null;
        const previous = readWatchState(read, statePath);
        const today = this.today();
        const next = planWatch({
          project,
          status,
          state: previous,
          now: this.deps.now(),
          today,
          item: (slug) => itemView(read, slug),
          slugTaken: (slug) => ITEM_FOLDERS.some((folder) => read(`${folder}/${slug}.md`) !== null),
          contains,
          slack: block.slack !== undefined,
        });
        const unchanged = !next.file.length && !next.change.length && sameWatchState(previous, next.state);
        if (unchanged) return null;
        plan = next;
        const files: Record<string, string> = { [statePath]: watchStateText(next.state) };
        let board = read("BOARD.md");
        for (const filed of next.file) {
          const path = itemPath(filed.slug);
          files[path] = filed.text;
          if (board !== null) board = insertActiveRow(board, parseItemFileText(path, filed.text));
        }
        for (const change of next.change) {
          const path = itemPath(change.slug);
          const text = files[path] ?? read(path);
          if (text === null) continue;
          const fields: ClaimFieldValues = change.drop
            ? { state: "dropped", nextActor: "agent", awaiting: null, nextStep: "None - dropped by the pipeline watch: a later green run contains the red commit", updated: today }
            : { updated: today };
          const edited = applyItemEdit(path, text, { fields, log: change.log }, projectLifecycle(this.session.config, project));
          files[path] = edited;
          if (board !== null) board = replaceActiveRow(board, parseItemFileText(path, edited));
        }
        if (board !== null) files["BOARD.md"] = board;
        const message = next.file.length
          ? `File ${next.file.map((f) => f.slug).join(", ")}`
          : next.change.some((c) => c.drop)
            ? `Drop ${next.change.filter((c) => c.drop).map((c) => c.slug).join(", ")}: its pipeline is green again`
            : `Record red ${project} runs`;
        return { files, message: `${message}${PIPELINE_SUBJECT_SUFFIX}` };
      },
      () => [],
      false,
    );
    const done = plan as WatchPlan | null;
    if (outcome.status !== "pushed" || done === null) {
      if (outcome.status !== "nothing") this.report(outcome, `pipeline ${project}`);
      return;
    }
    for (const note of done.notes) this.deps.out(`PIPELINE ${note}`);
    if (!block.claimCommand) return;
    const shell = this.deps.pipelineShell ?? loginShell;
    for (const filed of done.file) {
      if (!this.freshAllowed(project, block)) return;
      const command = claimCommandText(block.claimCommand, { pipeline: filed.run.name, sha: filed.run.sha, run: filed.run.runId, item: filed.slug });
      const result = shell(command, block.timeoutSeconds * 1000);
      if (result.status !== 0) {
        this.deps.out(`WARN pipeline ${project}: claiming run ${filed.run.runId} for ${filed.slug} failed${firstLine(result.stderr) ? `: ${firstLine(result.stderr)}` : ""}`);
      }
    }
  }

  /** Whether the watch may still act for `project` with the complete block it started from:
   * against the tree a write fetched (`read`) when given, else the checkout. A pause, an
   * exclusion, or a changed or removed pipeline block published meanwhile stops it. */
  private watchAllowed(project: string, expected: PipelineConfig, read?: Reader): boolean {
    if (read && !checkoutCurrent(this.deps.root, read, ["loops.json", CONTROL_FILE])) return false;
    if (!this.reload()) return false;
    let control: DispatchControl;
    try {
      control = readControl(this.deps.root);
    } catch {
      return false;
    }
    const block = this.session.config.pipeline?.[project];
    if (!block || !block.enabled || control.paused || control.pausedProjects.includes(project) || this.dispatch.excludeProjects.includes(project)) return false;
    return JSON.stringify(block) === JSON.stringify(expected);
  }

  private repoContains(project: string, ancestor: string, descendant: string): boolean | null {
    const repo = localRepo(this.session.config, project, this.deps.home);
    if (!repo) return null;
    return gitContains(repo, ancestor, descendant);
  }

  /** Posts every pending event, then records the delivered ones as posted. A `detected` event
   * opens the item's thread; a reply waits until that thread is known. A post that may have
   * reached Slack before the record failed is found again by its marker next time. */
  private postPending(project: string, block: PipelineConfig, statePath: string): void {
    const slack = block.slack;
    if (!slack) return;
    let state: WatchState;
    try {
      const text = existsSync(join(this.deps.root, statePath)) ? readFileSync(join(this.deps.root, statePath), "utf8") : null;
      state = text === null ? emptyWatchState() : parseWatchState(text);
    } catch (error) {
      this.deps.out(`WARN pipeline ${project}: ${statePath} unreadable: ${(error as Error).message}`);
      return;
    }
    const post = this.deps.pipelinePost ?? postWithCli;
    const key = (event: { slug: string; event: string }) => `${event.slug} ${event.event}`;
    const threads = new Map(state.events.flatMap((event) => (event.event === "detected" && event.thread ? [[event.slug, event.thread] as const] : [])));
    const delivered = new Map<string, string>();
    // Each item's events go out in the order they were recorded (detected first): one that
    // is not delivered holds back the item's later ones, so a retried reply never lands after
    // a newer one. Other items go on.
    const held = new Set<string>();
    let allowed = true;
    for (const event of state.events.filter((entry) => entry.status === "pending")) {
      if (held.has(event.slug)) continue;
      const thread = event.event === "detected" ? undefined : threads.get(event.slug);
      if (event.event !== "detected" && thread === undefined) {
        held.add(event.slug);
        continue;
      }
      let first: string | undefined;
      try {
        for (const part of eventParts(event)) {
          allowed = this.freshAllowed(project, block);
          if (!allowed) break;
          const posted = post(slack, { text: part.text, marker: part.marker, oldest: slackOldest(event.since), thread, broadcast: part.broadcast });
          first ??= posted.ts;
        }
      } catch (error) {
        this.deps.out(`WARN pipeline ${project}: slack ${event.event} for ${event.slug}: ${(error as Error).message}`);
        held.add(event.slug);
        continue;
      }
      if (!allowed) break;
      delivered.set(key(event), first!);
      if (event.event === "detected") threads.set(event.slug, first!);
    }
    if (!delivered.size) return;
    const outcome = this.write(
      (read) => {
        const fresh = readWatchState(read, statePath);
        let changed = false;
        const events = fresh.events.map((event) => {
          const ts = delivered.get(key(event));
          if (event.status !== "pending" || ts === undefined) return event;
          changed = true;
          const { text: _text, marker: _marker, ...rest } = event;
          return { ...rest, status: "posted" as const, ...(event.event === "detected" ? { thread: ts } : {}) };
        });
        if (!changed) return null;
        if (!this.watchAllowed(project, block, read)) return null;
        return { files: { [statePath]: watchStateText({ ...fresh, events }) }, message: `Record ${project} pipeline posts${PIPELINE_SUBJECT_SUFFIX}` };
      },
      () => [],
      false,
    );
    if (outcome.status !== "pushed" && outcome.status !== "nothing") this.report(outcome, `pipeline ${project} posts`);
  }

  pauseFor(note: string): void {
    const outcome = writeControl(this.deps.root, (control) => ({ ...control, paused: true, note }), "Pause central dispatch", this.writeOptions());
    this.report(outcome, "pause");
  }

  private workText(entry: DispatchEntry): string {
    const host = entry.worker ?? this.dispatch.host;
    if (entry.kind === "hunt") return huntWorkMessage({ project: entry.project, slot: entry.slot ?? "-", host, lane: entry.lane, token: entry.token });
    return workMessage({ slug: entry.slug, title: entry.title, kind: entry.kind, host, lane: entry.lane, token: entry.token });
  }

  /** A worker that stops answering keeps what it holds and gets nothing new in this tick. */
  private unreachable(entry: DispatchEntry, detail: string): void {
    this.deps.out(`UNREACHABLE ${entry.slug} ${where(entry)}: ${detail}`);
    if (entry.worker === undefined) return;
    if (entry.executor === "t3") this.workers.markT3Down(entry.worker);
    else this.workers.markUnreachable(entry.worker);
  }

  /** The configured mode is checked by the caller on a fresh read of the thread. */
  private sendWork(entry: DispatchEntry): void {
    // A hunt's work goes out at most once: once this phase is saved it is never sent again,
    // so a send whose answer is lost cannot start a second firing.
    if (entry.kind === "hunt") {
      entry.phase = "sending";
      this.save();
    }
    const sent = starterFor(this.session, entry).send(entry.threadId!, this.workText(entry));
    if (sent.ok) {
      entry.phase = "running";
      this.save();
      this.deps.out(`RUNNING ${entry.slug} thread=${entry.threadId}`);
      return;
    }
    this.deps.out(`SEND ${entry.slug} failed: ${sent.detail} (${entry.kind === "hunt" ? "not retried; the hunt ends unless its thread is working" : "retried next tick"})`);
    if (sent.failure === "unreachable") this.unreachable(entry, "T3 Code does not answer");
  }

  private modeMismatch(entry: DispatchEntry, found: string): void {
    const expected = this.dispatch.t3.mode;
    this.deps.out(`MODE ${entry.slug} thread reports "${found}", expected "${expected}": nothing sent`);
    if (entry.phase !== "running") this.release(entry, `the thread reported permission mode "${found || "none"}" instead of "${expected}"`);
    this.pauseFor(`paused by central dispatch: thread "${entry.title}" reported permission mode "${found || "none"}" instead of "${expected}"`);
    this.stop("permission mode mismatch", true);
  }

  private resume(entry: DispatchEntry): void {
    if (isJob(entry)) {
      const resumed = workerJobs(this.session.remote, entry.route!).resume(entry.token);
      if (!resumed.ok && !resumed.reached) {
        this.unreachable(entry, resumed.detail);
        return;
      }
      if (resumed.ok) entry.resumes++;
      else entry.sendFailures++;
      this.save();
      this.deps.out(`RESUME ${entry.slug} ${resumed.ok ? "started" : `failed: ${resumed.detail}`}`);
      return;
    }
    const sent = starterFor(this.session, entry).send(entry.threadId!, resumeMessage(entry.slug, entry.token));
    if (!sent.ok && sent.failure === "unreachable") {
      this.unreachable(entry, "T3 Code does not answer");
      return;
    }
    if (sent.ok) entry.resumes++;
    else entry.sendFailures++;
    this.save();
  }

  /** Fetches the clone again before an action on a stopped thread or job (a continue, a
   * resume, a park, or the pause a mode mismatch causes); false when the clone could not be
   * brought up to date, and the entry then waits for the next tick. */
  private refresh(entry: DispatchEntry): boolean {
    const synced = syncCheckout(this.deps.root, IGNORE);
    if (synced.ok && !synced.behind) return true;
    this.deps.out(`OBSERVE ${entry.slug} keep (the clone could not be fetched again before acting: ${synced.ok ? "fast-forward failed" : synced.detail})`);
    return false;
  }

  /** Observes one entry and acts on it. */
  observe(entry: DispatchEntry): void {
    let refreshed = false;
    const hunt = entry.kind === "hunt";
    for (let step = 0; step < 4; step++) {
      const decision = decide(this.session, entry, false, this.huntsStarted.has(entry.token));
      // After the fetch the thread is read again, right before the send: its permission mode
      // is a safety limit only dispatch checks, while the worker checks the snooze itself.
      const refreshFirst = decision.action === "park" || decision.action === "resume" || decision.action === "mode-mismatch" || decision.action === "send-work";
      if (refreshFirst && !refreshed) {
        refreshed = true;
        if (!this.refresh(entry)) return;
        // The fetched configuration decides too: a disable or a pause published meanwhile wins.
        // A hunt decides again against it (huntStartProblem), so its entry ends with the reason.
        if (!this.reload()) return;
        if (!hunt && readControl(this.deps.root).paused) return;
        continue;
      }
      this.deps.out(`OBSERVE ${entry.slug} ${describe(decision)}`);
      switch (decision.action) {
        case "keep":
          return;
        case "unreachable":
          this.unreachable(entry, isJob(entry) ? "the worker does not answer" : "T3 Code does not answer");
          return;
        case "adopt":
          if (isJob(entry)) entry.phase = "running";
          else {
            entry.threadId = decision.threadId;
            entry.phase = "started";
          }
          this.save();
          continue;
        case "send-work":
          this.sendWork(entry);
          return;
        case "mode-mismatch":
          this.modeMismatch(entry, decision.found);
          return;
        case "release": {
          const attempted = entry.startAttempted;
          if (this.release(entry, decision.reason) && attempted) this.coolDown(entry);
          return;
        }
        case "drop":
          this.finish(entry, decision.result);
          return;
        case "resume":
          this.resume(entry);
          return;
        case "park":
          this.park(entry, decision.reason);
          return;
      }
    }
  }

  /** The current plan, from the board as the clone has it now. */
  plan(control: DispatchControl, state: DispatchState = this.state): Rows {
    return planDispatch(buildContext(this.session, this.workers, state, control)).rows;
  }

  /** Claims and starts the first startable candidate. False when nothing more starts. */
  startNext(): boolean {
    if (!this.reload()) return false;
    const control = readControl(this.deps.root);
    if (control.paused) return false;
    const rows = this.plan(control);
    const row = rows.find((r) => r.start && !this.attempted.has(r.slug));
    if (!row) return false;
    this.attempted.add(row.slug);
    if (!row.item) return this.startHunt(row);
    const worker = this.dispatch.workers.find((w) => w.host === row.worker)!;
    const token = (this.deps.token ?? newToken)();
    const entry: DispatchEntry = {
      slug: row.item.slug,
      project: row.item.project,
      kind: row.kind!,
      lane: row.lane!,
      token,
      worker: worker.host,
      executor: row.executor!.type,
      route: routeFor(worker, this.dispatch),
      phase: "starting",
      title: threadTitle(row.item.title, token),
      claimedAt: this.deps.now().toISOString(),
      claimState: row.item.state,
      replaced: {},
      wrote: {},
      claimed: {},
      startAttempted: false,
      resumes: 0,
      sendFailures: 0,
    };
    // Saved before the claim is pushed: from here on the entry holds its worker's slot.
    this.state.entries.push(entry);
    this.save();

    const outcome = this.write((read) => this.claimWrite(entry, read), () => [this.claimedEventOf(entry)], false);
    this.report(outcome, `claim ${entry.slug}`);
    if (outcome.status !== "pushed") {
      this.dropEntry(entry);
      if (outcome.status === "rejected") this.stop("claim pushes keep being rejected", false);
      return outcome.status === "nothing" || outcome.status === "dropped";
    }
    this.save();
    // The work goes out only against a clone that has the pushed claim and the configuration
    // fetched with it. Otherwise the entry keeps its slot unstarted, and the next tick
    // releases it as never started.
    const problem = this.startProblem(entry, outcome.behind);
    if (problem) {
      this.deps.out(`START ${entry.slug} held: ${problem} (released next tick)`);
      this.stop(problem, false);
      return false;
    }
    this.start(entry);
    return this.stopReason === null;
  }

  /** Starts a project's scheduled hunt: no board item is claimed or written. The start time
   * is saved before the thread is launched, so a crash in between waits out the interval
   * instead of starting again on the next tick. */
  private startHunt(row: Rows[number]): boolean {
    const worker = this.dispatch.workers.find((w) => w.host === row.worker)!;
    const token = (this.deps.token ?? newToken)();
    const now = this.deps.now().toISOString();
    const entry: DispatchEntry = {
      slug: row.slug,
      project: row.project,
      kind: "hunt",
      lane: row.lane!,
      token,
      worker: worker.host,
      executor: row.executor!.type,
      route: routeFor(worker, this.dispatch),
      threadProject: repoOf(this.session.config, row.project)!,
      slot: row.checkout!,
      phase: "starting",
      title: huntThreadTitle(row.project, token),
      claimedAt: now,
      claimState: "",
      replaced: {},
      wrote: {},
      claimed: {},
      startAttempted: false,
      resumes: 0,
      sendFailures: 0,
    };
    this.state.hunts = { ...this.state.hunts, [row.project]: { lastStartAt: now } };
    this.huntsStarted.add(token);
    this.state.entries.push(entry);
    this.save();
    this.pendingJournal.push(this.claimedEventOf(entry));
    this.deps.out(`HUNT ${row.project} worker=${worker.host} lane=${entry.lane} slot=${entry.slot} token=${token}`);
    if (isJob(entry)) {
      // A CLI launch delivers the prompt immediately. Refresh before sending it.
      if (!this.refresh(entry) || !this.reload()) return false;
      const problem = huntUnauthorized(this.session, entry);
      if (problem) {
        this.release(entry, problem);
        return this.stopReason === null;
      }
      entry.cwd = entry.threadProject;
    }
    this.start(entry);
    return this.stopReason === null;
  }

  /** Why the claimed entry must not be started now, or null. */
  private startProblem(entry: DispatchEntry, behind: boolean): string | null {
    if (behind) return "the clone could not be fast-forwarded to the pushed claim";
    if (!this.reload()) return "the fetched configuration no longer allows starts";
    if (readControl(this.deps.root).paused) return "central dispatch was paused";
    if (entry.kind !== "hunt") {
      const executor = this.dispatch.executors[entry.kind];
      if (executor.type !== entry.executor || executorLane(executor) !== entry.lane) return "the executor or lane changed after the claim";
    }
    const item = observeItem(this.deps.root, entry.slug);
    if (item.location !== "items" || activeClaimToken(item.text) !== entry.token) return "the claim is no longer the item's active claim";
    const snoozed = snoozeProblem(item.item, this.deps.now());
    return snoozed ? `the item may not be dispatched (${snoozed})` : null;
  }

  /** The claim write, decided on every attempt from configuration and a plan read after
   * that attempt's fetch, so nothing pushed since the tick's own plan is missed. */
  private claimWrite(entry: DispatchEntry, read: Reader): PlannedWrite | null {
    if (!this.reload()) return null;
    const others: DispatchState = { ...this.state, entries: this.state.entries.filter((e) => e.token !== entry.token) };
    const rows = this.plan(readControl(this.deps.root), others);
    const row = rows.find((r) => r.slug === entry.slug);
    if (!row?.start || row.worker !== entry.worker || row.kind !== entry.kind || row.lane !== entry.lane || row.executor?.type !== entry.executor) return null;
    const worker = this.dispatch.workers.find((w) => w.host === entry.worker);
    if (!worker || !sameRoute(routeFor(worker, this.dispatch), entry.route!)) return null;

    const path = itemPath(entry.slug);
    const text = read(path);
    // The plan judged the checkout's files, so it decides only for those.
    if (text === null || !checkoutCurrent(this.deps.root, read, [path, "loops.json", CONTROL_FILE])) return null;
    const item = parseItemFileText(path, text);
    const host = entry.worker!;
    const wrote: ClaimFieldValues = { assignee: entry.lane, executionHost: host, updated: this.today() };
    if (entry.kind === "build") wrote.state = "in-progress";
    // A worktree recorded for another host is not a checkout on this one.
    if (item.execution?.worktree && item.execution.host !== host) wrote.executionWorktree = null;
    const current = readClaimFields(item);
    const replaced: ClaimFieldValues = {};
    for (const field of Object.keys(wrote) as (keyof ClaimFieldValues)[]) replaced[field] = current[field];
    let edited: string;
    try {
      edited = applyItemEdit(path, text, { fields: wrote, log: claimLog(this.today(), host, entry.lane, entry.token) }, projectLifecycle(this.session.config, entry.project));
    } catch (error) {
      this.deps.out(`SKIP ${entry.slug} reason=the claim cannot be written: ${(error as Error).message}`);
      return null;
    }
    const after = parseItemFileText(path, edited);
    entry.replaced = replaced;
    entry.wrote = wrote;
    entry.claimed = readClaimFields(after);
    entry.claimState = after.state;
    if (isJob(entry)) entry.cwd = entry.kind === "merge" ? mergeCheckout(after, this.session.config) : repoOf(this.session.config, entry.project)!;
    else entry.threadProject = repoOf(this.session.config, entry.project)!;
    // Saved before the push, so recovery after a crash can still restore what the claim replaced.
    this.save();
    return { files: this.boardFiles(path, edited, read), message: `Dispatch ${entry.slug} to ${host}/${entry.lane}` };
  }

  private start(entry: DispatchEntry): void {
    if (isJob(entry)) this.startJob(entry);
    else this.startThread(entry);
  }

  private startJob(entry: DispatchEntry): void {
    const executor = entry.kind === "hunt" ? undefined : this.dispatch.executors[entry.kind];
    const model = executor?.type === "codex-cli" ? executor.model : this.dispatch.lanes.find(l => l.name === entry.lane)!.model;
    const jobs = workerJobs(this.session.remote, entry.route!);
    entry.startAttempted = true;
    this.save();
    const started = jobs.start({ claude: entry.executor === "claude-cli", token: entry.token, cwd: entry.cwd!, model, prompt: this.workText(entry) });
    if (started.ok) {
      entry.phase = "running";
      if (started.job.found) entry.jobLog = started.job.log;
      this.save();
      this.deps.out(`STARTED ${entry.slug} worker=${entry.worker} executor=${entry.executor} job=${entry.token}`);
      return;
    }
    const shown = jobs.fence(entry.token);
    if (shown.kind === "job") {
      entry.phase = "running";
      entry.jobLog = shown.job.log;
      this.save();
      this.deps.out(`STARTED ${entry.slug} worker=${entry.worker} executor=${entry.executor} job=${entry.token} (found by its token)`);
      return;
    }
    if (shown.kind === "unreachable") {
      this.deps.out(`START ${entry.slug} outcome unknown: ${started.detail} (resolved next tick)`);
      this.workers.markUnreachable(entry.worker!);
      return;
    }
    this.deps.out(`START ${entry.slug} failed: ${started.detail}`);
    this.release(entry, `the job could not be started (${started.detail})`);
    this.coolDown(entry);
  }

  private startThread(entry: DispatchEntry): void {
    const executor = entry.kind === "hunt" ? null : this.dispatch.executors[entry.kind];
    const lane = this.dispatch.lanes.find((l) => l.name === (executor?.type === "t3" ? executor.lane : entry.lane))!;
    const starter = starterFor(this.session, entry);
    entry.startAttempted = true;
    this.save();
    const started = starter.start({
      project: threadProject(this.session, entry)!,
      title: entry.title,
      provider: lane.provider,
      model: lane.model,
      message: handshakeMessage(entry.token),
    });
    if (started.ok) {
      entry.threadId = started.value.threadId;
      entry.phase = "started";
      this.save();
      this.deps.out(`STARTED ${entry.slug} worker=${entry.worker} thread=${entry.threadId} lane=${lane.name}`);
    } else {
      const found = findByToken(this.session, entry);
      if (found.kind === "unreachable") {
        this.deps.out(`START ${entry.slug} outcome unknown: ${started.detail} (resolved next tick)`);
        this.workers.markT3Down(entry.worker!);
        return;
      }
      if (found.kind !== "found-by-token") {
        this.deps.out(`START ${entry.slug} failed: ${started.detail}`);
        this.release(entry, `the thread could not be started (${started.detail})`);
        this.coolDown(entry);
        return;
      }
      entry.threadId = found.thread.threadId;
      entry.phase = "started";
      this.save();
      this.deps.out(`STARTED ${entry.slug} worker=${entry.worker} thread=${entry.threadId} lane=${lane.name} (found by its claim tag)`);
    }
    // The mode check and the claim check read the thread and the item afresh.
    this.observe(entry);
  }
}

function writeControl(
  root: string,
  change: (control: DispatchControl) => DispatchControl,
  message: string,
  options: WriteOptions,
): WriteOutcome {
  return boardWrite(
    root,
    (read) => {
      const text = read(CONTROL_FILE);
      const current = text === null ? defaultControl() : (JSON.parse(text) as DispatchControl);
      const next = change({ ...defaultControl(), ...current });
      const nextText = controlText(next);
      if (text === nextText) return null;
      return { files: { [CONTROL_FILE]: nextText }, message };
    },
    options,
  );
}

/** `tick`: observe, clean up, probe, plan, claim and start. */
export function runTick(deps: RunDeps, opts: { host?: string; init?: boolean }): number {
  return withRosterErrors(deps, () => runTickChecked(deps, opts));
}

function runTickChecked(deps: RunDeps, opts: { host?: string; init?: boolean }): number {
  if (deps.config.dispatchError) {
    const fetched = refetchRefusedConfig(deps);
    if (typeof fetched === "number") return fetched;
    deps = { ...deps, config: fetched };
  }
  const initial = deps.config.dispatch;
  if (!initial) return offLine(deps);
  if (!initial.enabled) {
    deps.out("ERROR=central dispatch is disabled (dispatch.enabled is false); plan and status still work");
    return 2;
  }
  const problem = hostProblem(initial, opts.host);
  if (problem) {
    deps.out(`ERROR=${problem}`);
    return 2;
  }
  if (!enterRun(deps)) return 1;
  try {
    let state = readState(deps.statePath);
    if (!state) {
      if (!opts.init) {
        deps.out(
          `ERROR=no state file at ${deps.statePath}: without it the program cannot count its live jobs. Look in T3 Code on each worker for threads whose title ends with a claim tag such as [d-1a2b3c4d], and in ~/.local/state/dcl/jobs on each worker for CLI jobs, then run tick --init.`,
        );
        return 2;
      }
      state = emptyState();
      writeState(deps.statePath, state);
      deps.out(`STATE=created ${deps.statePath}`);
    }
    const repaired = repairClone(deps.root, IGNORE);
    if (!repaired.ok) {
      deps.out(`ERROR=${repaired.problem}`);
      return 2;
    }
    for (const note of repaired.repaired) deps.out(`REPAIRED ${note}`);
    const synced = syncCheckout(deps.root, IGNORE);
    if (!synced.ok || synced.behind) {
      deps.out(`ERROR=could not bring the clone up to date: ${synced.ok ? "fast-forward failed" : synced.detail}`);
      return 1;
    }

    const session = openSession(deps, deps.config, "tick");
    if (typeof session === "string") {
      deps.out(`ERROR=${session}`);
      return 2;
    }
    const tick = new Tick(session, state);
    if (!tick.reload()) return tick.code;
    legacyLine(deps, state);
    for (const entry of [...state.entries]) {
      tick.observe(entry);
      if (tick.stopped && tick.code !== 0) break;
    }
    if (!tick.stopped) tick.revive();
    if (!tick.stopped) tick.watchPipelines();
    if (!tick.stopped) tick.reportHunts();
    if (!tick.stopped) for (const probed of tick.workers.all()) deps.out(lines(probed, state));
    let started = 0;
    while (!tick.stopped) {
      const before = state.entries.length;
      if (!tick.startNext()) break;
      if (state.entries.length > before) started++;
    }
    tick.flushJournal();
    if (tick.code === 0) {
      const control = readControl(deps.root);
      if (control.paused) deps.out(`PAUSED=yes${control.note ? ` (${control.note})` : ""}`);
      for (const row of tick.plan(control)) {
        deps.out(`SKIP ${row.slug} kind=${row.kind} project=${row.project}${huntLane(row)} reason=${row.start ? "not started in this tick" : row.reason}`);
      }
    }
    deps.out(`DISPATCHED=${state.entries.length} STARTED_THIS_TICK=${started}`);
    return tick.code;
  } catch (error) {
    if (!(error instanceof LockLost)) throw error;
    deps.out(LOCK_LOST);
    return 1;
  } finally {
    releaseOwnLock(deps.root);
  }
}

/** `watch`: only the pipeline watch, under the same lock, sync and authorization rules as a
 * tick. It never observes, probes, claims or starts dispatch work, and never writes the
 * dispatch state file. */
export function runWatch(deps: RunDeps, opts: { host?: string }): number {
  if (deps.config.dispatchError) {
    const fetched = refetchRefusedConfig(deps);
    if (typeof fetched === "number") return fetched;
    deps = { ...deps, config: fetched };
  }
  const initial = deps.config.dispatch;
  if (!initial) return offLine(deps);
  if (!initial.enabled) {
    deps.out("ERROR=central dispatch is disabled (dispatch.enabled is false)");
    return 2;
  }
  const problem = hostProblem(initial, opts.host);
  if (problem) {
    deps.out(`ERROR=${problem}`);
    return 2;
  }
  if (!enterRun(deps)) return 1;
  try {
    const repaired = repairClone(deps.root, IGNORE);
    if (!repaired.ok) {
      deps.out(`ERROR=${repaired.problem}`);
      return 2;
    }
    for (const note of repaired.repaired) deps.out(`REPAIRED ${note}`);
    const synced = syncCheckout(deps.root, IGNORE);
    if (!synced.ok || synced.behind) {
      deps.out(`ERROR=could not bring the clone up to date: ${synced.ok ? "fast-forward failed" : synced.detail}`);
      return 1;
    }
    const session = openSession(deps, deps.config, "watch");
    if (typeof session === "string") {
      deps.out(`ERROR=${session}`);
      return 2;
    }
    // In memory only: the watch never changes the dispatch state.
    const tick = new Tick(session, readState(deps.statePath) ?? emptyState());
    if (!tick.reload()) return tick.code;
    tick.watchPipelines();
    tick.flushJournal();
    return tick.code;
  } catch (error) {
    if (!(error instanceof LockLost)) throw error;
    deps.out(LOCK_LOST);
    return 1;
  } finally {
    releaseOwnLock(deps.root);
  }
}

/** A dispatch section the clone has refuses; the dedicated clone is brought up to date under
 * the lock first, so a configuration already fixed upstream is used instead of stalling the
 * program until someone updates the clone by hand. Returns the fresh configuration, or the
 * exit code after printing why it still cannot run. */
function refetchRefusedConfig(deps: RunDeps): LoopsConfig | number {
  if (!enterRun(deps)) return 1;
  try {
    const repaired = repairClone(deps.root, IGNORE);
    if (!repaired.ok) {
      deps.out(`ERROR=${repaired.problem}`);
      return 2;
    }
    const synced = syncCheckout(deps.root, IGNORE);
    if (!synced.ok || synced.behind) {
      deps.out(`ERROR=could not bring the clone up to date: ${synced.ok ? "fast-forward failed" : synced.detail}`);
      return 1;
    }
    let config: LoopsConfig;
    try {
      config = (deps.reload ?? (() => loadConfig(deps.root)))();
    } catch (error) {
      deps.out(`ERROR=loops.json: ${(error as Error).message}`);
      return 2;
    }
    if (config.dispatchError) {
      deps.out(`ERROR=loops.json: ${config.dispatchError}`);
      return 2;
    }
    return config;
  } finally {
    releaseOwnLock(deps.root);
  }
}

function threadStatus(thread: ThreadObservation): string {
  if (thread.kind !== "thread" && thread.kind !== "found-by-token") return thread.kind;
  return `${thread.thread.status}${thread.thread.pendingRequestCount ? " (waiting for the owner)" : ""}`;
}

/** `status`: dispatched items and running hunts with worker, executor, thread or job, and item state;
 * cooldowns and pause flags. */
export function runStatus(deps: RunDeps): number {
  return withRosterErrors(deps, () => runStatusChecked(deps));
}

function runStatusChecked(deps: RunDeps): number {
  if (!deps.config.dispatch) return offLine(deps);
  const session = openSession(deps, deps.config, "read");
  if (typeof session === "string") {
    deps.out(`ERROR=${session}`);
    return 2;
  }
  const stored = readState(deps.statePath);
  const control = readControl(deps.root);
  deps.out(`DISPATCH=${session.dispatch.enabled ? "enabled" : "disabled"}`);
  deps.out(`PAUSED=${control.paused ? `yes${control.note ? ` (${control.note})` : ""}` : "no"}`);
  if (control.pausedProjects.length) deps.out(`PAUSED_PROJECTS=${control.pausedProjects.join(",")}`);
  if (!stored) {
    deps.out(`STATE=missing (${deps.statePath})`);
    return 0;
  }
  deps.out(`STATE=${stored.entries.length} dispatched`);
  legacyLine(deps, stored);
  for (const entry of stored.entries) {
    let run: string;
    if (excluded(session, entry)) run = "roster-excluded";
    else if (isJob(entry)) {
      const job = peekJob(session, entry);
      const jobText =
        job.kind === "job"
          ? `${job.job.alive ? "running" : `stopped (exit ${job.job.exitCode ?? "unknown"})`}${job.job.sessionId ? ` session=${job.job.sessionId}` : ""}`
          : job.kind;
      const log = job.kind === "job" ? job.job.log : (entry.jobLog ?? defaultJobLog(entry.token));
      run = `job=${entry.token} job-status=${jobText} job-log=${entry.worker}:${log}`;
    } else {
      run = `thread=${entry.threadId ?? "-"} thread-status=${threadStatus(observeThread(session, entry))}`;
    }
    if (entry.kind === "hunt") {
      deps.out(`HUNT ${entry.project} ${where(entry)} lane=${entry.lane} slot=${entry.slot ?? "-"} phase=${entry.phase} ${run} started=${entry.claimedAt} token=${entry.token}`);
      continue;
    }
    const item = observeItem(deps.root, entry.slug);
    const itemState = item.location === "items" ? item.item.state : "not active";
    deps.out(`ITEM ${entry.slug} kind=${entry.kind} ${where(entry)} lane=${entry.lane} phase=${entry.phase} ${run} item-state=${itemState} token=${entry.token}`);
  }
  const now = deps.now().getTime();
  for (const [key, until] of Object.entries(stored.cooldowns)) {
    if (Date.parse(until) > now) deps.out(`COOLDOWN ${key} until ${until}`);
  }
  return 0;
}

/** `pause` / `resume`: set or clear a pause in the control file; commits only that file. */
export function runPause(deps: RunDeps, opts: { paused: boolean; project?: string; note?: string }): number {
  if (!deps.config.dispatch) return offLine(deps);
  if (!enterRun(deps)) return 1;
  try {
    const change = (control: DispatchControl): DispatchControl => {
      if (opts.project) {
        const others = control.pausedProjects.filter((p) => p !== opts.project);
        return { ...control, pausedProjects: opts.paused ? [...others, opts.project] : others };
      }
      return { ...control, paused: opts.paused, note: opts.paused ? (opts.note ?? "") : "" };
    };
    const what = `${opts.paused ? "Pause" : "Resume"} central dispatch${opts.project ? ` for ${opts.project}` : ""}`;
    const outcome = writeControl(deps.root, change, what, {
      ignore: IGNORE,
      beforePush: deps.beforePush,
      heartbeat: () => holdLock(deps.root),
    });
    if (outcome.status === "error") {
      deps.out(`ERROR=${outcome.detail}`);
      return 1;
    }
    deps.out(`WRITE ${what.toLowerCase()} ${outcome.status}`);
    if (outcome.status === "pushed" && outcome.behind) deps.out("NOTE=this checkout was not fast-forwarded (local changes or commits); pull it to see the change");
    return outcome.status === "rejected" ? 1 : 0;
  } catch (error) {
    if (!(error instanceof LockLost)) throw error;
    deps.out(LOCK_LOST);
    return 1;
  } finally {
    releaseOwnLock(deps.root);
  }
}
