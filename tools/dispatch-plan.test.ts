import { describe, expect, test } from "bun:test";
import type { LoopsConfig } from "./config.ts";
import { validateDispatchConfig } from "./dispatch-config.ts";
import {
  decideHuntObservation,
  decideJobObservation,
  decideObservation,
  eligibility,
  huntStartProblem,
  LEGACY_PARK_REASON,
  planDispatch,
  type JobObserveInput,
  type ObserveInput,
  type PlanContext,
  type WorkerView,
} from "./dispatch-plan.ts";
import { defaultControl, emptyState, huntSlug, type DispatchEntry, type DispatchState } from "./dispatch-state.ts";
import { validateHuntConfig } from "./hunt/hunt-config.ts";
import { emptyHuntState, type HuntState } from "./hunt/hunt-state.ts";
import { parseItemFileText } from "./parse.ts";
import { buildUniverse } from "./readiness.ts";
import { TEST_IDENTITIES } from "./test-identities.ts";
import type { ItemFile } from "./types.ts";

const HOST = TEST_IDENTITIES.host;
const { calendar: DAYBOOK, coordination: WORKBOARD, integration: RELAY, household: HOUSEHOLD } = TEST_IDENTITIES.projects;
const NOW = new Date("2026-11-22T12:00:00Z");

function item(slug: string, fields: Record<string, string> = {}, body = "## Log\n- 2026-11-01: Filed.\n"): ItemFile {
  const merged: Record<string, string> = {
    title: `Title of ${slug}`,
    project: HOUSEHOLD,
    state: "merged",
    assignee: "-",
    autonomy: "auto",
    "next-actor": "agent",
    "next-step": "Agent: verify.",
    updated: "2026-11-10",
    ...fields,
  };
  const yaml = Object.entries(merged)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join("\n");
  const text = `---\n${yaml}\n---\n\n${body}`;
  const parsed = parseItemFileText(`items/${slug}.md`, text);
  return Object.assign(parsed, { text });
}

function config(dispatch: Record<string, unknown> = {}, extra: Partial<LoopsConfig> = {}): LoopsConfig {
  return {
    owner: TEST_IDENTITIES.owner,
    priorityProjects: [HOUSEHOLD, DAYBOOK],
    integrationBranch: "master",
    landedAdapter: "git",
    githubTokens: {},
    trackers: {},
    projects: {
      [HOUSEHOLD]: { repo: "/work/household-app" },
      [DAYBOOK]: { repo: "/work/daybook" },
      [WORKBOARD]: { repo: "/work/workboard" },
      [RELAY]: { repo: "/work/relay" },
    },
    review: {},
    dispatch: validateDispatchConfig({
      enabled: true,
      host: HOST,
      excludeProjects: [RELAY],
      lanes: [{ name: "claude", provider: "provider-a", model: "model-a" }],
      workers: [
        { host: "worker-a", ssh: "agent@worker-a", slots: 1 },
        { host: "worker-b", ssh: "agent@worker-b", slots: 2 },
        { host: HOST, slots: 1, kinds: ["merge"] },
      ],
      executors: {
        build: { type: "t3", lane: "claude" },
        verify: { type: "codex-cli", model: "model-c" },
        merge: { type: "codex-cli", model: "model-c" },
      },
      ...dispatch,
    }),
    ...extra,
  };
}

const ALL_REPOS = new Set([HOUSEHOLD, DAYBOOK, WORKBOARD, RELAY]);

function views(cfg: LoopsConfig, change: Record<string, Partial<WorkerView>> = {}): WorkerView[] {
  return cfg.dispatch!.workers.map((worker) => ({
    worker,
    probe: { repos: new Set(ALL_REPOS), launcher: true, codex: true },
    ...change[worker.host],
  }));
}

function context(items: ItemFile[], overrides: Partial<PlanContext> = {}): PlanContext {
  const cfg = overrides.config ?? config();
  return {
    config: cfg,
    workers: views(cfg),
    items,
    universe: buildUniverse(items),
    state: emptyState(),
    control: defaultControl(),
    now: NOW,
    lastCommitAt: () => new Date("2026-11-01T00:00:00Z"),
    slotRoom: () => ({ applies: false, idle: 0 }),
    checkout: () => true,
    stoppedAsks: 0,
    t3Project: () => "known",
    huntState: () => null,
    integrationHead: () => null,
    ...overrides,
  };
}

function entry(slug: string, fields: Partial<DispatchEntry> = {}): DispatchEntry {
  return {
    slug,
    project: HOUSEHOLD,
    kind: "verify",
    lane: "claude",
    token: "d-00000001",
    worker: "worker-a",
    executor: "t3",
    phase: "running",
    title: `Title of ${slug} [d-00000001]`,
    threadId: "mcp:thread-1",
    claimedAt: "2026-11-22T10:00:00Z",
    claimState: "merged",
    replaced: { assignee: "-", executionHost: null },
    wrote: { assignee: "claude", executionHost: HOST },
    claimed: { nextActor: "agent", awaiting: null, nextStep: "Agent: verify." },
    startAttempted: true,
    resumes: 0,
    sendFailures: 0,
    ...fields,
  };
}

function summary(plan: ReturnType<typeof planDispatch>) {
  return plan.rows.map((row) => [row.slug, row.kind ?? "-", row.worker ?? "-", row.start ? "start" : row.reason]);
}

