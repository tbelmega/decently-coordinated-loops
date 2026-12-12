// Pure decisions of central dispatch: which items and scheduled hunts are eligible and in which order, which
// worker takes a start (or why none does), and what observing a dispatched thread or job
// leads to. Everything that needs IO (git history, worker probes, slot reports, T3 Code)
// comes in through PlanContext, so `plan` and `tick` share one decision path and the tests
// need no repository.
import { CLAIM_LINE_MARKER } from "./dispatch-messages.ts";
import { activeClaimToken, tokenLogLines } from "./claim.ts";
import type { LoopsConfig } from "./config.ts";
import type { DispatchExecutor, DispatchWorker } from "./dispatch-config.ts";
import { classifyStatus, type ThreadInfo } from "./dispatch-t3.ts";
import { routeFor } from "./dispatch-remote.ts";
import { revivalOf, snoozeProblem, type Revival, type RunResult } from "./dispatch-snooze.ts";
import { huntSlug, type DispatchControl, type DispatchEntry, type DispatchKind, type DispatchState } from "./dispatch-state.ts";
import type { JobObservation, WorkerProbe } from "./dispatch-workers.ts";
import type { HuntConfig } from "./hunt/hunt-config.ts";
import { huntIntervalHours, type HuntState } from "./hunt/hunt-state.ts";
import { resolveReadiness } from "./readiness.ts";
import { OCCUPYING_STATES } from "./slots.ts";
import type { ItemFile } from "./types.ts";

export interface SlotRoom {
  /** False when the project has no permanent slots for this worker and tool: no slot check. */
  applies: boolean;
  /** Idle slots before subtracting dispatched items that have not recorded a worktree. */
  idle: number;
  /** The path of the first idle slot of the tool, when the report names one. */
  first?: string;
  /** Why the slot report could not be read; the worker then takes no build of the project. */
  error?: string;
}

/** One configured worker as this tick sees it. */
export interface WorkerView {
  worker: DispatchWorker;
  /** Null when the worker did not answer the probe; it gets nothing new in this tick. */
  probe: WorkerProbe | null;
  /** True once T3 Code on the worker failed to answer in this tick. */
  t3Down?: boolean;
}

export type T3Answer = "known" | "unknown" | "unreachable";

/** Whose slot report: an item's, or a hunt's, which also counts a slot an interrupted firing
 * left dirty or unintegrated (each firing resets its slot), never one a board item records. */
export type SlotPurpose = "item" | "hunt";

export interface PlanContext {
  /** Must carry a `dispatch` section. */
  config: LoopsConfig;
  /** The items in items/. */
  items: ItemFile[];
  /** Every known item, for dependency resolution. */
  universe: Map<string, ItemFile>;
  state: DispatchState;
  control: DispatchControl;
  now: Date;
  /** Time of the newest commit touching the item's file that starts a quiet period, or null. */
  lastCommitAt(path: string): Date | null;
  /** The configured workers in configuration order. */
  workers: WorkerView[];
  /** Whether T3 Code on the worker knows the project; asked only for T3 starts. */
  t3Project(worker: string, project: string): T3Answer;
  /** The worker's slot report for a project and slot tool; asked only for builds. */
  slotRoom(worker: string, project: string, tool: string, purpose: SlotPurpose): SlotRoom;
  /** Whether a merge's checkout is a Git work tree on the worker (null: no answer). */
  checkout(worker: string, path: string): boolean | null;
  /** Open stopped asks in the outbox. */
  stoppedAsks: number;
  /** The project's hunt state file, or null when its hunt was never set up. Throws on a
   * malformed file. Asked only for projects with a `hunt` block. */
  huntState(project: string): HuntState | null;
  /** The head commit of the project's integration branch on its remote, or null when it
   * cannot be read. Asked only when a hunt is backing off. */
  integrationHead(project: string): string | null;
}

export type Eligibility = { kind: DispatchKind } | { skip: string };

const KIND_RANK: Record<string, number> = { verify: 0, merge: 1, hunt: 2, "build:spec-filed": 3, "build:idea": 4 };

/** The slot tool and claim assignee of an executor: the configured lane, or "codex". */
export function executorLane(executor: DispatchExecutor): string {
  return executor.type === "codex-cli" ? "codex" : executor.lane;
}

/** The item kinds whose executor uses `lane` as its slot tool: a hunt on that lane would
 * share their permanent slots. */
function laneSharers(dispatch: NonNullable<LoopsConfig["dispatch"]>, lane: string): string[] {
  return (Object.entries(dispatch.executors) as [string, DispatchExecutor][]).filter(([, executor]) => executorLane(executor) === lane).map(([kind]) => kind);
}

/** The directory a merge runs in: the recorded worktree, else the project's primary checkout
 * on the recorded host. */
export function mergeCheckout(item: ItemFile, config: LoopsConfig): string {
  return item.execution?.worktree ?? config.projects[item.project]!.repo!;
}

/** For a blocked item: the revival the revival step makes, or why it leaves the item
 * blocked. An excluded or paused project, or a paused dispatch, keeps its items as they are. */
export function blockedRevival(item: ItemFile, ctx: Pick<PlanContext, "config" | "control" | "now">): Revival {
  const dispatch = ctx.config.dispatch!;
  if (dispatch.excludeProjects.includes(item.project)) return { action: "wait", reason: "blocked (project excluded)" };
  if (ctx.control.pausedProjects.includes(item.project)) return { action: "wait", reason: "blocked (project paused)" };
  if (ctx.control.paused) return { action: "wait", reason: "blocked (central dispatch paused)" };
  return revivalOf(item, ctx.now);
}

/** Item-level conditions: the kind, or why the item is never started as it is now. */
export function eligibility(item: ItemFile, ctx: PlanContext): Eligibility {
  const dispatch = ctx.config.dispatch!;
  const laneNames = new Set([...dispatch.lanes.map((lane) => lane.name), "codex"]);
  if (ctx.state.entries.some((entry) => entry.slug === item.slug)) return { skip: "already dispatched" };
  const snoozed = snoozeProblem(item, ctx.now);
  if (snoozed) return { skip: snoozed };
  if (item.state === "in-progress") return { skip: "in-progress" };
  // A blocked item is never claimed directly: the revival step of a tick revives it first.
  if (item.state === "blocked") {
    const revival = blockedRevival(item, ctx);
    return { skip: revival.action === "revive" ? `blocked; revived to ${revival.to} at the next tick` : revival.reason };
  }
  if (item.nextActor !== "agent") return { skip: `next-actor ${item.nextActor || "missing"}` };

  let kind: DispatchKind;
  if (item.state === "merged") kind = "verify";
  else if (item.state === "implemented") kind = "merge";
  else if (item.state === "idea" || item.state === "spec-filed") {
    if (item.autonomy !== "auto") return { skip: "supervised, not yet implemented" };
    if (item.assignee !== "-" && !laneNames.has(item.assignee)) return { skip: `assignee ${item.assignee} is not a lane` };
    kind = "build";
  } else return { skip: `state ${item.state} is not dispatched` };

  if (!ctx.config.projects[item.project]?.repo) return { skip: "project has no repo in loops.json" };
  if (dispatch.excludeProjects.includes(item.project)) return { skip: "project excluded" };
  if (ctx.control.pausedProjects.includes(item.project)) return { skip: "project paused" };
  const readiness = resolveReadiness(item, ctx.universe);
  const open = readiness.deps.find((dep) => dep.status !== "satisfied");
  if (open) return { skip: `dependency ${open.target} ${open.status}` };
  return { kind };
}

export interface PlanRow {
  /** The board item; absent on a hunt row, which claims none. */
  item?: ItemFile;
  /** The item's slug, or `hunt:<project>` for a hunt. */
  slug: string;
  project: string;
  kind?: DispatchKind;
  /** The worker a start would use. */
  worker?: string;
  executor?: DispatchExecutor;
  /** The slot tool and assignee a start would use. */
  lane?: string;
  /** For a hunt start, the permanent slot it is given. */
  checkout?: string;
  start: boolean;
  /** Why the item does not start; empty when it starts. */
  reason: string;
  /** For a start, why each other worker was passed over. */
  passed?: string[];
}

export interface Plan {
  rows: PlanRow[];
  /** Items with no kind and hunts that are never started as they are now, with their reason. */
  ineligible: PlanRow[];
}

function rank(priorityProjects: string[], project: string): number {
  const index = priorityProjects.indexOf(project);
  return index === -1 ? priorityProjects.length : index;
}