describe("eligibility", () => {
  test("recognizes the three kinds", () => {
    const ctx = context([]);
    expect(eligibility(item("a"), ctx)).toEqual({ kind: "verify" });
    expect(eligibility(item("b", { state: "implemented", autonomy: "supervised" }), ctx)).toEqual({ kind: "merge" });
    expect(eligibility(item("c", { state: "spec-filed" }), ctx)).toEqual({ kind: "build" });
    expect(eligibility(item("d", { state: "idea", assignee: "codex" }), ctx)).toEqual({ kind: "build" });
  });

  test.each([
    ["in-progress", { state: "in-progress" }, "in-progress"],
    ["blocked", { state: "blocked", "next-actor": "owner", awaiting: "unblock" }, "blocked"],
    ["owner's turn", { "next-actor": "owner", awaiting: "accept" }, "next-actor owner"],
    ["supervised build", { state: "idea", autonomy: "supervised" }, "supervised, not yet implemented"],
    ["build assigned to a non-lane", { state: "idea", assignee: `${HOST}-claude-1` }, "assignee"],
    ["tested", { state: "tested" }, "state tested is not dispatched"],
    ["excluded project", { project: RELAY }, "project excluded"],
    ["unknown project", { project: "nowhere" }, "no repo in loops.json"],
  ])("skips %s", (_name, fields, reason) => {
    const result = eligibility(item("x", fields), context([]));
    expect("skip" in result && result.skip).toContain(reason);
  });

  test("skips an item that carries snoozed-from without being blocked", () => {
    expect(eligibility(item("x", { "snoozed-from": "merged" }), context([]))).toEqual({ skip: "snoozed-from belongs only on a blocked item (state is merged)" });
  });

  test("revives an expired block of a project without a configured checkout", () => {
    const cfg = config();
    delete (cfg.projects as Record<string, unknown>)[HOUSEHOLD];
    const expired = item("x", { state: "blocked", "next-actor": "owner", awaiting: "unblock", "snoozed-from": "merged" });
    expect(eligibility(expired, context([], { config: cfg }))).toEqual({ skip: "blocked; revived to merged at the next tick" });
  });

  test("skips an item whose snooze has not ended, whatever its state", () => {
    const held = item("held", { "snoozed-until": "2026-11-29T12:00:00.000Z" });
    expect(eligibility(held, context([]))).toEqual({ skip: "snoozed until 2026-11-29T12:00:00.000Z" });
    const parked = item("parked", { state: "blocked", "next-actor": "owner", awaiting: "unblock", "snoozed-until": "2026-11-29T12:00:00.000Z", "snoozed-from": "merged" });
    expect(eligibility(parked, context([]))).toEqual({ skip: "snoozed until 2026-11-29T12:00:00.000Z" });
  });

  test("takes a held item again once its snooze has ended", () => {
    expect(eligibility(item("held", { "snoozed-until": "2026-11-22T11:00:00.000Z" }), context([]))).toEqual({ kind: "verify" });
  });

  test("a blocked item is never claimed directly; the plan names its revival", () => {
    const ctx = context([]);
    const expired = item("expired", { state: "blocked", "next-actor": "owner", awaiting: "unblock", "snoozed-until": "2026-11-21T00:00:00.000Z", "snoozed-from": "merged" });
    expect(eligibility(expired, ctx)).toEqual({ skip: "blocked; revived to merged at the next tick" });
    const deadlines: Record<string, string>[] = [{}, { "snoozed-until": "2026-11-21T00:00:00.000Z" }];
    for (const fields of deadlines) {
      const legacy = item("legacy", { state: "blocked", "next-actor": "owner", awaiting: "unblock", updated: "2026-01-01", ...fields });
      expect(eligibility(legacy, ctx)).toEqual({ skip: "blocked (no snoozed-from: waits for the owner)" });
    }
  });

  test("skips frontmatter errors, unsatisfied dependencies, paused projects and items already dispatched", () => {
    const broken = item("broken");
    broken.frontmatterErrors = ["execution must be a mapping"];
    const dep = item("dep", { state: "in-progress" });
    const waiting = item("waiting");
    waiting.dependsOn = ["dep"];
    const ctx = context([broken, dep, waiting], {
      control: { paused: false, pausedProjects: [DAYBOOK], note: "" },
      state: { ...emptyState(), entries: [entry("taken")] },
    });
    const reason = (i: ItemFile) => {
      const r = eligibility(i, ctx);
      return "skip" in r ? r.skip : r.kind;
    };
    expect(reason(broken)).toContain("frontmatter error");
    expect(reason(waiting)).toContain("dependency dep unsatisfied");
    expect(reason(item("p", { project: DAYBOOK }))).toContain("project paused");
    expect(reason(item("taken"))).toContain("already dispatched");
  });
});