interface Simulated {
  worker: string;
  project: string;
  lane: string;
  /** True until the dispatched item records a worktree that occupies a slot. */
  pendingSlot: boolean;
}

/** Entries that hold a worker slot: every entry with a worker, `starting` ones included.
 * Legacy entries hold none; they are counted separately. */
export function workerEntries(state: DispatchState, host: string): DispatchEntry[] {
  return state.entries.filter((entry) => entry.worker === host);
}

/** Why `view` cannot take this start, or null when it can. Cheap checks only; T3 and slot
 * checks follow for the worker chosen. */
function cheapProblem(view: WorkerView, project: string, kind: DispatchKind, executor: DispatchExecutor, used: number, ctx: PlanContext): string | null {
  const { worker, probe } = view;
  if (!worker.kinds.includes(kind)) return `takes no ${kind}`;
  if (!probe) return "unreachable";
  const until = ctx.state.cooldowns[worker.host];
  if (until && Date.parse(until) > ctx.now.getTime()) return `cooling down until ${until}`;
  if (used >= worker.slots) return `no free slot (${used} of ${worker.slots})`;
  if (!probe.repos.has(project)) return `no ${project} repo`;
  if (executor.type === "claude-cli" && !(probe.launcher && probe.claude)) return "claude-cli not ready (check the launcher and Claude login)";
  if (executor.type === "codex-cli" && !(probe.launcher && probe.codex)) return `codex-cli not ready (${probe.launcher ? "codex does not answer" : "no job launcher"})`;
  if (executor.type === "t3" && view.t3Down) return "t3 not ready";
  return null;
}

/** One ordered candidate: a board item, or a project's scheduled hunt. */
interface Candidate {
  item?: ItemFile;
  slug: string;
  project: string;
  kind: DispatchKind;
  executor: DispatchExecutor;
  /** The ordering key within a project: the kind, a build split by its state. */
  rankKey: string;
  updated: string;
  /** Why a hunt is not due yet; checked after the pause, like an item's quiet period. */
  wait?: string;
}

/** When a hunt with this state is next due, or null when it is due now. The interval grows
 * after empty firings; new commits on the integration branch reset it, and the branch head
 * is read only when the grown interval is what keeps the hunt waiting. */
function huntWait(project: string, block: HuntConfig, state: HuntState, ctx: PlanContext): string | null {
  const lastStart = Date.parse(ctx.state.hunts?.[project]?.lastStartAt ?? "");
  if (Number.isNaN(lastStart)) return null;
  const waitedMs = ctx.now.getTime() - lastStart;
  let hours = huntIntervalHours(block, state.emptyStreak, false);
  let note = "";
  if (waitedMs < hours * 3_600_000 && hours > block.everyHours && state.lastFiring) {
    const head = ctx.integrationHead(project);
    if (head === null) note = "; the integration branch head could not be read";
    else if (head !== state.lastFiring.commit) hours = huntIntervalHours(block, state.emptyStreak, true);
  }
  if (waitedMs >= hours * 3_600_000) return null;
  const until = new Date(lastStart + hours * 3_600_000).toISOString();
  if (hours > block.everyHours) return `backing off until ${until} (every ${hours}h after ${state.emptyStreak} empty firings in a row${note})`;
  return `not due until ${until} (every ${hours}h)`;
}

/** The hunt candidates: one per project with a `hunt` block that may start now or later,
 * and the reasons the others never start as they are. */