describe("planDispatch", () => {
  test("orders by project rank, kind, then least recently updated, and picks the worker with most free slots", () => {
    const items = [
      item("daybook-verify", { project: DAYBOOK }),
      item("household-idea", { state: "idea", updated: "2026-11-01" }),
      item("household-spec", { state: "spec-filed", updated: "2026-11-05" }),
      item("household-verify-new", { updated: "2026-11-12" }),
      item("household-verify-old", { updated: "2026-11-02" }),
      Object.assign(item("household-merge", { state: "implemented" }), { execution: { host: "worker-b" } }),
    ];
    const plan = planDispatch(context(items));
    expect(summary(plan)).toEqual([
      ["household-verify-old", "verify", "worker-b", "start"],
      ["household-verify-new", "verify", "worker-a", "start"],
      ["household-merge", "merge", "worker-b", "start"],
      ["household-spec", "build", "-", `no worker: worker-a: no free slot (1 of 1); worker-b: no free slot (2 of 2); ${HOST}: takes no build`],
      ["household-idea", "build", "-", `no worker: worker-a: no free slot (1 of 1); worker-b: no free slot (2 of 2); ${HOST}: takes no build`],
      ["daybook-verify", "verify", "-", `no worker: worker-a: no free slot (1 of 1); worker-b: no free slot (2 of 2); ${HOST}: takes no verify`],
    ]);
    expect(plan.rows[0]!.executor).toEqual({ type: "codex-cli", model: "model-c" });
    expect(plan.rows[0]!.lane).toBe("codex");
  });

  test("a start lists why the other workers were passed over", () => {
    const cfg = config({ workers: [{ host: "worker-a", ssh: "a@a", slots: 1 }, { host: "worker-b", ssh: "a@b", slots: 1 }] });
    const row = planDispatch(context([item("b", { state: "idea" })], { config: cfg, slotRoom: (w) => ({ applies: true, idle: w === "worker-a" ? 0 : 1 }) })).rows[0]!;
    expect(row).toMatchObject({ start: true, worker: "worker-b", passed: ["worker-a: no idle claude slot"] });
    const three = config({ workers: [{ host: "worker-a", ssh: "a@a", slots: 2 }, { host: "worker-b", ssh: "a@b", slots: 1 }, { host: "worker-c", ssh: "a@c", slots: 1, kinds: ["merge"] }] });
    const first = planDispatch(context([item("v")], { config: three })).rows[0]!;
    expect(first.passed).toEqual(["worker-c: takes no verify", "worker-b: ready, ranked after worker-a (fewer free slots or later in configuration)"]);
    // A worker ranked after the chosen one still reports its own reason when it has one.
    const later = config({ workers: [{ host: "worker-a", ssh: "a@a", slots: 2 }, { host: "worker-b", ssh: "a@b", slots: 1 }] });
    const build = planDispatch(context([item("b", { state: "idea" })], { config: later, slotRoom: (w) => ({ applies: true, idle: w === "worker-a" ? 1 : 0 }) })).rows[0]!;
    expect(build).toMatchObject({ start: true, worker: "worker-a", passed: ["worker-b: no idle claude slot"] });
  });

  test("ties go to the worker listed first; a build uses the T3 lane", () => {
    const cfg = config({
      workers: [
        { host: "worker-a", ssh: "a@a", slots: 1 },
        { host: "worker-b", ssh: "a@b", slots: 1 },
      ],
    });
    const plan = planDispatch(context([item("b", { state: "idea" }), item("v")], { config: cfg }));
    expect(plan.rows.map((row) => [row.slug, row.worker, row.executor?.type, row.lane])).toEqual([
      ["v", "worker-a", "codex-cli", "codex"],
      ["b", "worker-b", "t3", "claude"],
    ]);
  });

  test("every entry with a worker holds one of its slots, starting ones included; legacy entries hold none", () => {
    const state: DispatchState = {
      ...emptyState(),
      entries: [
        entry("x", { worker: "worker-b", phase: "starting", threadId: undefined }),
        entry("y", { worker: "worker-b", executor: "codex-cli", lane: "codex" }),
        entry("legacy-1", { worker: undefined, executor: undefined }),
        entry("legacy-2", { worker: undefined, executor: undefined }),
      ],
    };
    expect(summary(planDispatch(context([item("a"), item("b")], { state })))).toEqual([
      ["a", "verify", "worker-a", "start"],
      ["b", "verify", "-", `no worker: worker-a: no free slot (1 of 1); worker-b: no free slot (2 of 2); ${HOST}: takes no verify`],
    ]);
  });

  test("a worker is skipped for each reason, with one reason per worker", () => {
    const one = [item("a")];
    const cfg = config({ workers: [{ host: "worker-a", ssh: "a@a", slots: 1 }] });
    const reason = (overrides: Partial<PlanContext>) => planDispatch(context(one, { config: cfg, ...overrides })).rows[0]!.reason;
    const view = (change: Partial<WorkerView>) => views(cfg, { "worker-a": change });
    expect(reason({})).toBe("");
    expect(reason({ workers: view({ probe: null }) })).toBe("no worker: worker-a: unreachable");
    expect(reason({ workers: view({ probe: { repos: new Set([DAYBOOK]), launcher: true, codex: true } }) })).toBe(`no worker: worker-a: no ${HOUSEHOLD} repo`);
    expect(reason({ workers: view({ probe: { repos: ALL_REPOS, launcher: false, codex: true } }) })).toBe("no worker: worker-a: codex-cli not ready (no job launcher)");
    expect(reason({ workers: view({ probe: { repos: ALL_REPOS, launcher: true, codex: false } }) })).toBe("no worker: worker-a: codex-cli not ready (codex does not answer)");
    const cooling: DispatchState = { ...emptyState(), cooldowns: { "worker-a": "2026-11-22T13:00:00Z" } };
    expect(reason({ state: cooling })).toBe("no worker: worker-a: cooling down until 2026-11-22T13:00:00Z");
    const cooled: DispatchState = { ...emptyState(), cooldowns: { "worker-a": "2026-11-22T11:00:00Z" } };
    expect(reason({ state: cooled })).toBe("");
    expect(reason({ control: { paused: true, pausedProjects: [], note: "travel" } })).toBe("central dispatch paused: travel");
    expect(reason({ lastCommitAt: () => new Date("2026-11-22T08:00:00Z") })).toBe("quiet period (last commit 2026-11-22T08:00:00.000Z)");
  });

  test("a build needs T3 Code on the worker and an idle slot there; T3 down blocks only builds", () => {
    const cfg = config({ workers: [{ host: "worker-a", ssh: "a@a", slots: 2 }] });
    const build = [item("b", { state: "idea" })];
    const row = (overrides: Partial<PlanContext>, items = build) => planDispatch(context(items, { config: cfg, ...overrides })).rows[0]!;
    expect(row({}).start).toBe(true);
    expect(row({ t3Project: () => "unknown" }).reason).toBe(`no worker: worker-a: T3 Code does not know ${HOUSEHOLD}`);
    expect(row({ t3Project: () => "unreachable" }).reason).toBe("no worker: worker-a: t3 not ready");
    expect(row({ slotRoom: () => ({ applies: true, idle: 0 }) }).reason).toBe("no worker: worker-a: no idle claude slot");
    expect(row({ slotRoom: () => ({ applies: true, idle: 0, error: "no answer within 120s" }) }).reason).toBe("no worker: worker-a: slot report failed (no answer within 120s)");
    expect(row({ slotRoom: (_w, _p, tool) => ({ applies: true, idle: tool === "claude" ? 1 : 0 }) }).start).toBe(true);

    // A T3 failure marks the worker for the rest of the plan; a Codex verify still starts there.
    const plan = planDispatch(context([item("v"), item("b", { state: "idea" }), item("c", { state: "idea" })], { config: cfg, t3Project: () => "unreachable" }));
    expect(plan.rows.map((r) => (r.start ? "start" : r.reason))).toEqual(["start", "no worker: worker-a: t3 not ready", "no worker: worker-a: t3 not ready"]);
  });

  test("the slot check subtracts dispatched builds of the same worker, project and tool without a recorded worktree", () => {
    const cfg = config({ workers: [{ host: "worker-a", ssh: "a@a", slots: 3 }] });
    const plan = planDispatch(context([item("a", { state: "idea" }), item("b", { state: "idea" })], { config: cfg, slotRoom: () => ({ applies: true, idle: 1 }) }));
    expect(summary(plan)).toEqual([
      ["a", "build", "worker-a", "start"],
      ["b", "build", "-", "no worker: worker-a: no idle claude slot"],
    ]);
  });

  test("a merge goes only to the worker that holds its recorded checkout", () => {
    const merge = (host: string) => {
      const it = item("m", { state: "implemented" });
      it.execution = { host, worktree: `/work/household-app/.worktrees/${host}-claude-1` };
      return it;
    };
    const row = (it: ItemFile, overrides: Partial<PlanContext> = {}) => planDispatch(context([it], overrides)).rows[0]!;
    expect(row(merge(HOST))).toMatchObject({ start: true, worker: HOST });
    // No recorded worktree: the primary checkout on the recorded host, never another host.
    const primary = item("m", { state: "implemented" });
    primary.execution = { host: "worker-a" };
    expect(row(primary)).toMatchObject({ start: true, worker: "worker-a" });
    const paths: string[] = [];
    row(primary, { checkout: (_w, path) => (paths.push(path), true) });
    expect(paths).toEqual(["/work/household-app"]);
    expect(row(item("m", { state: "implemented" })).reason).toBe("no recorded checkout host (execution.host) to merge on");
    expect(row(merge(HOST), { checkout: () => false }).reason).toBe(
      `no worker: worker-a: not the checkout host (${HOST}); worker-b: not the checkout host (${HOST}); ${HOST}: no checkout at /work/household-app/.worktrees/${HOST}-claude-1`,
    );
    expect(row(merge(HOST), { checkout: () => null }).reason).toBe(`no worker: worker-a: not the checkout host (${HOST}); worker-b: not the checkout host (${HOST}); ${HOST}: checkout check got no answer`);
    expect(row(merge("worker-a"))).toMatchObject({ start: true, worker: "worker-a" });
    expect(row(merge("elsewhere")).reason).toBe("checkout on elsewhere, not a merge worker");
    const verifyOnly = config({ workers: [{ host: "worker-a", ssh: "a@a", slots: 1, kinds: ["verify"] }] });
    expect(row(merge("worker-a"), { config: verifyOnly }).reason).toBe("checkout on worker-a, not a merge worker");
    const full: DispatchState = { ...emptyState(), entries: [entry("x", { worker: HOST, executor: "codex-cli", lane: "codex" })] };
    expect(row(merge(HOST), { state: full }).reason).toBe(`no worker: worker-a: not the checkout host (${HOST}); worker-b: not the checkout host (${HOST}); ${HOST}: no free slot (1 of 1)`);
  });

  test("owner backpressure lets only verify start", () => {
    const items = [item("v"), Object.assign(item("m", { state: "implemented" }), { execution: { host: HOST } }), item("b", { state: "idea" })];
    const ctx = context(items, { config: config({ ownerBackpressure: 2 }), stoppedAsks: 3 });
    expect(summary(planDispatch(ctx)).map((row) => row[3])).toEqual(["start", "owner backpressure (3 open stopped asks > 2)", "owner backpressure (3 open stopped asks > 2)"]);
    expect(summary(planDispatch({ ...ctx, stoppedAsks: 2 })).map((row) => row[3])).toEqual(["start", "start", "start"]);
  });
});