function huntCandidates(ctx: PlanContext): { eligible: Candidate[]; ineligible: PlanRow[] } {
  const dispatch = ctx.config.dispatch!;
  const eligible: Candidate[] = [];
  const ineligible: PlanRow[] = [];
  if (ctx.config.huntError) {
    ineligible.push({ slug: "hunt", project: "-", kind: "hunt", start: false, reason: `hunt section refused: ${ctx.config.huntError}` });
  }
  for (const [project, block] of Object.entries(ctx.config.hunt ?? {})) {
    const slug = huntSlug(project);
    const skip = (reason: string) => ineligible.push({ slug, project, kind: "hunt", lane: block.lane, start: false, reason });
    if (!block.enabled) {
      skip("enabled: false");
      continue;
    }
    if (!ctx.config.projects[project]?.repo) {
      skip("project has no repo in loops.json");
      continue;
    }
    if (dispatch.excludeProjects.includes(project)) {
      skip("project excluded");
      continue;
    }
    if (ctx.control.pausedProjects.includes(project)) {
      skip("project paused");
      continue;
    }
    const running = ctx.state.entries.find((entry) => entry.slug === slug);
    if (running) {
      skip(`a hunt is already running (dispatch ${running.token})`);
      continue;
    }
    if (!dispatch.lanes.some((lane) => lane.name === block.lane)) {
      skip(`lane ${block.lane} is not a configured dispatch lane`);
      continue;
    }
    // The hunt's permanent slots are its own only when no item kind runs on its lane; with
    // one hunt per project at a time, its slot is then never wanted by anything else.
    const sharing = laneSharers(dispatch, block.lane);
    if (sharing.length) {
      skip(`lane ${block.lane} is shared with ${sharing.join(", ")}; a hunt needs a lane of its own`);
      continue;
    }
    let state: HuntState | null;
    try {
      state = ctx.huntState(project);
    } catch (error) {
      skip(`hunt state unreadable: ${(error as Error).message}`);
      continue;
    }
    if (!state) {
      skip(`hunt not set up (no hunt/${project}.json)`);
      continue;
    }
    const candidate: Candidate = { slug, project, kind: "hunt", executor: { type: dispatch.huntExecutor ?? "t3", lane: block.lane }, rankKey: "hunt", updated: "" };
    const wait = huntWait(project, block, state, ctx);
    if (wait) candidate.wait = wait;
    eligible.push(candidate);
  }
  return { eligible, ineligible };
}

/** The ordered candidates with, for each, whether a tick would start it now and where.
 * Starts are simulated in order, so a later row sees the slots used by the rows before it. */
export function planDispatch(ctx: PlanContext): Plan {
  const dispatch = ctx.config.dispatch!;
  const eligible: Candidate[] = [];
  const ineligible: PlanRow[] = [];
  for (const item of ctx.items) {
    const result = eligibility(item, ctx);
    if ("kind" in result) {
      const rankKey = result.kind === "build" ? `build:${item.state}` : result.kind;
      const executor = dispatch.executors[result.kind as Exclude<DispatchKind, "hunt">];
      eligible.push({ item, slug: item.slug, project: item.project, kind: result.kind, executor, rankKey, updated: item.updated });
    } else ineligible.push({ item, slug: item.slug, project: item.project, start: false, reason: result.skip });
  }
  const hunts = huntCandidates(ctx);
  eligible.push(...hunts.eligible);
  ineligible.push(...hunts.ineligible);
  eligible.sort(
    (a, b) =>
      rank(ctx.config.priorityProjects, a.project) - rank(ctx.config.priorityProjects, b.project) ||
      KIND_RANK[a.rankKey]! - KIND_RANK[b.rankKey]! ||
      a.updated.localeCompare(b.updated) ||
      a.slug.localeCompare(b.slug),
  );

  const byslug = new Map(ctx.items.map((item) => [item.slug, item]));
  // A hunt entry has no item, so it always counts as pending: its thread claims a lane slot
  // that a clean checkout would still report as idle.
  const sim: Simulated[] = ctx.state.entries.flatMap((entry) => {
    if (entry.worker === undefined) return [];
    const current = byslug.get(entry.slug);
    const occupies = current !== undefined && OCCUPYING_STATES.has(current.state) && current.execution?.worktree !== undefined;
    return [{ worker: entry.worker, project: entry.project, lane: entry.lane, pendingSlot: !occupies }];
  });
  const t3Cache = new Map<string, T3Answer>();
  const slotCache = new Map<string, SlotRoom>();
  const quietMs = dispatch.quietHours * 3_600_000;

  const t3Answer = (view: WorkerView, project: string): T3Answer => {
    const key = `${view.worker.host}\u0000${project}`;
    let answer = t3Cache.get(key);
    if (!answer) {
      answer = ctx.t3Project(view.worker.host, project);
      t3Cache.set(key, answer);
      if (answer === "unreachable") view.t3Down = true;
    }
    return answer;
  };
  const slotAnswer = (host: string, project: string, tool: string, purpose: SlotPurpose): SlotRoom => {
    const key = `${host}\u0000${project}\u0000${tool}\u0000${purpose}`;
    let room = slotCache.get(key);
    if (!room) {
      room = ctx.slotRoom(host, project, tool, purpose);
      slotCache.set(key, room);
    }
    return room;
  };

  const rows: PlanRow[] = eligible.map(({ item, slug, project, kind, executor, wait }) => {
    const lane = executorLane(executor);
    const skip = (reason: string): PlanRow => ({ item, slug, project, kind, executor, lane, start: false, reason });
    if (ctx.control.paused) return skip(`central dispatch paused${ctx.control.note ? `: ${ctx.control.note}` : ""}`);
    if (wait) return skip(wait);
    if (item && quietMs > 0) {
      const last = ctx.lastCommitAt(item.path);
      if (last && ctx.now.getTime() - last.getTime() < quietMs) return skip(`quiet period (last commit ${last.toISOString()})`);
    }
    if (dispatch.ownerBackpressure !== undefined && kind !== "verify" && ctx.stoppedAsks > dispatch.ownerBackpressure) {
      return skip(`owner backpressure (${ctx.stoppedAsks} open stopped asks > ${dispatch.ownerBackpressure})`);
    }

    // A merge runs in the checkout it merges (the recorded worktree, else the project's
    // primary checkout there), so only the host that holds it can take it.
    const checkoutHost = kind === "merge" ? item!.execution?.host : undefined;
    if (kind === "merge") {
      if (!checkoutHost) return skip("no recorded checkout host (execution.host) to merge on");
      const holder = ctx.workers.find((view) => view.worker.host === checkoutHost && view.worker.kinds.includes("merge"));
      if (!holder) return skip(`checkout on ${checkoutHost}, not a merge worker`);
    }

    const problems: string[] = [];
    const candidates: { view: WorkerView; free: number; order: number }[] = [];
    ctx.workers.forEach((view, order) => {
      const host = view.worker.host;
      if (checkoutHost !== undefined && host !== checkoutHost) {
        problems.push(`${host}: not the checkout host (${checkoutHost})`);
        return;
      }
      const used = sim.filter((s) => s.worker === host).length;
      const problem = cheapProblem(view, project, kind, executor, used, ctx);
      if (problem) problems.push(`${host}: ${problem}`);
      else candidates.push({ view, free: view.worker.slots - used, order });
    });
    candidates.sort((a, b) => b.free - a.free || a.order - b.order);

    // A build and a hunt each take a permanent slot of their lane in the project; a hunt runs
    // only where its lane has such slots.
    const needsSlot = kind === "build" || kind === "hunt";
    // Every candidate is checked, also after one is chosen, so a start row names each other
    // worker's actual reason, not only its rank.
    const readiness = (view: WorkerView): string | null => {
      const host = view.worker.host;
      if (executor.type === "t3") {
        if (view.t3Down) return "t3 not ready";
        const t3 = t3Answer(view, project);
        if (t3 === "unreachable") return "t3 not ready";
        if (t3 === "unknown") return `T3 Code does not know ${project}`;
      }
      if (kind === "merge") {
        const path = mergeCheckout(item!, ctx.config);
        const found = ctx.checkout(host, path);
        if (found !== true) return found === null ? "checkout check got no answer" : `no checkout at ${path}`;
      }
      if (needsSlot) {
        const room = slotAnswer(host, project, lane, kind === "hunt" ? "hunt" : "item");
        if (room.error) return `slot report failed (${room.error})`;
        if (kind === "hunt" && !room.applies) return `no permanent ${lane} slots for ${project}`;
        const pending = sim.filter((s) => s.worker === host && s.project === project && s.lane === lane && s.pendingSlot).length;
        if (room.applies && room.idle - pending <= 0) return `no idle ${lane} slot`;
        // A hunt is bound to a concrete slot; its lane is its own and one hunt per project
        // runs at a time, so the first idle slot of the lane is free for it.
        if (kind === "hunt" && !room.first) return `the slot report names no idle ${lane} slot (update DCL on the worker)`;
      }
      return null;
    };
    let chosen: PlanRow | null = null;
    for (const { view } of candidates) {
      const host = view.worker.host;
      const problem = readiness(view);
      if (problem) problems.push(`${host}: ${problem}`);
      else if (chosen) problems.push(`${host}: ready, ranked after ${chosen.worker} (fewer free slots or later in configuration)`);
      else {
        chosen = { item, slug, project, kind, executor, worker: host, lane, start: true, reason: "", passed: problems };
        if (kind === "hunt") chosen.checkout = slotAnswer(host, project, lane, "hunt").first!;
      }
    }
    if (chosen) {
      sim.push({ worker: chosen.worker!, project, lane, pendingSlot: needsSlot });
      return chosen;
    }
    return skip(problems.length ? `no worker: ${problems.join("; ")}` : "no worker configured");
  });
  return { rows, ineligible };
}