describe("hunt candidates", () => {
  const HUNT = huntSlug(HOUSEHOLD);
  const huntConfig = (block: Record<string, unknown> = {}, dispatch: Record<string, unknown> = {}, extra: Partial<LoopsConfig> = {}): LoopsConfig =>
    config(
      {
        lanes: [
          { name: "claude", provider: "provider-a", model: "model-a" },
          { name: "hunter", provider: "provider-h", model: "model-h" },
        ],
        workers: [{ host: "worker-a", ssh: "a@a", slots: 3, kinds: ["build", "verify", "merge", "hunt"] }],
        ...dispatch,
      },
      {
        hunt: validateHuntConfig({ [HOUSEHOLD]: { enabled: true, everyHours: 5, lane: "hunter", issues: { github: "org/household-app" }, ...block } }, [HOUSEHOLD, DAYBOOK, WORKBOARD, RELAY]),
        ...extra,
      },
    );
  const huntState = (fields: Partial<HuntState> = {}): HuntState => ({ ...emptyHuntState("c-mark"), ...fields });
  const started = (hoursAgo: number): DispatchState => ({
    ...emptyState(),
    hunts: { [HOUSEHOLD]: { lastStartAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString() } },
  });
  const huntContext = (overrides: Partial<PlanContext> = {}, items: ItemFile[] = []) =>
    context(items, {
      config: huntConfig(),
      huntState: (project) => (project === HOUSEHOLD ? huntState() : null),
      slotRoom: (w: string, _p: string, tool: string) => ({ applies: true, idle: 1, first: `/work/household-app/.worktrees/${w}-${tool}-1` }),
      ...overrides,
    });
  /** The hunt row of a plan, from the candidates or the ineligible list. */
  const hunt = (ctx: PlanContext) => {
    const plan = planDispatch(ctx);
    const row = [...plan.rows, ...plan.ineligible].find((r) => r.slug === HUNT);
    return row && { kind: row.kind, lane: row.lane, worker: row.worker ?? "-", start: row.start, reason: row.reason, item: row.item };
  };

  test("a never started hunt is due and starts on its lane with no item", () => {
    expect(hunt(huntContext())).toEqual({ kind: "hunt", lane: "hunter", worker: "worker-a", start: true, reason: "", item: undefined });
    expect(planDispatch(huntContext()).rows[0]!.executor).toEqual({ type: "t3", lane: "hunter" });
    // The start names the concrete slot it reserves: the worker's first idle slot of the lane.
    expect(planDispatch(huntContext()).rows[0]!.checkout).toBe("/work/household-app/.worktrees/worker-a-hunter-1");
  });

  test("not due before everyHours have passed since the last start; due after", () => {
    expect(hunt(huntContext({ state: started(2) }))).toMatchObject({ start: false, reason: "not due until 2026-11-22T15:00:00.000Z (every 5h)" });
    expect(hunt(huntContext({ state: started(5) }))).toMatchObject({ start: true });
  });

  test("backs off after empty firings, and resets when the integration branch moved", () => {
    const streak = (emptyStreak: number) => () => huntState({ emptyStreak, lastFiring: { at: "2026-11-22T00:00:00Z", commit: "c-fired" } });
    // Five empty firings in a row: 5 doubled twice is 20 hours.
    const backingOff = { huntState: streak(5), state: started(10), integrationHead: () => "c-fired" };
    expect(hunt(huntContext(backingOff))).toMatchObject({ start: false, reason: "backing off until 2026-11-22T22:00:00.000Z (every 20h after 5 empty firings in a row)" });
    expect(hunt(huntContext({ ...backingOff, state: started(20) }))).toMatchObject({ start: true });
    expect(hunt(huntContext({ ...backingOff, integrationHead: () => "c-newer" }))).toMatchObject({ start: true });
    // An unreadable head counts as unmoved, and the reason says so.
    expect(hunt(huntContext({ ...backingOff, integrationHead: () => null }))?.reason).toBe(
      "backing off until 2026-11-22T22:00:00.000Z (every 20h after 5 empty firings in a row; the integration branch head could not be read)",
    );
    // Three empty firings are still the normal interval, and the head is not asked for.
    let asked = 0;
    expect(hunt(huntContext({ huntState: streak(3), state: started(5), integrationHead: () => (asked++, "c-fired") }))).toMatchObject({ start: true });
    expect(asked).toBe(0);
  });

  test.each([
    ["enabled false", { config: huntConfig({ enabled: false }) }, "enabled: false"],
    ["no state file", { huntState: () => null }, `hunt not set up (no hunt/${HOUSEHOLD}.json)`],
    ["a malformed state file", { huntState: () => { throw new Error("hunt/x.json is not a version 1 hunt state file"); } }, "hunt state unreadable: hunt/x.json is not a version 1 hunt state file"],
    ["a project paused", { control: { paused: false, pausedProjects: [HOUSEHOLD], note: "" } }, "project paused"],
    ["an excluded project", { config: huntConfig({}, { excludeProjects: [HOUSEHOLD] }) }, "project excluded"],
    ["a lane that is not configured", { config: huntConfig({ lane: "codex" }) }, "lane codex is not a configured dispatch lane"],
    ["dispatch paused", { control: { paused: true, pausedProjects: [], note: "travel" } }, "central dispatch paused: travel"],
    ["a worker that does not list hunt", { config: huntConfig({}, { workers: [{ host: "worker-a", ssh: "a@a", slots: 3 }] }) }, "no worker: worker-a: takes no hunt"],
    ["owner backpressure", { config: huntConfig({}, { ownerBackpressure: 0 }), stoppedAsks: 1 }, "owner backpressure (1 open stopped asks > 0)"],
    ["no idle slot for the lane", { slotRoom: () => ({ applies: true, idle: 0 }) }, "no worker: worker-a: no idle hunter slot"],
    ["no permanent slots for the lane", { slotRoom: () => ({ applies: false, idle: 0 }) }, `no worker: worker-a: no permanent hunter slots for ${HOUSEHOLD}`],
    ["a lane shared with a build", { config: huntConfig({ lane: "claude" }) }, "lane claude is shared with build; a hunt needs a lane of its own"],
    [
      "a lane whose slots Codex CLI jobs use",
      { config: huntConfig({ lane: "codex" }, { lanes: [{ name: "claude", provider: "p", model: "m" }, { name: "codex", provider: "p", model: "m" }] }) },
      "lane codex is shared with verify, merge; a hunt needs a lane of its own",
    ],
    ["a slot report that names no idle slot", { slotRoom: () => ({ applies: true, idle: 1 }) }, "no worker: worker-a: the slot report names no idle hunter slot (update DCL on the worker)"],
    ["T3 Code without the project", { t3Project: () => "unknown" as const }, `no worker: worker-a: T3 Code does not know ${HOUSEHOLD}`],
  ])("skips with %s", (_name, overrides, reason) => {
    expect(hunt(huntContext(overrides as Partial<PlanContext>))).toMatchObject({ kind: "hunt", start: false, reason });
  });

  test("a hunt that has not had its work is authorized only on its current lane, route and checkout", () => {
    const cfg = huntConfig();
    const route = { host: "worker-a", ssh: "a@a", t3Bin: "t3", codexBin: "codex" };
    const pending = entry(HUNT, { kind: "hunt", phase: "started", lane: "hunter", route, threadProject: "/work/household-app", claimState: "" });
    const control = defaultControl();
    expect(huntStartProblem(pending, cfg, control)).toBeNull();
    // The hunt moved to another lane that is still configured.
    const moved = huntConfig({}, { lanes: [...cfg.dispatch!.lanes, { name: "seeker", provider: "p", model: "m" }] });
    moved.hunt![HOUSEHOLD]!.lane = "seeker";
    expect(huntStartProblem(pending, moved, control)).toBe("the hunt now runs on lane seeker, not hunter");
    // Its lane became an executor's lane.
    const shared = huntConfig({}, { executors: { build: { type: "t3", lane: "hunter" }, verify: { type: "codex-cli", model: "m" }, merge: { type: "codex-cli", model: "m" } } });
    expect(huntStartProblem(pending, shared, control)).toBe("lane hunter is shared with build; a hunt needs a lane of its own");
    // The worker is now reached another way.
    const rerouted = huntConfig({}, { workers: [{ host: "worker-a", ssh: "a@other", slots: 3, kinds: ["hunt"] }] });
    expect(huntStartProblem(pending, rerouted, control)).toBe("worker worker-a is now reached another way than when the thread was started");
    // The project's checkout moved.
    const relocated = { ...cfg, projects: { ...cfg.projects, [HOUSEHOLD]: { repo: "/srv/household-app" } } };
    expect(huntStartProblem(pending, relocated, control)).toBe(`${HOUSEHOLD} is now at /srv/household-app, not /work/household-app`);
  });

  test("the slot of a hunt start is asked for as a hunt's", () => {
    const asked: string[] = [];
    planDispatch(huntContext({ slotRoom: (w, _p, tool, purpose) => (asked.push(`${tool}:${purpose}`), { applies: true, idle: 1, first: `/x/${w}-${tool}-1` }) }));
    expect(asked).toEqual(["hunter:hunt"]);
  });

  test("one hunt per project at a time", () => {
    const running: DispatchState = { ...emptyState(), entries: [entry(HUNT, { kind: "hunt", token: "d-0000000a", claimState: "", replaced: {}, wrote: {}, claimed: {} })] };
    expect(hunt(huntContext({ state: running }))).toMatchObject({ start: false, reason: "a hunt is already running (dispatch d-0000000a)" });
  });

  test("a refused hunt section is reported once and starts nothing", () => {
    const cfg = { ...huntConfig(), hunt: undefined, huntError: "hunt.x: bad" };
    const plan = planDispatch(huntContext({ config: cfg }));
    expect(plan.rows).toEqual([]);
    expect(plan.ineligible.map((row) => [row.slug, row.kind, row.reason])).toEqual([["hunt", "hunt", "hunt section refused: hunt.x: bad"]]);
  });

  test("orders verify, merge, hunt, build within a project, and the hunt takes a worker slot", () => {
    const items = [
      item("b", { state: "idea" }),
      item("s", { state: "spec-filed" }),
      Object.assign(item("m", { state: "implemented" }), { execution: { host: "worker-a" } }),
      item("v"),
    ];
    const cfg = huntConfig({}, { workers: [{ host: "worker-a", ssh: "a@a", slots: 4, kinds: ["build", "verify", "merge", "hunt"] }] });
    expect(summary(planDispatch(huntContext({ config: cfg }, items)))).toEqual([
      ["v", "verify", "worker-a", "start"],
      ["m", "merge", "worker-a", "start"],
      [HUNT, "hunt", "worker-a", "start"],
      ["s", "build", "worker-a", "start"],
      ["b", "build", "-", "no worker: worker-a: no free slot (4 of 4)"],
    ]);
    // A running hunt holds a worker slot, never a slot of a build's lane.
    const running: DispatchState = { ...emptyState(), entries: [entry(HUNT, { kind: "hunt", lane: "hunter", claimState: "" })] };
    expect(summary(planDispatch(huntContext({ config: cfg, state: running }, [item("b", { state: "idea" })])))).toEqual([["b", "build", "worker-a", "start"]]);
  });

  test("a configuration without a hunt section plans no hunt and asks for no hunt state", () => {
    let asked = 0;
    const plan = planDispatch(context([item("v")], { huntState: () => (asked++, huntState()) }));
    expect([...plan.rows, ...plan.ineligible].some((row) => row.kind === "hunt")).toBe(false);
    expect(asked).toBe(0);
  });
});

describe("decideHuntObservation", () => {
  const thread = (status: string, fields: Record<string, unknown> = {}) => ({
    kind: "thread" as const,
    thread: { threadId: "mcp:thread-1", title: "Hunt household-app [d-00000001]", status, runtimeMode: "auto", pendingRequestCount: 0, ...fields },
  });
  const huntEntry = (fields: Partial<DispatchEntry> = {}) =>
    entry(huntSlug(HOUSEHOLD), { kind: "hunt", claimState: "", replaced: {}, wrote: {}, claimed: {}, ...fields });

  test("a thread that has not had its work yet gets none once the hunt is no longer authorized", () => {
    const startedEntry = huntEntry({ phase: "started" });
    expect(decideHuntObservation({ entry: startedEntry, thread: thread("idle"), mode: "auto", startedThisTick: true, unauthorized: "hunt disabled (enabled: false)" })).toEqual({
      action: "drop",
      reason: "hunt disabled (enabled: false); the work was not sent",
      result: "released",
    });
    // A running hunt is observed as before.
    expect(decideHuntObservation({ entry: huntEntry(), thread: thread("running"), mode: "auto", unauthorized: "central dispatch paused" }).action).toBe("keep");
  });

  test("a hunt's work goes out only in the tick that started its thread", () => {
    const later = "the thread did not get its work in the tick that started it";
    for (const phase of ["starting", "started"] as const) {
      const pending = huntEntry({ phase, threadId: phase === "started" ? "mcp:thread-1" : undefined });
      const found = phase === "starting" ? { kind: "found-by-token" as const, thread: thread("idle").thread } : thread("idle");
      expect(decideHuntObservation({ entry: pending, thread: found, mode: "auto" })).toEqual({ action: "release", reason: later });
    }
    expect(decideHuntObservation({ entry: huntEntry({ phase: "started" }), thread: thread("idle"), mode: "auto", startedThisTick: true })).toEqual({ action: "send-work" });
  });

  test("work is sent at most once: an entry that may have had it is kept while working, else dropped", () => {
    const sending = huntEntry({ phase: "sending" });
    expect(decideHuntObservation({ entry: sending, thread: thread("running"), mode: "auto" })).toEqual({ action: "keep", note: "running" });
    // Delivery of a `sending` hunt's work was never confirmed, so it did not complete.
    expect(decideHuntObservation({ entry: sending, thread: thread("idle"), mode: "auto" })).toEqual({ action: "drop", reason: "the hunt thread ended", result: "interrupted" });
    expect(decideHuntObservation({ entry: sending, thread: { kind: "unknown-thread" }, mode: "auto" }).action).toBe("drop");
  });

  test("in the tick that started it: send the work after the mode check, end an entry never started", () => {
    const startedEntry = huntEntry({ phase: "started" });
    const now = { mode: "auto", startedThisTick: true };
    expect(decideHuntObservation({ entry: startedEntry, thread: thread("idle"), ...now })).toEqual({ action: "send-work" });
    expect(decideHuntObservation({ entry: startedEntry, thread: thread("idle", { runtimeMode: "full-access" }), ...now })).toEqual({ action: "mode-mismatch", found: "full-access" });
    expect(decideHuntObservation({ entry: startedEntry, thread: { kind: "unknown-thread" }, ...now })).toEqual({ action: "release", reason: "the thread was never started" });
  });

  test("running: kept while alive, dropped once ended, never resumed or parked", () => {
    const running = huntEntry();
    expect(decideHuntObservation({ entry: running, thread: thread("running"), mode: "auto" })).toEqual({ action: "keep", note: "running" });
    expect(decideHuntObservation({ entry: running, thread: thread("completed", { pendingRequestCount: 1 }), mode: "auto" })).toEqual({ action: "keep", note: "waiting for the owner" });
    expect(decideHuntObservation({ entry: running, thread: thread("completed"), mode: "auto" })).toEqual({ action: "drop", reason: "the hunt thread ended", result: "completed" });
    expect(decideHuntObservation({ entry: running, thread: { kind: "unknown-thread" }, mode: "auto" })).toEqual({ action: "drop", reason: "T3 Code no longer knows the hunt thread", result: "interrupted" });
    expect(decideHuntObservation({ entry: running, thread: { kind: "unreachable" }, mode: "auto" }).action).toBe("unreachable");
  });
});