export type ThreadObservation =
  | { kind: "thread"; thread: ThreadInfo }
  /** Phase "starting": a thread of the project whose title carries the claim tag. */
  | { kind: "found-by-token"; thread: ThreadInfo }
  /** Phase "starting": T3 Code answered and no thread carries the tag. */
  | { kind: "none" }
  | { kind: "unknown-thread" }
  | { kind: "unreachable" };

export type ItemObservation = { location: "items"; item: ItemFile; text: string } | { location: "elsewhere" };

export interface ObserveInput {
  entry: DispatchEntry;
  item: ItemObservation;
  thread: ThreadObservation;
  /** The configured permission mode. */
  mode: string;
  /** Now, for the snooze check before a thread gets its work. */
  now: Date;
}

export type ObserveDecision =
  | { action: "keep"; note: string }
  | { action: "adopt"; threadId: string }
  | { action: "send-work" }
  | { action: "mode-mismatch"; found: string }
  | { action: "release"; reason: string }
  /** `result` names how the run ended where the item's state alone does not tell it. */
  | { action: "drop"; reason: string; result?: RunResult }
  | { action: "resume" }
  | { action: "park"; reason: string }
  | { action: "unreachable" };

/** Why the item is no longer this entry's to act on, or null while the claim is active:
 * still on the active board, in the claimed state, the agent's turn, and with this claim
 * the newest dispatch token on its log. */
function claimEnded(entry: DispatchEntry, item: ItemObservation): string | null {
  if (item.location !== "items") return "item left the active board";
  if (activeClaimToken(item.text) !== entry.token) return "the claim is no longer active on the item";
  if (item.item.state !== entry.claimState) return `item moved to ${item.item.state}`;
  if (item.item.nextActor === "owner") return "item waits for the owner";
  return null;
}

/** True while the fields park would overwrite still hold what the claim left there. */
function unchangedSinceClaim(entry: DispatchEntry, item: ItemObservation): boolean {
  if (item.location !== "items") return false;
  const claimed = entry.claimed;
  return (
    (item.item.awaiting ?? null) === (claimed.awaiting ?? null) &&
    item.item.nextStep === (claimed.nextStep ?? item.item.nextStep) &&
    item.item.nextActor === (claimed.nextActor ?? item.item.nextActor)
  );
}

function endedOnPurpose(entry: DispatchEntry, item: ItemObservation): boolean {
  if (item.location !== "items") return false;
  return tokenLogLines(item.text, entry.token).some((line) => !line.includes(CLAIM_LINE_MARKER));
}

function parkOrDrop(entry: DispatchEntry, item: ItemObservation, reason: string): ObserveDecision {
  if (!unchangedSinceClaim(entry, item)) return { action: "drop", reason: "the item changed since the claim; left as it is", result: "interrupted" };
  return { action: "park", reason };
}

/** The reason a legacy entry is parked where it would otherwise get work or a continue. */
export const LEGACY_PARK_REASON = "it runs on the control host, where dispatch no longer sends work or a continue";

/** Entries made before workers existed run on the control host, which does no agent work
 * unless a worker entry allows it: they are observed, and parked where they would get more. */
function observeOnly(entry: DispatchEntry, item: ItemObservation, decision: ObserveDecision): ObserveDecision {
  if (entry.worker !== undefined) return decision;
  if (decision.action === "send-work" || decision.action === "resume") return parkOrDrop(entry, item, LEGACY_PARK_REASON);
  return decision;
}

/** What observing one dispatched T3 thread leads to (the observe table). */
export function decideObservation(input: ObserveInput): ObserveDecision {
  return observeOnly(input.entry, input.item, decideThread(input));
}