describe("decideObservation", () => {
  const merged = item("a", {}, "## Log\n- 2026-11-22: Claimed by central dispatch for host, lane claude (dispatch d-00000001).\n");
  const base = (overrides: Partial<ObserveInput>): ObserveInput => ({
    entry: entry("a"),
    item: { location: "items", item: merged, text: (merged as ItemFile & { text: string }).text },
    thread: { kind: "thread", thread: { threadId: "mcp:thread-1", title: "t", status: "running", runtimeMode: "auto", pendingRequestCount: 0 } },
    mode: "auto",
    now: NOW,
    ...overrides,
  });
  const stopped = { kind: "thread" as const, thread: { threadId: "mcp:thread-1", title: "t", status: "completed", runtimeMode: "auto", pendingRequestCount: 0 } };

  test("starting: adopt a thread found by token, release when T3 Code has none, keep when it does not answer", () => {
    const starting = entry("a", { phase: "starting", threadId: undefined });
    expect(decideObservation(base({ entry: starting, thread: { kind: "found-by-token", thread: stopped.thread } }))).toEqual({ action: "adopt", threadId: "mcp:thread-1" });
    expect(decideObservation(base({ entry: starting, thread: { kind: "none" } })).action).toBe("release");
    expect(decideObservation(base({ entry: starting, thread: { kind: "unreachable" } })).action).toBe("unreachable");
  });

  test("started: an item snoozed after the claim gets no work; the claim is released", () => {
    const started = entry("a", { phase: "started" });
    const snoozedText = (merged as ItemFile & { text: string }).text.replace("updated:", 'snoozed-until: "2026-11-30T00:00:00.000Z"\nupdated:');
    const snoozed = parseItemFileText("items/a.md", snoozedText);
    expect(decideObservation(base({ entry: started, item: { location: "items", item: snoozed, text: snoozedText }, now: NOW }))).toEqual({
      action: "release",
      reason: "the item may not be dispatched (snoozed until 2026-11-30T00:00:00.000Z); the thread did not get its work",
    });
  });

  test.each([
    ["a malformed snooze", "snoozed-until: soon", "snoozed-until must be"],
    ["snoozed-from on an item that is not blocked", "snoozed-from: merged", "snoozed-from belongs only on a blocked item"],
  ])("started: an item with %s gets no work while its claim is active", (_name, line, reason) => {
    const text = (merged as ItemFile & { text: string }).text.replace("updated:", `${line}\nupdated:`);
    const decision = decideObservation(base({ entry: entry("a", { phase: "started" }), item: { location: "items", item: parseItemFileText("items/a.md", text), text }, now: NOW }));
    expect(decision).toMatchObject({ action: "release", reason: expect.stringContaining(reason) });
  });

  test("started: send the work after the mode check", () => {
    const started = entry("a", { phase: "started" });
    expect(decideObservation(base({ entry: started })).action).toBe("send-work");
    expect(decideObservation(base({ entry: started, mode: "full-access" })).action).toBe("mode-mismatch");
  });

  test("started: a thread that already recorded its finish never gets the work again", () => {
    // The work send succeeded but the phase was not saved; the thread then finished.
    const started = entry("a", { phase: "started" });
    const finished = `${(merged as ItemFile & { text: string }).text}- 2026-11-22: Verified on dev (dispatch d-00000001).\n`;
    const view = { location: "items" as const, item: merged, text: finished };
    expect(decideObservation(base({ entry: started, item: view })).action).toBe("keep");
    expect(decideObservation(base({ entry: started, item: view, thread: stopped }))).toMatchObject({ action: "drop", reason: "the thread ended on purpose" });
  });

  test("running rows of the observe table", () => {
    expect(decideObservation(base({})).action).toBe("keep");
    const unknown = { kind: "thread" as const, thread: { ...stopped.thread, status: "hibernating" } };
    expect(decideObservation(base({ thread: unknown }))).toMatchObject({ action: "keep", note: "unknown status hibernating" });
    const waiting = { kind: "thread" as const, thread: { ...stopped.thread, pendingRequestCount: 1 } };
    expect(decideObservation(base({ thread: waiting }))).toMatchObject({ action: "keep", note: "waiting for the owner" });

    const movedState = item("a", { state: "tested" });
    expect(decideObservation(base({ thread: stopped, item: { location: "items", item: movedState, text: "" } })).action).toBe("drop");
    const ownerTurn = item("a", { "next-actor": "owner", awaiting: "accept" });
    expect(decideObservation(base({ thread: stopped, item: { location: "items", item: ownerTurn, text: "" } })).action).toBe("drop");
    expect(decideObservation(base({ thread: stopped, item: { location: "elsewhere" } })).action).toBe("drop");

    const withLine = `${(merged as ItemFile & { text: string }).text}- 2026-11-22: Held: dev not deployed (dispatch d-00000001).\n`;
    expect(decideObservation(base({ thread: stopped, item: { location: "items", item: merged, text: withLine } })).action).toBe("drop");
    const unrelated = `${(merged as ItemFile & { text: string }).text}- 2026-11-22: Someone else wrote here.\n`;
    expect(decideObservation(base({ thread: stopped, item: { location: "items", item: merged, text: unrelated } })).action).toBe("resume");

    expect(decideObservation(base({ thread: stopped })).action).toBe("resume");
    expect(decideObservation(base({ thread: stopped, entry: entry("a", { resumes: 1 }) })).action).toBe("park");
    expect(decideObservation(base({ thread: stopped, entry: entry("a", { sendFailures: 1 }) })).action).toBe("resume");
    expect(decideObservation(base({ thread: stopped, entry: entry("a", { sendFailures: 2 }) })).action).toBe("park");
    expect(decideObservation(base({ thread: { kind: "unknown-thread" } })).action).toBe("park");
    expect(decideObservation(base({ thread: { kind: "unknown-thread" }, item: { location: "elsewhere" } })).action).toBe("drop");
    expect(decideObservation(base({ thread: { kind: "unreachable" } })).action).toBe("unreachable");
  });

  test("work is sent and continued only under an active claim and the configured mode", () => {
    const newer = item("a", {}, "## Log\n- 2026-11-22: Claimed by central dispatch for host, lane claude (dispatch d-00000001).\n- 2026-11-22: Claimed by central dispatch for host, lane codex (dispatch d-00000002).\n");
    const newerView = { location: "items" as const, item: newer, text: (newer as ItemFile & { text: string }).text };
    expect(decideObservation(base({ entry: entry("a", { phase: "started" }), item: newerView })).action).toBe("release");
    expect(decideObservation(base({ thread: stopped, item: newerView })).action).toBe("drop");
    const otherMode = { kind: "thread" as const, thread: { ...stopped.thread, runtimeMode: "full-access" } };
    expect(decideObservation(base({ thread: otherMode })).action).toBe("mode-mismatch");
  });

  test("an item edited since the claim is left alone instead of parked", () => {
    const edited = item("a", { "next-step": "Alice: decided something else." }, "## Log\n- 2026-11-22: Claimed by central dispatch for host, lane claude (dispatch d-00000001).\n");
    const view = { location: "items" as const, item: edited, text: (edited as ItemFile & { text: string }).text };
    expect(decideObservation(base({ thread: stopped, item: view, entry: entry("a", { resumes: 1 }) }))).toMatchObject({ action: "drop" });
  });
});

describe("legacy entries", () => {
  const claimed = item("a", {}, "## Log\n- 2026-11-22: Claimed by central dispatch for host, lane claude (dispatch d-00000001).\n");
  const view = { location: "items" as const, item: claimed, text: (claimed as ItemFile & { text: string }).text };
  const legacy = (fields: Partial<DispatchEntry> = {}) => entry("a", { worker: undefined, executor: undefined, ...fields });
  const stopped = { kind: "thread" as const, thread: { threadId: "mcp:thread-1", title: "t", status: "completed", runtimeMode: "auto", pendingRequestCount: 0 } };

  test("are observed but parked wherever they would get work or a continue", () => {
    expect(decideObservation({ entry: legacy(), item: view, thread: stopped, mode: "auto", now: NOW })).toEqual({ action: "park", reason: LEGACY_PARK_REASON });
    expect(decideObservation({ entry: legacy({ phase: "started" }), item: view, thread: stopped, mode: "auto", now: NOW })).toEqual({ action: "park", reason: LEGACY_PARK_REASON });
    const running = { kind: "thread" as const, thread: { ...stopped.thread, status: "running" } };
    expect(decideObservation({ entry: legacy(), item: view, thread: running, mode: "auto", now: NOW }).action).toBe("keep");
    expect(decideObservation({ entry: legacy(), item: { location: "elsewhere" }, thread: stopped, mode: "auto", now: NOW }).action).toBe("drop");
  });
});