function decideThread(input: ObserveInput): ObserveDecision {
  const { entry, item, thread, mode } = input;
  // The entry keeps its claim and its place; the tick starts nothing after this answer.
  if (thread.kind === "unreachable") return { action: "unreachable" };

  // A started thread that already wrote a line under its token got its work (the send
  // succeeded but its phase was never saved), so it is observed like a running one and
  // never receives the work a second time.
  const workDelivered = entry.phase === "started" && endedOnPurpose(entry, item);
  if ((entry.phase === "starting" || entry.phase === "started") && !workDelivered) {
    if (entry.phase === "starting" && thread.kind === "found-by-token") return { action: "adopt", threadId: thread.thread.threadId };
    if (thread.kind === "none" || thread.kind === "unknown-thread") return { action: "release", reason: "the thread was never started" };
    const ended = claimEnded(entry, item);
    if (ended) return { action: "release", reason: `${ended} before the thread got its work` };
    const problem = item.location === "items" ? snoozeProblem(item.item, input.now) : null;
    if (problem) return { action: "release", reason: `the item may not be dispatched (${problem}); the thread did not get its work` };
    if (thread.thread.runtimeMode !== mode) return { action: "mode-mismatch", found: thread.thread.runtimeMode };
    return { action: "send-work" };
  }

  const ended = claimEnded(entry, item);
  if (thread.kind === "unknown-thread" || thread.kind === "none") {
    if (ended) return { action: "drop", reason: ended };
    if (endedOnPurpose(entry, item)) return { action: "drop", reason: "the thread ended on purpose" };
    return parkOrDrop(entry, item, "T3 Code no longer knows the thread");
  }
  if (thread.kind !== "thread") return { action: "keep", note: "unexpected observation" };
  const status = classifyStatus(thread.thread.status);
  if (status === "running") return { action: "keep", note: "running" };
  if (status === "unknown") return { action: "keep", note: `unknown status ${thread.thread.status}` };
  if (thread.thread.pendingRequestCount > 0) return { action: "keep", note: "waiting for the owner" };
  if (ended) return { action: "drop", reason: ended };
  if (endedOnPurpose(entry, item)) return { action: "drop", reason: "the thread ended on purpose" };
  if (entry.resumes >= 1 || entry.sendFailures >= 2) {
    return parkOrDrop(entry, item, entry.resumes >= 1 ? "it stopped again after one continue" : "two continue messages could not be sent");
  }
  if (thread.thread.runtimeMode !== mode) return { action: "mode-mismatch", found: thread.thread.runtimeMode };
  return { action: "resume" };
}

export interface HuntObserveInput {
  entry: DispatchEntry;
  thread: ThreadObservation;
  /** The configured permission mode. */
  mode: string;
  /** Why the hunt may not start now (see `huntStartProblem`), or absent when it may. Checked
   * only before the work is sent; an entry that may have had it is observed regardless. */
  unauthorized?: string | null;
  /** True only in the tick that started the thread, right after it chose the slot: the
   * only time a hunt's work may go out. */
  startedThisTick?: boolean;
}

/** Why a dispatched hunt that has not had its work yet must not get it now: the current
 * configuration and controls no longer allow its start. Null when they do. */
export function huntStartProblem(entry: DispatchEntry, config: LoopsConfig, control: DispatchControl): string | null {
  const dispatch = config.dispatch;
  if (!dispatch) return "central dispatch is off";
  if (config.huntError) return `hunt section refused: ${config.huntError}`;
  const block = config.hunt?.[entry.project];
  if (!block) return "the project has no hunt block";
  if (!block.enabled) return "hunt disabled (enabled: false)";
  if (control.paused) return "central dispatch paused";
  if (control.pausedProjects.includes(entry.project)) return "project paused";
  if (dispatch.excludeProjects.includes(entry.project)) return "project excluded";
  const worker = dispatch.workers.find((w) => w.host === entry.worker);
  if (!worker?.kinds.includes("hunt")) return `worker ${entry.worker ?? "-"} no longer takes hunts`;
  if (!dispatch.lanes.some((lane) => lane.name === entry.lane)) return `lane ${entry.lane} is no longer configured`;
  if ((dispatch.huntExecutor ?? "t3") !== (entry.executor ?? "t3")) return "the hunt executor changed";
  if (block.lane !== entry.lane) return `the hunt now runs on lane ${block.lane}, not ${entry.lane}`;
  const sharing = laneSharers(dispatch, entry.lane);
  if (sharing.length) return `lane ${entry.lane} is shared with ${sharing.join(", ")}; a hunt needs a lane of its own`;
  const route = routeFor(worker, dispatch);
  const stored = entry.route;
  const fields = ["host", "ssh", "shell", "t3Bin", "codexBin", "claudeBin", "dclHome"] as const;
  if (!stored || fields.some((field) => route[field] !== stored[field])) {
    return `worker ${worker.host} is now reached another way than when the thread was started`;
  }
  const repo = config.projects[entry.project]?.repo;
  if (repo !== entry.threadProject) return `${entry.project} is now at ${repo ?? "no configured path"}, not ${entry.threadProject ?? "-"}`;
  return null;
}

/** What observing a dispatched hunt thread leads to. A hunt claims no item, so there is
 * nothing to release, park or check a claim on: an entry never started ends with the
 * worker's cooldown (`release`), a live thread is kept, and an ended one is dropped, never
 * continued. The work goes out only in the tick that started the thread, and at most once: from `sending` on it is never sent again, and a
 * thread that is not working is over, whether or not the work reached it. */
export function decideHuntObservation(input: HuntObserveInput): ObserveDecision {
  const { entry, thread, mode, unauthorized, startedThisTick } = input;
  if (thread.kind === "unreachable") return { action: "unreachable" };
  if (entry.phase === "starting" || entry.phase === "started") {
    // A later tick never delivers: the slot and the authorization were checked only when the
    // thread was started.
    if (!startedThisTick) return { action: "release", reason: "the thread did not get its work in the tick that started it" };
    if (thread.kind !== "thread") return { action: "release", reason: "the thread was never started" };
    if (unauthorized) return { action: "drop", reason: `${unauthorized}; the work was not sent`, result: "released" };
    if (thread.thread.runtimeMode !== mode) return { action: "mode-mismatch", found: thread.thread.runtimeMode };
    return { action: "send-work" };
  }
  if (thread.kind !== "thread") return { action: "drop", reason: "T3 Code no longer knows the hunt thread", result: "interrupted" };
  const status = classifyStatus(thread.thread.status);
  if (status === "running") return { action: "keep", note: "running" };
  if (status === "unknown") return { action: "keep", note: `unknown status ${thread.thread.status}` };
  if (thread.thread.pendingRequestCount > 0) return { action: "keep", note: "waiting for the owner" };
  // Only a thread that had its work confirmed and stopped normally completed its firing.
  const normal = thread.thread.status === "completed" || thread.thread.status === "idle";
  return { action: "drop", reason: "the hunt thread ended", result: entry.phase === "running" && normal ? "completed" : "interrupted" };
}

export interface JobObserveInput {
  entry: DispatchEntry;
  item: ItemObservation;
  job: JobObservation;
}

/** What observing one dispatched CLI job leads to: the observe table, with the launcher's
 * status file in place of the thread. Alive is running; exited or a dead supervisor is
 * stopped. A stopped job resumes once, and only with a session id to resume. */
export function decideJobObservation(input: JobObserveInput): ObserveDecision {
  const { entry, item, job } = input;
  if (job.kind === "unreachable") return { action: "unreachable" };
  if (entry.phase === "starting") {
    if (job.kind === "job") return { action: "adopt", threadId: entry.token };
    return { action: "release", reason: "the job was never started" };
  }
  const ended = claimEnded(entry, item);
  if (job.kind === "none") {
    if (ended) return { action: "drop", reason: ended };
    if (endedOnPurpose(entry, item)) return { action: "drop", reason: "the job ended on purpose" };
    return parkOrDrop(entry, item, "the job's status file on its worker is gone");
  }
  if (job.job.alive) return { action: "keep", note: "running" };
  if (ended) return { action: "drop", reason: ended };
  if (endedOnPurpose(entry, item)) return { action: "drop", reason: "the job ended on purpose" };
  if (!job.job.sessionId) {
    // Keep Claude output in its private log, including errors before the session starts.
    const why = (entry.executor !== "claude-cli" && job.job.logTail) || `exit ${job.job.exitCode ?? "unknown"}`;
    return parkOrDrop(entry, item, `the ${entry.executor === "claude-cli" ? "Claude" : "Codex"} job stopped before it reported a session (${why})`);
  }
  // The worker counts resumes too: a resume whose reply was lost still used the one allowed.
  const resumes = Math.max(entry.resumes, job.job.resumes);
  if (resumes >= 1 || entry.sendFailures >= 2) {
    return parkOrDrop(entry, item, resumes >= 1 ? "it stopped again after one continue" : "two resumes could not be started");
  }
  return { action: "resume" };
}