describe("decideJobObservation", () => {
  const claimed = item("a", {}, "## Log\n- 2026-11-22: Claimed by central dispatch for worker-a, lane codex (dispatch d-00000001).\n");
  const text = (claimed as ItemFile & { text: string }).text;
  const view = { location: "items" as const, item: claimed, text };
  const job = (fields: Record<string, unknown> = {}): JobObserveInput["job"] => ({
    kind: "job",
    job: {
      found: true,
      version: 1,
      token: "d-00000001",
      cwd: "/work/household-app",
      model: "model-c",
      codex: "codex",
      phase: "exited",
      mode: "start",
      pid: 1,
      pidStart: "x",
      sessionId: "session-1",
      exitCode: 0,
      startedAt: "2026-11-22T10:00:00Z",
      resumes: 0,
      log: "/log",
      alive: false,
      logTail: "",
      ...fields,
    } as Extract<JobObserveInput["job"], { kind: "job" }>["job"],
  });
  const codexEntry = (fields: Partial<DispatchEntry> = {}) => entry("a", { executor: "codex-cli", lane: "codex", threadId: undefined, ...fields });
  const decide = (overrides: Partial<JobObserveInput>) => decideJobObservation({ entry: codexEntry(), item: view, job: job(), ...overrides });

  test("starting: adopt a job its worker knows, release when the start never ran, keep when the worker does not answer", () => {
    const starting = codexEntry({ phase: "starting" });
    expect(decide({ entry: starting })).toEqual({ action: "adopt", threadId: "d-00000001" });
    expect(decide({ entry: starting, job: { kind: "none" } })).toEqual({ action: "release", reason: "the job was never started" });
    expect(decide({ entry: starting, job: { kind: "unreachable", detail: "x" } }).action).toBe("unreachable");
  });

  test("running: a live job is kept, a stopped one resumes once with a session, then parks", () => {
    expect(decide({ job: job({ alive: true, phase: "running" }) })).toEqual({ action: "keep", note: "running" });
    expect(decide({}).action).toBe("resume");
    expect(decide({ entry: codexEntry({ resumes: 1 }) })).toMatchObject({ action: "park", reason: "it stopped again after one continue" });
    // The resume's reply was lost: the controller never counted it, the worker did.
    expect(decide({ job: job({ resumes: 1 }) })).toMatchObject({ action: "park", reason: "it stopped again after one continue" });
    expect(decide({ entry: codexEntry({ sendFailures: 2 }) })).toMatchObject({ action: "park", reason: "two resumes could not be started" });
    expect(decide({ job: { kind: "unreachable", detail: "x" } }).action).toBe("unreachable");
  });

  test("a job that stopped before Codex reported a session parks with the reason from its log", () => {
    expect(decide({ job: job({ sessionId: undefined, exitCode: 1, logTail: "error: not logged in" }) })).toEqual({
      action: "park",
      reason: "the Codex job stopped before it reported a session (error: not logged in)",
    });
    expect(decide({ job: job({ sessionId: undefined, exitCode: 127 }) })).toMatchObject({ reason: "the Codex job stopped before it reported a session (exit 127)" });
  });

  test("Claude launch errors stay in the worker log", () => {
    const entry = { ...codexEntry(), executor: "claude-cli" as const, lane: "claude" };
    expect(decide({ entry, job: job({ sessionId: undefined, exitCode: 1, logTail: "private output" }) })).toEqual({
      action: "park",
      reason: "the Claude job stopped before it reported a session (exit 1)",
    });
  });

  test("a line under the claim token means the job ended on purpose, whatever the process state", () => {
    const finished = { ...view, text: `${text}- 2026-11-22: Verified (dispatch d-00000001).\n` };
    expect(decide({ item: finished })).toEqual({ action: "drop", reason: "the job ended on purpose" });
    expect(decide({ item: finished, job: job({ sessionId: undefined }) })).toEqual({ action: "drop", reason: "the job ended on purpose" });
    expect(decide({ item: finished, job: { kind: "none" } })).toEqual({ action: "drop", reason: "the job ended on purpose" });
    expect(decide({ item: { location: "elsewhere" } })).toMatchObject({ action: "drop" });
  });

  test("a job whose status file is gone is parked unless the item says otherwise", () => {
    expect(decide({ job: { kind: "none" } })).toMatchObject({ action: "park", reason: "the job's status file on its worker is gone" });
  });
});

describe("hunt outcomes", () => {
  const hunt = (phase: DispatchEntry["phase"]) => entry(huntSlug(HOUSEHOLD), { kind: "hunt", phase, claimState: "", replaced: {}, wrote: {}, claimed: {} });
  const thread = (status: string) => ({ kind: "thread" as const, thread: { threadId: "mcp:thread-1", title: "t", status, runtimeMode: "auto", pendingRequestCount: 0 } });

  test("only a delivered hunt that stopped normally is completed", () => {
    expect(decideHuntObservation({ entry: hunt("running"), thread: thread("completed"), mode: "auto" })).toMatchObject({ result: "completed" });
    expect(decideHuntObservation({ entry: hunt("running"), thread: thread("idle"), mode: "auto" })).toMatchObject({ result: "completed" });
    expect(decideHuntObservation({ entry: hunt("running"), thread: thread("failed"), mode: "auto" })).toMatchObject({ result: "interrupted" });
    expect(decideHuntObservation({ entry: hunt("running"), thread: thread("interrupted"), mode: "auto" })).toMatchObject({ result: "interrupted" });
    expect(decideHuntObservation({ entry: hunt("sending"), thread: thread("idle"), mode: "auto" })).toMatchObject({ result: "interrupted" });
  });
});
