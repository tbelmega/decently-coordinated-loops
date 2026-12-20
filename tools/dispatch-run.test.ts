import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { t3Starter } from "./dispatch-t3.ts";
import { runPause, runPlan, runStatus, runTick, runWatch, type RunDeps } from "./dispatch-run.ts";
import { remoteRunner, type Remote } from "./dispatch-remote.ts";
import { processStartTime } from "./lock.ts";
import { CONTROL_FILE, controlText, defaultControl, readState } from "./dispatch-state.ts";
import { emptyHuntState } from "./hunt/hunt-state.ts";
import { parseItemFileText } from "./parse.ts";
import { renderBoardMd } from "./render.ts";
import { createFakeT3, type FakeT3 } from "./test-fake-t3-harness.ts";
import { gitFixture, sh, type GitFixture } from "./test-git-fixture.ts";
import { TEST_IDENTITIES } from "./test-identities.ts";

const HOST = TEST_IDENTITIES.host;
const { household: HOUSEHOLD, calendar: DAYBOOK } = TEST_IDENTITIES.projects;
const LATER = 7 * 3_600_000;
const DCL_ROOT = join(import.meta.dir, "..");
const ALL_T3 = { build: { type: "t3", lane: "claude" }, verify: { type: "t3", lane: "claude" }, merge: { type: "t3", lane: "claude" } };
const CODEX_CHECKS = { build: { type: "t3", lane: "claude" }, verify: { type: "codex-cli", model: "model-c" }, merge: { type: "codex-cli", model: "model-c" } };

function itemText(slug: string, fields: Record<string, string> = {}): string {
  const merged: Record<string, string> = {
    title: `Title of ${slug}`,
    project: HOUSEHOLD,
    state: "merged",
    assignee: `${HOST}-claude-1`,
    autonomy: "auto",
    "next-actor": "agent",
    "next-step": "Agent: verify the merged change.",
    updated: "2026-11-10",
    ...fields,
  };
  const yaml = Object.entries(merged)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join("\n");
  return `---\n${yaml}\n---\n\nBody.\n\n## Log\n- 2026-11-10: Merged.\n`;
}

/** Processes that tests leave running (held fake Codex jobs) are released after each test. */
const holds: string[] = [];
afterEach(() => {
  for (const hold of holds.splice(0)) rmSync(hold, { force: true });
  Bun.sleepSync(150);
});

interface Worker {
  /** The worker's home under the fake ssh. */
  home: string;
  dir: string;
  control(change: { down?: boolean; dropReplyMatching?: string }): void;
  commands(): string[];
  codex(config: Record<string, unknown>): void;
  codexCalls(): { ceiling?: string; args: string[]; cwd: string; stdin: string }[];
  release(): void;
}

interface Board {
  fx: GitFixture;
  clone: string;
  fake: FakeT3;
  out: string[];
  statePath: string;
  /** The control host's home, where its own (local) jobs run. */
  localHome: string;
  workers: Record<string, Worker>;
  repos: Record<string, string>;
  deps(overrides?: Partial<RunDeps>): RunDeps;
  read(path: string): string;
  item(slug: string): ReturnType<typeof parseItemFileText>;
  commits(): string[];
  push(change: (session: string) => void, message: string): void;
}

interface BoardOptions {
  claudeCli?: boolean;
  noDispatch?: boolean;
  /** Remote workers reached over the fake ssh; default: none, and the control host is the only worker. */
  remote?: string[];
  /** Slots of each worker. */
  slots?: number;
  executors?: Record<string, unknown>;
  /** Extra fields for each worker entry. */
  worker?: Record<string, unknown>;
  /** Extra top-level loops.json sections. */
  loops?: Record<string, unknown>;
  /** Extra fields of a project's loops.json entry, by project name. */
  projectFields?: Record<string, Record<string, unknown>>;
  /** Extra files of the data repo, by path. */
  files?: Record<string, string>;
}

function makeCodex(dir: string): string {
  const bin = join(dir, "codex");
  writeFileSync(bin, `#!/bin/sh\nexec bun "${join(import.meta.dir, "test-fake-codex.ts")}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function makeSsh(dir: string): string {
  const bin = join(dir, "ssh");
  writeFileSync(bin, `#!/bin/sh\nexec bun "${join(import.meta.dir, "test-fake-ssh.ts")}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function board(items: Record<string, string>, dispatch: Record<string, unknown> = {}, opts: BoardOptions = {}): Board {
  const tools = mkdtempSync(join(tmpdir(), "dcl-dispatch-tools-"));
  const sshRoot = join(tools, "hosts");
  const localHome = join(tools, "local-home");
  mkdirSync(localHome, { recursive: true });
  // Repositories live under each worker's home at the same relative path.
  const repos: Record<string, string> = { [HOUSEHOLD]: "~/work/household-app", [DAYBOOK]: "~/work/daybook" };
  const remote = opts.remote ?? [];
  const homes = [localHome, ...remote.map((host) => join(sshRoot, `agent@${host}`, "home"))];
  const absolute = (home: string, repo: string) => join(home, repo.slice(2));
  for (const home of homes) {
    for (const repo of Object.values(repos)) {
      mkdirSync(absolute(home, repo), { recursive: true });
      sh(absolute(home, repo), ["init", "--quiet"]);
    }
    // Each host's own guard roots: the directory it keeps its checkouts in.
    mkdirSync(join(home, ".config/dcl"), { recursive: true });
    writeFileSync(join(home, ".config/dcl/guard-roots"), "~/work\n");
  }
  const fake = createFakeT3(homes.flatMap((home) => Object.values(repos).map((repo) => absolute(home, repo))));
  const codexBin = makeCodex(tools);
  const sshBin = makeSsh(tools);
  const workerEntry = (host: string, ssh?: string) => ({
    host,
    ...(ssh ? { ssh } : {}),
    slots: opts.slots ?? 3,
    shell: "/bin/sh",
    t3Bin: fake.bin,
    codexBin,
    ...(opts.claudeCli ? { claudeBin: codexBin } : {}),
    dclHome: DCL_ROOT,
    ...opts.worker,
  });
  const workers = remote.length ? remote.map((host) => workerEntry(host, `agent@${host}`)) : [workerEntry(HOST)];
  const loops = {
    owner: TEST_IDENTITIES.owner,
    priorityProjects: [HOUSEHOLD, DAYBOOK],
    projects: Object.fromEntries(Object.entries(repos).map(([name, repo]) => [name, { repo, ...opts.projectFields?.[name] }])),
    ...(opts.noDispatch
      ? {}
      : {
          dispatch: {
            enabled: true,
            ...(opts.claudeCli ? { huntExecutor: "claude-cli" } : {}),
            host: HOST,
            t3: { bin: fake.bin, mode: "auto" },
            lanes: [{ name: "claude", provider: "provider-a", model: "model-a" }],
            workers,
            executors: opts.executors ?? ALL_T3,
            ...dispatch,
          },
        }),
    ...opts.loops,
  };
  const files: Record<string, string> = {
    "loops.json": `${JSON.stringify(loops, null, 2)}\n`,
    ".gitignore": ".loops-sync.lock\n",
  };
  for (const [slug, text] of Object.entries(items)) files[`items/${slug}.md`] = text;
  Object.assign(files, opts.files);
  const seedDir = mkdtempSync(join(tmpdir(), "dcl-dispatch-seed-"));
  writeFileSync(join(seedDir, "loops.json"), files["loops.json"]!);
  const config = loadConfig(seedDir);
  const parsed = Object.entries(items)
    .filter(([, text]) => text.startsWith("---\n"))
    .map(([slug, text]) => parseItemFileText(`items/${slug}.md`, text));
  files["BOARD.md"] = renderBoardMd(parsed, config);
  const fx = gitFixture(files);
  const clone = fx.clone("dispatch-clone");
  const statePath = join(mkdtempSync(join(tmpdir(), "dcl-dispatch-state-")), "state.json");
  const out: string[] = [];
  const env: NodeJS.ProcessEnv = { ...fake.env, HOME: localHome, FAKE_SSH_ROOT: sshRoot };
  delete env.XDG_STATE_HOME;
  delete env.XDG_CONFIG_HOME;
  const workerFixture = (home: string, dir: string): Worker => ({
    home,
    dir,
    control: (change) => writeFileSync(join(dir, "control.json"), JSON.stringify(change)),
    commands: () => (existsSync(join(dir, "calls.jsonl")) ? readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string) : []),
    codex(config) {
      writeFileSync(join(home, "fake-codex.json"), JSON.stringify(config));
      if (config.hold) {
        writeFileSync(join(home, "fake-codex-hold"), "");
        holds.push(join(home, "fake-codex-hold"));
      }
    },
    codexCalls() {
      const path = join(home, "fake-codex-calls.jsonl");
      return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    },
    release: () => rmSync(join(home, "fake-codex-hold"), { force: true }),
  });
  const workerMap: Record<string, Worker> = { [HOST]: workerFixture(localHome, localHome) };
  for (const host of remote) {
    const dir = join(sshRoot, `agent@${host}`);
    workerMap[host] = workerFixture(join(dir, "home"), dir);
  }
  let n = 0;
  return {
    fx,
    clone,
    fake,
    out,
    statePath,
    localHome,
    workers: workerMap,
    repos,
    deps: (overrides = {}) => ({
      root: clone,
      config: loadConfig(clone),
      starter: t3Starter(fake.bin, fake.env),
      remote: remoteRunner({ sshBin, env }),
      now: () => new Date(Date.now() + LATER),
      statePath,
      out: (line) => out.push(line),
      token: () => `d-${(++n).toString(16).padStart(8, "0")}`,
      home: localHome,
      ...overrides,
    }),
    read: (path) => readFileSync(join(clone, path), "utf8"),
    item: (slug) => parseItemFileText(`items/${slug}.md`, readFileSync(join(clone, `items/${slug}.md`), "utf8")),
    commits: () => sh(clone, ["log", "--format=%s"]).split("\n"),
    push(change, message) {
      const session = fx.clone(`session-${++n}`);
      change(session);
      fx.commitAll(session, message);
      sh(session, ["push", "--quiet"]);
    },
  };
}

/** A runner that answers like an unreachable host for every call `fail` selects. */
function failing(remote: Remote, fail: (text: string) => boolean): Remote {
  return {
    run(route, words, options) {
      const text = words.map((w) => (typeof w === "string" ? w : w.raw)).join(" ");
      if (fail(text)) return { reached: false, status: 255, stdout: "", stderr: "", timedOut: true, detail: "no answer within 60s" };
      return remote.run(route, words, options);
    },
  };
}

function lines(out: string[], prefix: string): string[] {
  return out.filter((line) => line.startsWith(prefix));
}

function callKinds(fake: FakeT3): string[] {
  return fake.read().calls.map((call) => call[1]!);
}

describe("off and disabled", () => {
  test("without a dispatch section every command says it is off and changes nothing", () => {
    const b = board({ a: itemText("a") }, {}, { noDispatch: true });
    const head = sh(b.clone, ["rev-parse", "HEAD"]);
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(runStatus(b.deps())).toBe(0);
    expect(runPause(b.deps(), { paused: true })).toBe(0);
    expect(b.out.every((line) => line.startsWith("DISPATCH=off"))).toBe(true);
    expect(sh(b.clone, ["rev-parse", "HEAD"])).toBe(head);
    expect(existsSync(b.statePath)).toBe(false);
  });

  test("with enabled false, plan works and tick refuses", () => {
    const b = board({ a: itemText("a") }, { enabled: false });
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "START ")).toEqual([`START a kind=verify project=${HOUSEHOLD} worker=${HOST} executor=t3 lane=claude`]);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(2);
    expect(existsSync(b.statePath)).toBe(false);
  });

  test("a wrong host is refused", () => {
    const b = board({ a: itemText("a") });
    expect(runPlan(b.deps(), { host: "workstation-two" })).toBe(2);
    expect(runTick(b.deps(), { host: "workstation-two", init: true })).toBe(2);
  });
});

describe("plan", () => {
  test("prints the commit and the ordered candidates, and changes nothing", () => {
    const b = board({
      a: itemText("a", { updated: "2026-11-05" }),
      b: itemText("b", { state: "implemented" }),
      c: itemText("c", { state: "idea", assignee: "-" }),
      d: itemText("d", { state: "in-progress" }),
      e: itemText("e", { project: DAYBOOK }),
    });
    const head = sh(b.clone, ["rev-parse", "HEAD"]);
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(b.out).toContain(`COMMIT=${head}`);
    expect(b.out).toContain("STATE=missing (a tick needs --init)");
    expect(lines(b.out, "START ").concat(lines(b.out, "SKIP "))).toEqual([
      `START a kind=verify project=${HOUSEHOLD} worker=${HOST} executor=t3 lane=claude`,
      `START c kind=build project=${HOUSEHOLD} worker=${HOST} executor=t3 lane=claude`,
      `START e kind=verify project=${DAYBOOK} worker=${HOST} executor=t3 lane=claude`,
      `SKIP b kind=merge project=${HOUSEHOLD} reason=no recorded checkout host (execution.host) to merge on`,
    ]);
    expect(lines(b.out, "INELIGIBLE")).toEqual([`INELIGIBLE d project=${HOUSEHOLD} reason=in-progress`]);
    expect(lines(b.out, "WORKER ")).toEqual([`WORKER ${HOST} kinds=build,verify,merge slots=0/3 reachable repos=${DAYBOOK},${HOUSEHOLD} launcher=yes codex=yes`]);
    expect(sh(b.clone, ["rev-parse", "HEAD"])).toBe(head);
    expect(sh(b.clone, ["status", "--porcelain"])).toBe("");
    expect(existsSync(b.statePath)).toBe(false);
    expect(new Set(callKinds(b.fake))).toEqual(new Set(["list"]));
  });
});

describe("tick", () => {
  test("needs a state file or --init", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST })).toBe(2);
    expect(b.out.join("\n")).toContain("tick --init");
    expect(b.fake.read().calls).toEqual([]);
  });

  test("refuses a clone with changes it did not make", () => {
    const b = board({ a: itemText("a") });
    writeFileSync(join(b.clone, "items/a.md"), "edited by someone\n");
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(2);
    expect(b.read("items/a.md")).toBe("edited by someone\n");
  });

  test("claims exactly the listed fields, starts with the handshake, checks the mode and sends the work", () => {
    const b = board({ a: itemText("a") });
    const before = b.read("items/a.md");
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);

    const claim = sh(b.clone, ["show", "--name-only", "--format=%s", "HEAD"]).split("\n");
    // The claim commit carries the claim's journal line along.
    expect(claim).toEqual([`Dispatch a to ${HOST}/claude`, "", "BOARD.md", "dispatch-journal.jsonl", "items/a.md"]);
    const after = b.read("items/a.md");
    const added = after.split("\n").filter((line) => !before.split("\n").includes(line));
    expect(added).toEqual([
      "assignee: claude",
      expect.stringMatching(/^updated: \d{4}-\d{2}-\d{2}$/),
      "execution:",
      `  host: ${HOST}`,
      expect.stringContaining(`Claimed by central dispatch for ${HOST}, lane claude (dispatch d-00000001).`),
    ]);
    expect(b.read("BOARD.md")).toContain("| claude |");
    expect(sh(b.fx.clone("check"), ["log", "-1", "--format=%s"])).toBe(`Dispatch a to ${HOST}/claude`);

    const thread = b.fake.read().threads[0]!;
    expect(thread.title).toBe("Title of a [d-00000001]");
    expect(thread.messages[0]!.text).toContain('Reply with the single word "ready"');
    expect(thread.messages[1]!.text).toContain("Claim token: d-00000001");
    expect(readState(b.statePath)!.entries.map((e) => [e.slug, e.phase, e.threadId])).toEqual([["a", "running", "mcp:thread-1"]]);
    expect(sh(b.clone, ["status", "--porcelain"])).toBe("");
  });

  test("a build claim sets in-progress; no more than the worker's slots are started", () => {
    const b = board(
      {
        a: itemText("a", { state: "spec-filed", assignee: "-" }),
        b: itemText("b", { project: DAYBOOK }),
        c: itemText("c", { project: DAYBOOK }),
      },
      {},
      { slots: 2 },
    );
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.fake.read().threads.length).toBe(2);
    expect(b.item("a").state).toBe("in-progress");
    expect(b.item("b").assignee).toBe("claude");
    expect(b.item("c").assignee).toBe(`${HOST}-claude-1`);
    expect(lines(b.out, "SKIP c ")).toEqual([expect.stringContaining(`reason=no worker: ${HOST}: no free slot (2 of 2)`)]);
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.fake.read().threads.length).toBe(2);
  });

  test("a mode other than the configured one never receives work: released and paused", () => {
    const b = board({ a: itemText("a") });
    b.fake.update((s) => (s.mode = "full-access"));
    const original = b.item("a");
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(1);
    const thread = b.fake.read().threads[0]!;
    expect(thread.messages.length).toBe(1);
    const item = b.item("a");
    expect([item.assignee, item.execution]).toEqual([original.assignee, original.execution]);
    expect(b.read("items/a.md")).toContain("Released by central dispatch");
    const control = JSON.parse(b.read("dispatch-control.json"));
    expect(control.paused).toBe(true);
    expect(control.note).toContain('"full-access"');
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("a failed start restores the item plus two log lines and cools the worker down", () => {
    const b = board({ a: itemText("a"), b: itemText("b") });
    b.fake.update((s) => (s.failStart = true));
    const original = b.item("a");
    const originalText = b.read("items/a.md");
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.item("a")).toEqual(original);
    const added = b.read("items/a.md").split("\n").filter((line) => line.startsWith("- ") && !originalText.includes(line));
    expect(added).toEqual([expect.stringContaining("Claimed by central dispatch"), expect.stringContaining("Released by central dispatch")]);
    expect(b.item("b").assignee).toBe(`${HOST}-claude-1`);
    const state = readState(b.statePath)!;
    expect(state.entries).toEqual([]);
    expect(Object.keys(state.cooldowns)).toEqual([HOST]);
    expect(lines(b.out, "SKIP ")).toEqual([
      expect.stringMatching(new RegExp(`^SKIP a kind=verify project=${HOUSEHOLD} reason=no worker: ${HOST}: cooling down until `)),
      expect.stringMatching(new RegExp(`^SKIP b kind=verify project=${HOUSEHOLD} reason=no worker: ${HOST}: cooling down until `)),
    ]);
  });

  test("a start whose confirmation was lost is adopted through its tag and gets no second thread", () => {
    const b = board({ a: itemText("a") });
    b.fake.update((s) => (s.loseStartOutput = true));
    // The lost output is followed by a T3 Code that stops answering, so the outcome stays unknown.
    const deps = b.deps();
    let startCalled = false;
    deps.remote = failing(deps.remote!, (text) => {
      if (text.includes("thread start")) startCalled = true;
      return startCalled && text.includes("thread list");
    });
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "START a outcome unknown")).toHaveLength(1);
    expect(readState(b.statePath)!.entries.map((e) => e.phase)).toEqual(["starting"]);
    b.fake.update((s) => (s.loseStartOutput = false));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const state = b.fake.read();
    expect(state.threads).toHaveLength(1);
    expect(state.threads[0]!.messages).toHaveLength(2);
    expect(readState(b.statePath)!.entries.map((e) => e.phase)).toEqual(["running"]);
  });

  test("with T3 Code unreachable the entry keeps its claim and no thread starts there", () => {
    const b = board({ a: itemText("a") }, {}, { slots: 2 });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.push((session) => b.fx.write(session, "items/b.md", itemText("b")), "File b");
    b.fake.update((s) => (s.unreachable = true));
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "UNREACHABLE a ")).toHaveLength(1);
    expect(lines(b.out, "SKIP b ")).toEqual([`SKIP b kind=verify project=${HOUSEHOLD} reason=no worker: ${HOST}: t3 not ready`]);
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual(["a"]);
    expect(b.item("a").assignee).toBe("claude");
  });

  test("a stopped thread gets one continue, then the item is parked without an outbox entry", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.fake.read().threads[0]!.messages.at(-1)!.text).toContain("Continue this item from its log");
    expect(readState(b.statePath)!.entries[0]!.resumes).toBe(1);
    b.fake.update((s) => (s.threads[0]!.status = "interrupted"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const item = b.item("a");
    expect([item.state, item.nextActor, item.awaiting]).toEqual(["blocked", "owner", "unblock"]);
    expect(item.nextStep).toContain("Title of a [d-00000001]");
    expect(item.nextStep).toContain("back to merged");
    expect(existsSync(join(b.clone, "OUTBOX.md"))).toBe(false);
    const state = readState(b.statePath)!;
    expect(state.entries).toEqual([]);
    expect(Object.keys(state.cooldowns)).toEqual([HOST]);
  });

  test("an unknown status is neither resumed nor parked; a failed send does not count as the resume", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "hibernating"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.fake.read().threads[0]!.messages).toHaveLength(2);
    expect(b.item("a").state).toBe("merged");
    b.fake.update((s) => {
      s.threads[0]!.status = "completed";
      s.failSend = true;
    });
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const entry = readState(b.statePath)!.entries[0]!;
    expect([entry.resumes, entry.sendFailures]).toEqual([0, 1]);
    expect(b.item("a").state).toBe("merged");
  });

  test("a thread that ended on purpose is dropped; an unrelated commit is not taken for that", () => {
    const b = board({ a: itemText("a"), b: itemText("b") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    const session = b.fx.clone("session");
    const text = b.fx.read(session, "items/a.md").replace(/\n$/, "\n- 2026-11-22: Someone wrote an unrelated line.\n");
    b.fx.write(session, "items/a.md", text);
    const textB = b.fx.read(session, "items/b.md").replace(/\n$/, "\n- 2026-11-22: Held: not deployed yet (dispatch d-00000002).\n");
    b.fx.write(session, "items/b.md", textB);
    b.fx.commitAll(session, "Session lines");
    sh(session, ["push", "--quiet"]);
    b.fake.update((s) => s.threads.forEach((t) => (t.status = "completed")));
    // A real clock: the session's commit puts both items inside the quiet period.
    expect(runTick(b.deps({ now: () => new Date() }), { host: HOST })).toBe(0);
    const state = readState(b.statePath)!;
    expect(state.entries.map((e) => [e.slug, e.resumes])).toEqual([["a", 1]]);
    // b's run ended in a hold, so b is snoozed rather than taken again; a is not touched.
    expect(b.item("b").snoozedUntil).toBeDefined();
    expect(b.item("a").snoozedUntil).toBeUndefined();
    expect(lines(b.out, "SKIP b ")).toEqual([]);
  });

  test("cleanup never overwrites an item another claim took over", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    const session = b.fx.clone("session");
    const text = b.fx
      .read(session, "items/a.md")
      .replace("assignee: claude", "assignee: codex")
      .replace(/\n$/, "\n- 2026-11-22: Claimed by another program (dispatch d-ffffffff).\n");
    b.fx.write(session, "items/a.md", text);
    b.fx.commitAll(session, "Another claim");
    sh(session, ["push", "--quiet"]);
    b.fake.update((s) => s.threads.forEach((t) => (t.status = "completed")));
    // A real clock: the other claim's commit keeps the item inside the quiet period.
    runTick(b.deps({ now: () => new Date() }), { host: HOST });
    b.fake.update((s) => s.threads.forEach((t) => (t.status = "completed")));
    runTick(b.deps({ now: () => new Date() }), { host: HOST });
    expect(b.item("a").assignee).toBe("codex");
    expect(b.item("a").state).toBe("merged");
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("an item claimed by someone else during a rejected push is not started", () => {
    const b = board({ a: itemText("a") });
    const session = b.fx.clone("session");
    const deps = b.deps({
      beforePush: (attempt) => {
        if (attempt !== 1) return;
        const text = b.fx
          .read(session, "items/a.md")
          .replace('"state": "merged"', "")
          .replace(/state: "merged"/, 'state: "in-progress"')
          .replace(/\n$/, "\n- 2026-11-22: Claimed by a session.\n");
        b.fx.write(session, "items/a.md", text);
        b.fx.commitAll(session, "Session claims a");
        sh(session, ["push", "--quiet"]);
      },
    });
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(b.fake.read().threads).toEqual([]);
    expect(b.item("a").state).toBe("in-progress");
    expect(readState(b.statePath)!.entries).toEqual([]);
    expect(sh(b.clone, ["reflog", "--format=%gs"])).not.toMatch(/reset:/);
  });

  test("a first start that cools the lane down stops the second", () => {
    const b = board({ a: itemText("a"), b: itemText("b") });
    b.fake.update((s) => (s.failStart = true));
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.fake.read().calls.filter((c) => c[1] === "start")).toHaveLength(1);
  });
});

describe("review fixes", () => {
  test("a pulled disable stops the tick before any start", () => {
    const b = board({ a: itemText("a") });
    const session = b.fx.clone("session");
    const loops = JSON.parse(b.fx.read(session, "loops.json"));
    loops.dispatch.enabled = false;
    b.fx.write(session, "loops.json", JSON.stringify(loops, null, 2));
    b.fx.commitAll(session, "Disable central dispatch");
    sh(session, ["push", "--quiet"]);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.fake.read().threads).toEqual([]);
    expect(b.item("a").assignee).toBe(`${HOST}-claude-1`);
  });

  test("a pause pushed while a claim is being pushed is honored", () => {
    const b = board({ a: itemText("a") });
    const session = b.fx.clone("session");
    const deps = b.deps({
      beforePush: (attempt) => {
        if (attempt !== 1) return;
        b.fx.write(session, "dispatch-control.json", JSON.stringify({ paused: true, pausedProjects: [], note: "stop" }));
        b.fx.commitAll(session, "Pause");
        sh(session, ["push", "--quiet"]);
      },
    });
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(b.fake.read().threads).toEqual([]);
    expect(b.item("a").assignee).toBe(`${HOST}-claude-1`);
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("a tick that lost the data repo lock stops before it writes anything more", () => {
    const b = board({ a: itemText("a") });
    const session = b.fx.clone("session");
    const deps = b.deps({
      beforePush: (attempt) => {
        if (attempt !== 1) return;
        // Another writer takes the lock over and pushes, so the claim push is rejected.
        writeFileSync(join(b.clone, ".loops-sync.lock"), JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
        b.fx.write(session, "notes.md", "elsewhere\n");
        b.fx.commitAll(session, "Unrelated");
        sh(session, ["push", "--quiet"]);
      },
    });
    expect(runTick(deps, { host: HOST, init: true })).toBe(1);
    expect(b.out).toContain("ERROR=another process took over the data repo lock; this run stopped without writing more");
    expect(sh(b.fx.clone("check"), ["log", "-1", "--format=%s"])).toBe("Unrelated");
    expect(b.fake.read().threads).toEqual([]);
    expect(existsSync(join(b.clone, ".loops-sync.lock"))).toBe(true);
  });

  test("a tick or pause refuses while another live process holds the data repo lock, however old", () => {
    const b = board({ a: itemText("a") });
    const lock = join(b.clone, ".loops-sync.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, startedAt: "2000-01-01T00:00:00.000Z", pidStart: processStartTime(process.ppid) }));
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(1);
    expect(runPause(b.deps(), { paused: true })).toBe(1);
    expect(lines(b.out, "ERROR=")).toEqual([
      "ERROR=another sync, tick or pause holds the data repo lock",
      "ERROR=another sync, tick or pause holds the data repo lock",
    ]);
    expect(existsSync(b.statePath)).toBe(false);
    expect(b.fake.read().threads).toEqual([]);
    rmSync(lock);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
  });

  test("the values a claim replaced are on disk before the claim is pushed", () => {
    const b = board({ a: itemText("a") });
    const seen: unknown[] = [];
    const deps = b.deps({ beforePush: () => seen.push(readState(b.statePath)!.entries[0]?.replaced) });
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(seen[0]).toEqual({ assignee: `${HOST}-claude-1`, executionHost: null, updated: "2026-11-10" });
  });

  test("a damaged item file is reported and does not stop the others", () => {
    const b = board({ a: itemText("a"), broken: "no frontmatter here\n" });
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "START ")).toEqual([`START a kind=verify project=${HOUSEHOLD} worker=${HOST} executor=t3 lane=claude`]);
    expect(lines(b.out, "INELIGIBLE items/broken.md")).toEqual([expect.stringContaining("reason=unparseable")]);
  });

  test.each(["archive", "for-delivery"])("a damaged file in %s/ is reported and other dependencies still resolve", (dir) => {
    const dependent = (slug: string, target: string) => itemText(slug).replace("\nupdated:", `\ndepends-on: [${target}]\nupdated:`);
    const b = board(
      { a: dependent("a", "done"), b: dependent("b", "shipped"), c: dependent("c", "broken") },
      {},
      {
        files: {
          [`${dir}/broken.md`]: "no frontmatter here\n",
          "archive/done.md": itemText("done", { state: "accepted" }),
          "for-delivery/shipped.md": itemText("shipped", { state: "tested" }),
        },
      },
    );
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "START ").map((line) => line.split(" ")[1])).toEqual(["a", "b"]);
    expect(lines(b.out, `INELIGIBLE ${dir}/broken.md`)).toEqual([expect.stringContaining("reason=unparseable")]);
  });

  test("an archive that cannot be listed is reported and for-delivery/ still resolves", () => {
    const dependent = itemText("a").replace("\nupdated:", "\ndepends-on: [shipped]\nupdated:");
    const b = board({ a: dependent }, {}, { files: { archive: "a file, not a folder\n", "for-delivery/shipped.md": itemText("shipped", { state: "tested" }) } });
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "START ").map((line) => line.split(" ")[1])).toEqual(["a"]);
    expect(lines(b.out, "INELIGIBLE archive reason=unparseable")).toHaveLength(1);
  });

  test("park leaves an item alone whose next step changed since the claim", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const session = b.fx.clone("session");
    b.fx.write(session, "items/a.md", b.fx.read(session, "items/a.md").replace("Agent: verify the merged change.", "Alice: hold this until Monday."));
    b.fx.commitAll(session, "Owner note");
    sh(session, ["push", "--quiet"]);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps({ now: () => new Date() }), { host: HOST })).toBe(0);
    const item = b.item("a");
    expect([item.state, item.nextStep]).toEqual(["merged", "Alice: hold this until Monday."]);
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("a stopped thread whose mode changed gets no continue; dispatch pauses", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.fake.update((s) => {
      s.threads[0]!.status = "completed";
      s.threads[0]!.runtimeMode = "full-access";
    });
    expect(runTick(b.deps(), { host: HOST })).toBe(1);
    expect(b.fake.read().threads[0]!.messages).toHaveLength(2);
    expect(JSON.parse(b.read("dispatch-control.json")).paused).toBe(true);
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual(["a"]);
  });

  test("a start found failed on a later tick still cools the worker down", () => {
    const b = board({ a: itemText("a"), b: itemText("b") });
    b.fake.update((s) => (s.failStart = true));
    const deps = b.deps();
    let startCalled = false;
    deps.remote = failing(deps.remote!, (text) => {
      if (text.includes("thread start")) startCalled = true;
      return startCalled && text.includes("thread list");
    });
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(readState(b.statePath)!.entries.map((e) => [e.slug, e.phase, e.startAttempted])).toEqual([["a", "starting", true]]);
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const state = readState(b.statePath)!;
    expect(state.entries).toEqual([]);
    expect(Object.keys(state.cooldowns)).toEqual([HOST]);
    expect(b.fake.read().calls.filter((c) => c[1] === "start")).toHaveLength(1);
  });

  test("a t3 executable inside the data repo is refused", () => {
    const b = board({ a: itemText("a") }, {});
    const config = loadConfig(b.clone);
    config.dispatch!.t3.bin = join(b.clone, "t3");
    const deps = b.deps({ config });
    delete deps.starter;
    expect(runPlan(deps, { host: HOST })).toBe(2);
    expect(b.out.join("\n")).toContain("must not point into the data repo");
  });

  test("the slot check on a worker counts only its tool's idle slots and plan writes no objects", () => {
    const b = board({ a: itemText("a", { state: "idea", assignee: "-" }) });
    const project = join(b.localHome, "work", "household-app");
    rmSync(project, { recursive: true, force: true });
    const fx = gitFixture({ "README.md": "project\n" });
    const origin = fx.clone("household-app");
    sh(b.localHome, ["clone", "--quiet", origin, project]);
    for (const tool of ["claude", "codex"]) {
      sh(project, ["branch", `agents/${HOST}-${tool}-1`]);
      sh(project, ["worktree", "add", "--quiet", join(project, ".worktrees", `${HOST}-${tool}-1`), `agents/${HOST}-${tool}-1`]);
    }
    // The claude slot carries work that is not integrated; the codex slot is idle.
    const slot = join(project, ".worktrees", `${HOST}-claude-1`);
    writeFileSync(join(slot, "work.md"), "unintegrated\n");
    sh(slot, ["add", "work.md"]);
    sh(slot, ["commit", "--quiet", "-m", "Unintegrated"]);
    const objects = () => sh(project, ["count-objects", "-v"]);
    const before = objects();
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "SKIP a ")).toEqual([`SKIP a kind=build project=${HOUSEHOLD} reason=no worker: ${HOST}: no idle claude slot`]);
    expect(objects()).toBe(before);
    sh(slot, ["reset", "--quiet", "--hard", "HEAD~1"]);
    b.out.length = 0;
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "START a ")).toHaveLength(1);
  });
});

/** An item text with a `links:` block added to its frontmatter. */
function withLinks(text: string, links: Record<string, string>): string {
  const block = Object.entries(links).map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`).join("\n");
  return text.replace(/\n---\n/, `\nlinks:\n${block}\n---\n`);
}

const BLOCKED = { state: "blocked", "next-actor": "owner", awaiting: "unblock", "next-step": "Owner: unblock." };

function journal(b: Board): Record<string, unknown>[] {
  return b.read("dispatch-journal.jsonl").trim().split("\n").map((line) => JSON.parse(line));
}

describe("snooze and revival", () => {
  test("a verify run that ends in a hold is snoozed for snoozeDays and not taken again before then", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.push((session) => b.fx.write(session, "items/a.md", b.fx.read(session, "items/a.md").replace(/\n$/, "\n- 2026-11-22: Held: not deployed yet (dispatch d-00000001).\n")), "Hold");
    b.fake.update((s) => s.threads.forEach((t) => (t.status = "completed")));
    const now = new Date(Date.now() + LATER);
    expect(runTick(b.deps({ now: () => now }), { host: HOST })).toBe(0);
    const item = b.item("a");
    expect(item.snoozedUntil).toBe(new Date(now.getTime() + 7 * 86_400_000).toISOString());
    expect(item.state).toBe("merged");
    expect(item.snoozedFrom).toBeUndefined();
    expect(b.read("items/a.md")).toContain("Snoozed by central dispatch until");
    expect(readState(b.statePath)!.entries).toEqual([]);
    expect(b.fake.read().threads).toHaveLength(1);
    const events = journal(b);
    expect(events.map((e) => e.id)).toEqual(["d-00000001:claimed", "d-00000001:outcome"]);
    expect(events[1]).toMatchObject({ result: "hold", stateBefore: "merged", stateAfter: "merged", snoozedUntil: item.snoozedUntil });

    // Six days later it is still snoozed; the plan says so.
    const later = new Date(now.getTime() + 6 * 86_400_000);
    expect(runTick(b.deps({ now: () => later }), { host: HOST })).toBe(0);
    expect(b.fake.read().threads).toHaveLength(1);
    b.out.length = 0;
    expect(runPlan(b.deps({ now: () => later }), { host: HOST })).toBe(0);
    expect(lines(b.out, "INELIGIBLE a ")).toEqual([`INELIGIBLE a project=${HOUSEHOLD} reason=snoozed until ${item.snoozedUntil}`]);
    // Once it has ended the item is verified again.
    expect(runTick(b.deps({ now: () => new Date(now.getTime() + 8 * 86_400_000) }), { host: HOST })).toBe(0);
    expect(b.fake.read().threads).toHaveLength(2);
  });

  test("a build parked by dispatch remembers the state before the claim, never in-progress", () => {
    const b = board({ a: withLinks(itemText("a", { state: "spec-filed", assignee: "-" }), { spec: "docs/a.md" }) });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.item("a").state).toBe("in-progress");
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const item = b.item("a");
    expect([item.state, item.snoozedFrom]).toEqual(["blocked", "spec-filed"]);
    expect(item.snoozedUntil).toBeDefined();
    expect(journal(b).at(-1)).toMatchObject({ id: "d-00000001:outcome", result: "parked", stateBefore: "spec-filed", stateAfter: "blocked", snoozedUntil: item.snoozedUntil });
  });

  test("a run that parks its own item is snoozed with the state before the claim", () => {
    const b = board({ a: withLinks(itemText("a", { state: "spec-filed", assignee: "-" }), { spec: "docs/a.md" }) });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.push((session) => {
      const text = b.fx
        .read(session, "items/a.md")
        .replace(/^state: .*$/m, "state: blocked")
        .replace(/^next-actor: .*$/m, "next-actor: owner\nawaiting: unblock")
        .replace(/\n$/, "\n- 2026-11-22: Blocked on a product question (dispatch d-00000001).\n");
      b.fx.write(session, "items/a.md", text);
    }, "Park");
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const item = b.item("a");
    expect([item.state, item.snoozedFrom, item.nextActor]).toEqual(["blocked", "spec-filed", "owner"]);
    expect(journal(b).at(-1)).toMatchObject({ result: "parked", stateBefore: "spec-filed", stateAfter: "blocked" });
  });

  test("an expired blocked item is revived in the revival step and dispatched in the same tick", () => {
    const b = board({ a: itemText("a", { ...BLOCKED, "snoozed-until": "2026-11-01T00:00:00.000Z", "snoozed-from": "merged" }) });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.out).toContain("REVIVE a to=merged");
    const item = b.item("a");
    expect([item.state, item.nextActor, item.awaiting, item.snoozedUntil, item.snoozedFrom]).toEqual(["merged", "agent", undefined, undefined, undefined]);
    expect(item.nextStep).toBe("Revived after snooze; resume from merged");
    expect(b.read("items/a.md")).toContain("Revived from blocked to merged by central dispatch after snooze.");
    expect(b.commits()).toContain("Revive a from blocked after snooze");
    // The revival commit does not start a quiet period: the item is verified in this tick.
    expect(readState(b.statePath)!.entries.map((e) => [e.slug, e.kind])).toEqual([["a", "verify"]]);
    expect(journal(b).map((e) => e.event)).toEqual(["revived", "claimed"]);
  });

  test("a revival happens even when nothing is claimed for the item", () => {
    const b = board({ a: withLinks(itemText("a", { ...BLOCKED, autonomy: "supervised", "snoozed-from": "spec-filed" }), { spec: "docs/a.md" }) });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.item("a").state).toBe("spec-filed");
    expect(readState(b.statePath)!.entries).toEqual([]);
    expect(journal(b)).toEqual([expect.objectContaining({ event: "revived", slug: "a", from: "blocked", to: "spec-filed" })]);
  });

  test("a block without snoozed-from is never revived, whatever its age, deadline or links", () => {
    const b = board({
      old: withLinks(itemText("old", BLOCKED), { spec: "docs/old.md", "head-sha": "0123456789abcdef0123456789abcdef01234567" }),
      expired: itemText("expired", { ...BLOCKED, "snoozed-until": "2026-11-01T00:00:00.000Z" }),
      dropped: itemText("dropped", { state: "dropped", "next-actor": "agent" }),
    });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(["old", "expired", "dropped"].map((slug) => b.item(slug).state)).toEqual(["blocked", "blocked", "dropped"]);
    expect(lines(b.out, "REVIVE ")).toEqual([]);
  });

  test("deleting snoozed-until on a parked item revives it at the next tick", () => {
    const b = board({ a: itemText("a", { ...BLOCKED, "snoozed-until": "2099-01-01T00:00:00.000Z", "snoozed-from": "merged" }) });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.item("a").state).toBe("blocked");
    b.push((session) => b.fx.write(session, "items/a.md", b.fx.read(session, "items/a.md").replace(/snoozed-until: .*\n/, "")), "Unsnooze");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.out).toContain("REVIVE a to=merged");
  });

  test("a snooze field the owner edits during the run is not overwritten at cleanup", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.push((session) => {
      const text = b.fx
        .read(session, "items/a.md")
        .replace(/\nupdated: (.*)\n/, '\nupdated: $1\nsnoozed-until: "2099-01-01T00:00:00.000Z"\n')
        .replace(/\n$/, "\n- 2026-11-22: Held: not deployed yet (dispatch d-00000001).\n");
      b.fx.write(session, "items/a.md", text);
    }, "Owner snoozes during the run");
    b.fake.update((s) => s.threads.forEach((t) => (t.status = "completed")));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.item("a").snoozedUntil).toBe("2099-01-01T00:00:00.000Z");
    expect(readState(b.statePath)!.entries).toEqual([]);
    expect(journal(b).at(-1)).toMatchObject({ result: "hold" });
  });

  test("a pause published while a revival is being pushed wins over the revival", () => {
    const b = board({ a: itemText("a", { ...BLOCKED, "snoozed-from": "merged" }) });
    let paused = false;
    const beforePush = () => {
      if (paused) return;
      paused = true;
      b.push((session) => b.fx.write(session, "dispatch-control.json", `${JSON.stringify({ paused: false, pausedProjects: [HOUSEHOLD], note: "" })}\n`), "Pause the project");
    };
    expect(runTick(b.deps({ beforePush }), { host: HOST, init: true })).toBe(0);
    expect(paused).toBe(true);
    expect(b.item("a").state).toBe("blocked");
    expect(b.commits()).not.toContain("Revive a from blocked after snooze");
  });

  test("an advance whose item sync already moved off the active board keeps its destination state", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.push((session) => {
      const text = b.fx
        .read(session, "items/a.md")
        .replace(/^state: .*$/m, "state: tested")
        .replace(/\n$/, "\n- 2026-11-22: Verified on dev (dispatch d-00000001).\n");
      sh(session, ["rm", "-q", "items/a.md"]);
      mkdirSync(join(session, "for-delivery"), { recursive: true });
      b.fx.write(session, "for-delivery/a.md", text);
    }, "Verify and move");
    b.fake.update((s) => s.threads.forEach((t) => (t.status = "completed")));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(readState(b.statePath)!.entries).toEqual([]);
    expect(journal(b).at(-1)).toMatchObject({ id: "d-00000001:outcome", result: "advanced", stateBefore: "merged", stateAfter: "tested" });
  });

  /** The entry as a tick left it that stopped after the handshake, before the work. */
  function unsent(b: Board): void {
    const state = JSON.parse(readFileSync(b.statePath, "utf8"));
    state.entries[0].phase = "started";
    writeFileSync(b.statePath, JSON.stringify(state));
  }

  function addField(b: Board, line: string, message = "Owner edits the item"): void {
    b.push((session) => b.fx.write(session, "items/a.md", b.fx.read(session, "items/a.md").replace(/^(updated: .*)$/m, `$1\n${line}`)), message);
  }

  const BUILD = withLinks(itemText("a", { state: "spec-filed", assignee: "-" }), { spec: "docs/a.md" });

  test("a snooze published before a claim retry stops the claim, also where the clone cannot fast-forward", () => {
    const b = board({ a: itemText("a") });
    let published = false;
    const beforePush = () => {
      if (published) return;
      published = true;
      b.push((session) => b.fx.write(session, "items/a.md", b.fx.read(session, "items/a.md").replace(/^(updated: .*)$/m, '$1\nsnoozed-until: "2099-01-01T00:00:00.000Z"')), "Snooze");
      writeFileSync(join(b.clone, "stray.txt"), "keeps the clone from fast-forwarding\n");
    };
    runTick(b.deps({ beforePush }), { host: HOST, init: true });
    expect(published).toBe(true);
    expect(sh(b.fx.clone("check"), ["log", "--format=%s"])).not.toContain("Dispatch a");
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  /** Runs `then` after each status request to T3 Code has been answered. */
  function afterShow(deps: RunDeps, then: (nth: number) => void): RunDeps {
    let shows = 0;
    const run: Remote["run"] = (route, words, options) => {
      const result = deps.remote!.run(route, words, options);
      if (words.includes("show")) then(++shows);
      return result;
    };
    return { ...deps, remote: { run } };
  }

  test("a snooze published while T3 Code answers the status request before the last fetch stops the work", () => {
    const b = board({ a: itemText("a") });
    const deps = afterShow(b.deps(), (nth) => nth === 1 && addField(b, 'snoozed-until: "2099-01-01T00:00:00.000Z"', "Snooze"));
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(b.fake.read().threads[0]!.messages).toHaveLength(1);
    expect(b.item("a").snoozedUntil).toBe("2099-01-01T00:00:00.000Z");
  });

  test("a thread whose mode changes while the clone is fetched gets no work", () => {
    const b = board({ a: itemText("a") });
    const deps = afterShow(b.deps(), (nth) => nth === 1 && b.fake.update((s) => (s.threads[0]!.runtimeMode = "full-access")));
    expect(runTick(deps, { host: HOST, init: true })).toBe(1);
    expect(b.fake.read().threads[0]!.messages).toHaveLength(1);
    expect(lines(b.out, "MODE a ")).toHaveLength(1);
  });

  test("a claim is not written onto an item that became a revivable block where the clone cannot fast-forward", () => {
    const b = board({ a: itemText("a") });
    let published = false;
    const beforePush = () => {
      if (published) return;
      published = true;
      b.push((session) => b.fx.write(session, "items/a.md", itemText("a", { ...BLOCKED, "snoozed-from": "merged" })), "Block");
      writeFileSync(join(b.clone, "stray.txt"), "keeps the clone from fast-forwarding\n");
    };
    runTick(b.deps({ beforePush }), { host: HOST, init: true });
    expect(published).toBe(true);
    expect(sh(b.fx.clone("check"), ["log", "--format=%s"])).not.toContain("Dispatch a");
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("a block the run publishes while dispatch is parking it is snoozed as the run's own park", () => {
    const b = board({ a: BUILD });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    let published = false;
    const beforePush = () => {
      if (published) return;
      published = true;
      b.push((session) => {
        const text = b.fx
          .read(session, "items/a.md")
          .replace(/^state: .*$/m, "state: blocked")
          .replace(/^next-actor: .*$/m, "next-actor: owner\nawaiting: decide")
          .replace(/\n$/, "\n- 2026-11-22: Needs a decision (dispatch d-00000001).\n");
        b.fx.write(session, "items/a.md", text);
      }, "Own block");
    };
    expect(runTick(b.deps({ beforePush }), { host: HOST })).toBe(0);
    expect(published).toBe(true);
    const item = b.item("a");
    expect([item.state, item.awaiting, item.snoozedFrom]).toEqual(["blocked", "decide", "spec-filed"]);
    expect(journal(b).at(-1)).toMatchObject({ result: "parked", stateAfter: "blocked", snoozedUntil: item.snoozedUntil });
  });

  test("deleting the snooze of a held item makes it eligible at once, without a quiet period", () => {
    const held = itemText("a", { "snoozed-until": "2099-01-01T00:00:00.000Z" });
    const now = () => new Date();
    const b = board({ a: held, c: held.replaceAll("of a", "of c") });
    const without = (text: string) => text.replace(/snoozed-until: .*\n/, "");
    b.push((session) => b.fx.write(session, "items/a.md", without(b.fx.read(session, "items/a.md")).replace(/^updated: .*$/m, "updated: 2026-11-21")), "Unsnooze");
    // A commit that also changes something else keeps its quiet period.
    b.push((session) => b.fx.write(session, "items/c.md", `${without(b.fx.read(session, "items/c.md"))}- 2026-11-21: Still working on it.\n`), "Unsnooze and edit");
    expect(runTick(b.deps({ now }), { host: HOST, init: true })).toBe(0);
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual(["a"]);
  });

  test("a journal that is not valid UTF-8 is left byte for byte, and dispatch goes on", () => {
    const b = board({ a: itemText("a") });
    const bytes = Buffer.concat([Buffer.from("{"), Buffer.from([0xff]), Buffer.from("}\n")]);
    b.push((session) => writeFileSync(join(session, "dispatch-journal.jsonl"), bytes), "Damage");
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(readFileSync(join(b.clone, "dispatch-journal.jsonl")).equals(bytes)).toBe(true);
    expect(lines(b.out, "WARN journal: ")).not.toEqual([]);
    expect(b.item("a").assignee).toBe("claude");
  });

  test.each(["started", "running"])("the end of a %s run never publishes what an item replaced by a symlink points at", (phase) => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    if (phase === "started") unsent(b);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    const secret = join(mkdtempSync(join(tmpdir(), "dcl-secret-")), "secret.md");
    writeFileSync(secret, itemText("a", { state: "PRIVATE-VALUE" }));
    b.push((session) => {
      rmSync(join(session, "items/a.md"));
      symlinkSync(secret, join(session, "items/a.md"));
    }, "Link");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(readState(b.statePath)!.entries).toEqual([]);
    expect(b.out.join("\n")).not.toContain("PRIVATE-VALUE");
    expect(journal(b).at(-1)).toMatchObject({ id: "d-00000001:outcome", stateAfter: "" });
  });

  test("a malformed snooze keeps an unstarted build's claim until it is corrected, then the build is released", () => {
    const b = board({ a: BUILD });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    unsent(b);
    addField(b, "snoozed-until: soon");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "WARN release a: ")).toHaveLength(1);
    expect(b.read("items/a.md")).toContain("snoozed-until: soon");
    const kept = readState(b.statePath)!;
    expect(kept.entries.map((e) => e.slug)).toEqual(["a"]);
    // Nothing ended, so the worker is not cooled down and no outcome is journaled.
    expect(kept.cooldowns).toEqual({});
    expect(journal(b).map((e) => e.event)).toEqual(["claimed"]);
    b.push((session) => b.fx.write(session, "items/a.md", b.fx.read(session, "items/a.md").replace("snoozed-until: soon", 'snoozed-until: "2099-01-01T00:00:00.000Z"')), "Correct it");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect([b.item("a").state, b.item("a").snoozedUntil]).toEqual(["spec-filed", "2099-01-01T00:00:00.000Z"]);
    expect(readState(b.statePath)!.entries).toEqual([]);
    expect(journal(b).at(-1)).toMatchObject({ result: "released", stateBefore: "spec-filed", stateAfter: "spec-filed" });
  });

  test.each(["started", "running"])("an item whose YAML no longer parses does not stop the tick of a %s run", (phase) => {
    const b = board({ a: BUILD, b: itemText("b") }, {}, { slots: 1 });
    expect(runTick(b.deps({ now: () => new Date(Date.now() + LATER) }), { host: HOST, init: true })).toBe(0);
    const slug = readState(b.statePath)!.entries[0]!.slug;
    if (phase === "started") unsent(b);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    b.push((session) => b.fx.write(session, `items/${slug}.md`, b.fx.read(session, `items/${slug}.md`).replace(/^(updated: .*)$/m, '$1\nsnoozed-until: "2099')), "Break it");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual([slug]);
    expect(journal(b).map((e) => e.event)).toEqual(["claimed"]);
  });

  test("a malformed snooze on a run that must be parked does not stop the tick", () => {
    const b = board({ a: BUILD });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    addField(b, "snoozed-until: soon");
    b.push((session) => b.fx.write(session, "items/b.md", itemText("b")), "Another item");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "WARN park a: ")).toHaveLength(1);
    expect(b.item("a").state).toBe("in-progress");
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual(["a", "b"]);
    b.push((session) => b.fx.write(session, "items/a.md", b.fx.read(session, "items/a.md").replace("snoozed-until: soon\n", "")), "Correct it");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect([b.item("a").state, b.item("a").snoozedFrom]).toEqual(["blocked", "spec-filed"]);
  });

  test("a build run that puts its item back to the state before the claim ends in a hold", () => {
    const b = board({ a: BUILD });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.push((session) => {
      const text = b.fx.read(session, "items/a.md").replace(/^state: .*$/m, "state: spec-filed").replace(/\n$/, "\n- 2026-11-22: Not started (dispatch d-00000001).\n");
      b.fx.write(session, "items/a.md", text);
    }, "Put back");
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.item("a").snoozedUntil).toBeDefined();
    expect(journal(b).at(-1)).toMatchObject({ result: "hold", stateAfter: "spec-filed" });
  });

  test("a journal larger than a subprocess buffer keeps its history when appended to", () => {
    const old = `${JSON.stringify({ id: "d-0000ffff:claimed", event: "claimed", ts: "2026-11-01T00:00:00.000Z", token: "d-0000ffff", slug: "old", project: HOUSEHOLD, kind: "verify", worker: HOST, lane: "claude", executor: "t3", state: "merged" })}\n`;
    const big = old.repeat(Math.ceil((5 * 1024 * 1024) / old.length));
    const b = board({ a: itemText("a") }, {}, { files: { "dispatch-journal.jsonl": big } });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    const text = b.read("dispatch-journal.jsonl");
    expect(text.startsWith(big)).toBe(true);
    expect(text.slice(big.length)).toContain('"id":"d-00000001:claimed"');
  });

  test("a remote that refuses the journal still takes the board write alone", () => {
    const b = board({ a: itemText("a") });
    const hook = join(b.fx.origin, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\nwhile read old new ref; do\n  if git diff --name-only "$old" "$new" | grep -q '^dispatch-journal.jsonl$'; then echo "rejected: no journal here" >&2; exit 1; fi\ndone\n`);
    chmodSync(hook, 0o755);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "WARN journal: ")).not.toEqual([]);
    expect(b.item("a").assignee).toBe("claude");
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual(["a"]);
  });

  test("a journal that cannot be written warns and never stops dispatch", () => {
    const b = board({ a: itemText("a") }, {}, { files: { "dispatch-journal.jsonl/blocker": "a directory where the journal goes\n" } });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "WARN journal: ")).not.toEqual([]);
    expect(b.item("a").assignee).toBe("claude");
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual(["a"]);
  });
});

describe("pause, resume and status", () => {
  test("pause and resume commit only the control file; a paused tick starts nothing", () => {
    const b = board({ a: itemText("a") });
    expect(runPause(b.deps(), { paused: true, note: "travel" })).toBe(0);
    expect(sh(b.clone, ["show", "--name-only", "--format=%s", "HEAD"]).split("\n")).toEqual(["Pause central dispatch", "", "dispatch-control.json"]);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.fake.read().threads).toEqual([]);
    expect(b.out).toContain("PAUSED=yes (travel)");
    expect(runPause(b.deps(), { paused: false })).toBe(0);
    expect(JSON.parse(b.read("dispatch-control.json"))).toEqual({ paused: false, pausedProjects: [], note: "" });
    expect(runPause(b.deps(), { paused: true, project: HOUSEHOLD })).toBe(0);
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.fake.read().threads).toEqual([]);
  });

  test("status lists dispatched items with thread and item state", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.out.length = 0;
    expect(runStatus(b.deps())).toBe(0);
    expect(lines(b.out, "ITEM ")).toEqual([
      `ITEM a kind=verify worker=${HOST} executor=t3 lane=claude phase=running thread=mcp:thread-1 thread-status=running item-state=merged token=d-00000001`,
    ]);
  });
});

describe("scheduled hunts", () => {
  const HUNT_BLOCK = { enabled: true, everyHours: 5, lane: "hunter", issues: { github: "org/household-app" } };
  const HUNT_STATE = `${JSON.stringify(emptyHuntState("c-mark"), null, 2)}\n`;
  const LANES = [
    { name: "claude", provider: "provider-a", model: "model-a" },
    { name: "hunter", provider: "provider-h", model: "model-h" },
  ];
  /** Replaces the project checkout under `home` with a clone that has an origin and one
   * permanent slot per lane for `host`; returns the origin's master head. */
  const slotted = (home: string, host: string): string => {
    const project = join(home, "work", "household-app");
    rmSync(project, { recursive: true, force: true });
    const origin = gitFixture({ "README.md": "project\n" }).clone("household-app");
    sh(home, ["clone", "--quiet", origin, project]);
    for (const lane of ["claude", "hunter"]) {
      sh(project, ["branch", `agents/${host}-${lane}-1`]);
      sh(project, ["worktree", "add", "--quiet", join(project, ".worktrees", `${host}-${lane}-1`), `agents/${host}-${lane}-1`]);
    }
    return sh(project, ["rev-parse", "origin/master"]);
  };
  const huntBoard = (items: Record<string, string>, opts: BoardOptions = {}) => {
    const b = board(items, { lanes: LANES }, {
      worker: { kinds: ["build", "verify", "merge", "hunt"] },
      loops: { hunt: { [HOUSEHOLD]: HUNT_BLOCK }, trackers: { board: { kind: "github-projects", workspace: "org/household-app", team: "1", statusMap: { "in-progress": "In progress" } } } },
      projectFields: { [HOUSEHOLD]: { tracker: "board" } },
      files: { [`hunt/${HOUSEHOLD}.json`]: HUNT_STATE },
      ...opts,
    });
    if (!opts.remote) slotted(b.localHome, HOST);
    return b;
  };
  /** Rewrites the stored hunt entry, as if the tick that made it had stopped there. */
  const setHuntPhase = (b: Board, phase: string) => {
    const state = JSON.parse(readFileSync(b.statePath, "utf8"));
    state.entries.find((e: { kind: string }) => e.kind === "hunt").phase = phase;
    writeFileSync(b.statePath, JSON.stringify(state));
  };
  const huntThread = (b: Board) => b.fake.read().threads.find((t) => t.title.startsWith("Hunt "))!;

  test("a tick publishes a weekly summary without starting a hunt, only once and never while paused", () => {
    const b = huntBoard({}, { loops: {
      hunt: { [HOUSEHOLD]: { ...HUNT_BLOCK, enabled: false, slack: { weekly: true, channel: "C1234567", tokenFile: "~/bot" } } },
      trackers: { board: { kind: "github-projects", workspace: "org/household-app", team: "1", statusMap: { "in-progress": "In progress" } } },
    } });
    const messages: string[] = [];
    const deps = b.deps({ now: () => new Date("2026-12-14T08:00Z"), weeklyPost: (_, msg) => { messages.push(msg.text); } });
    expect(runPause(deps, { paused: true })).toBe(0);
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(messages).toHaveLength(0);
    expect(runPause(deps, { paused: false })).toBe(0);
    expect(runTick(deps, { host: HOST })).toBe(0);
    expect(runTick(deps, { host: HOST })).toBe(0);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("hunt-weekly: C1234567-2026-12-07");
  });

  test("a pause published between weekly messages prevents the second channel post", () => {
    const weekly = (name: string, channel: string) => ({
      ...HUNT_BLOCK, enabled: false, issues: { github: "org/" + name }, slack: { weekly: true, channel, tokenFile: "~/bot" },
    });
    const tracker = (name: string) => ({ kind: "github-projects", workspace: "org/" + name, team: "1", statusMap: { "in-progress": "In progress" } });
    const b = huntBoard({}, {
      loops: { hunt: { [HOUSEHOLD]: weekly(HOUSEHOLD, "C1234567"), [DAYBOOK]: weekly(DAYBOOK, "C7654321") },
        trackers: { board: tracker(HOUSEHOLD), second: tracker(DAYBOOK) } },
      projectFields: { [HOUSEHOLD]: { tracker: "board" }, [DAYBOOK]: { tracker: "second" } },
    });
    const sent: string[] = [];
    const deps = b.deps({ now: () => new Date("2026-12-14T08:00Z"), weeklyPost: slack => {
      sent.push(slack.channel);
      if (sent.length === 1) b.push(session => b.fx.write(session, CONTROL_FILE,
        JSON.stringify({ paused: true, pausedProjects: [], note: "" })), "Pause");
    } });
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(sent).toEqual(["C1234567"]);
  });

  test("a logged-out Claude worker cannot accept a hunt or fall back to T3", () => {
    const b = huntBoard({}, { remote: ["worker-a"], claudeCli: true });
    const worker = b.workers["worker-a"]!;
    slotted(worker.home, "worker-a");
    worker.codex({ loggedOut: true });
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "SKIP hunt:")[0]).toContain("claude-cli not ready");
    expect(worker.codexCalls()).toHaveLength(0);
  });

  test("a pause published during Claude hunt planning prevents launch", () => {
    const b = huntBoard({}, { remote: ["worker-a"], claudeCli: true });
    const worker = b.workers["worker-a"]!;
    slotted(worker.home, "worker-a");
    const deps = b.deps();
    const remote = deps.remote!;
    let paused = false;
    deps.remote = {
      run(route, words, options) {
        if (!paused && words.includes("slots")) {
          paused = true;
          b.push(session => writeFileSync(join(session, CONTROL_FILE), controlText({ ...defaultControl(), paused: true })), "Pause dispatch");
        }
        return remote.run(route, words, options);
      },
    };
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(paused).toBe(true);
    expect(worker.codexCalls()).toHaveLength(0);
    expect(readState(b.statePath)!.entries).toHaveLength(0);
  });

  test("a remote Claude hunt uses the dedicated slot and ends without resuming", () => {
    const b = huntBoard({}, { remote: ["worker-a"], claudeCli: true });
    const worker = b.workers["worker-a"]!;
    slotted(worker.home, "worker-a");
    worker.codex({ sessionId: "hunt-session" });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    const entry = readState(b.statePath)!.entries[0]!;
    expect(entry.executor).toBe("claude-cli");
    waitForJob(worker, entry.token, "exited");
    const call = worker.codexCalls()[0]!;
    expect(call.args).toContain("model-h");
    expect(call.stdin).toContain(`/loops-hunt ${HOUSEHOLD}`);
    expect(call.stdin).toContain("worker-a-hunter-1");
    expect(runStatus(b.deps())).toBe(0);
    expect(b.out.some(line => line.includes("job-status=stopped") && line.includes("hunt-session"))).toBe(true);
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(readState(b.statePath)!.entries).toHaveLength(0);
    expect(worker.codexCalls()).toHaveLength(1);
    expect(b.fake.read().threads).toHaveLength(0);
  });

  test("plan lists a hunt between verify and build, or says why it does not start", () => {
    const b = huntBoard({ v: itemText("v"), i: itemText("i", { state: "idea", assignee: "-" }) });
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "START ")).toEqual([
      `START v kind=verify project=${HOUSEHOLD} worker=${HOST} executor=t3 lane=claude`,
      `START hunt:${HOUSEHOLD} kind=hunt project=${HOUSEHOLD} worker=${HOST} executor=t3 lane=hunter`,
      `START i kind=build project=${HOUSEHOLD} worker=${HOST} executor=t3 lane=claude`,
    ]);

    const without = huntBoard(
      { v: itemText("v") },
      {
        worker: {},
        loops: { hunt: { [HOUSEHOLD]: HUNT_BLOCK, [DAYBOOK]: HUNT_BLOCK }, trackers: { board: { kind: "github-projects", workspace: "org/household-app", team: "1", statusMap: { "in-progress": "In progress" } } } },
        projectFields: { [HOUSEHOLD]: { tracker: "board" }, [DAYBOOK]: { tracker: "board" } },
      },
    );
    expect(runPlan(without.deps(), { host: HOST })).toBe(0);
    expect(lines(without.out, "SKIP ")).toEqual([`SKIP hunt:${HOUSEHOLD} kind=hunt project=${HOUSEHOLD} lane=hunter reason=no worker: ${HOST}: takes no hunt`]);
    expect(lines(without.out, "INELIGIBLE ")).toEqual([`INELIGIBLE hunt:${DAYBOOK} kind=hunt project=${DAYBOOK} lane=hunter reason=hunt not set up (no hunt/${DAYBOOK}.json)`]);
  });

  test("a tick starts a hunt thread without claiming an item, and drops it once the thread ends", () => {
    const b = huntBoard({ v: itemText("v") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);

    const threads = b.fake.read().threads;
    expect(threads.map((thread) => thread.title)).toEqual(["Title of v [d-00000001]", `Hunt ${HOUSEHOLD} [d-00000002]`]);
    const hunt = threads[1]!;
    expect(hunt.messages[0]!.text).toContain('Reply with the single word "ready"');
    expect(hunt.messages[1]!.text).toContain(`Run /loops-hunt ${HOUSEHOLD}`);
    expect(hunt.messages[1]!.text).toContain(`Host: ${HOST}. Lane: hunter. Dispatch token: d-00000002.`);
    const slot = join(b.localHome, "work", "household-app", ".worktrees", `${HOST}-hunter-1`);
    expect(hunt.messages[1]!.text).toContain(`Work in the permanent slot ${slot}: central dispatch reserved it for this firing.`);
    expect(hunt.messages[1]!.text).toContain("firing row");
    // Only the verify claim and the journal were committed; the hunt wrote no item.
    expect(b.commits().filter((subject) => subject.startsWith("Dispatch "))).toEqual([`Dispatch v to ${HOST}/claude`]);
    expect(b.commits()[0]).toBe("Record central dispatch activity");
    expect(sh(b.clone, ["status", "--porcelain"])).toBe("");
    const state = readState(b.statePath)!;
    expect(state.entries.map((e) => [e.slug, e.kind, e.phase])).toEqual([
      ["v", "verify", "running"],
      [`hunt:${HOUSEHOLD}`, "hunt", "running"],
    ]);
    expect(state.hunts?.[HOUSEHOLD]?.lastStartAt).toBe(state.entries[1]!.claimedAt);

    b.out.length = 0;
    expect(runStatus(b.deps())).toBe(0);
    expect(lines(b.out, "HUNT ")).toEqual([
      `HUNT ${HOUSEHOLD} worker=${HOST} executor=t3 lane=hunter slot=${slot} phase=running thread=${hunt.threadId} thread-status=running started=${state.entries[1]!.claimedAt} token=d-00000002`,
    ]);

    // The hunt thread ends: its entry is dropped, no item is touched, and the next hunt waits.
    const head = sh(b.clone, ["rev-parse", "HEAD"]);
    const itemBefore = b.read("items/v.md");
    b.fake.update((s) => (s.threads[1]!.status = "completed"));
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, `OBSERVE hunt:${HOUSEHOLD} `)).toEqual([`OBSERVE hunt:${HOUSEHOLD} drop (the hunt thread ended)`]);
    expect(readState(b.statePath)!.entries.map((e) => e.slug)).toEqual(["v"]);
    // Only the journal changed: the hunt's outcome.
    expect(sh(b.clone, ["diff", "--name-only", head, "HEAD"])).toBe("dispatch-journal.jsonl");
    expect(b.read("dispatch-journal.jsonl")).toContain('"id":"d-00000002:outcome"');
    expect(b.read("dispatch-journal.jsonl")).toContain('"result":"completed"');
    expect(b.read("items/v.md")).toBe(itemBefore);
    expect(b.fake.read().threads).toHaveLength(2);
    expect(lines(b.out, `SKIP hunt:${HOUSEHOLD} `)).toEqual([expect.stringMatching(new RegExp(`^SKIP hunt:${HOUSEHOLD} kind=hunt project=${HOUSEHOLD} lane=hunter reason=not due until .* \\(every 5h\\)$`))]);
  });

  test("a hunt thread found without its work by a later tick is dropped, never sent work", () => {
    const b = huntBoard({});
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    // As if the tick that started the thread had stopped before sending the work.
    setHuntPhase(b, "started");
    b.fake.update((s) => (s.threads[0]!.status = "idle"));
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, `OBSERVE hunt:${HOUSEHOLD} `)).toEqual([`OBSERVE hunt:${HOUSEHOLD} release (the thread did not get its work in the tick that started it)`]);
    expect(huntThread(b).messages).toHaveLength(2);
    const state = readState(b.statePath)!;
    expect(state.entries).toEqual([]);
    expect(Object.keys(state.cooldowns)).toEqual([HOST]);
  });

  test("a disable or pause pushed while the hunt thread starts stops its work from being sent", () => {
    for (const change of ["disable", "pause"] as const) {
      const b = huntBoard({});
      const deps = b.deps();
      const remote = deps.remote!;
      let pushed = false;
      deps.remote = {
        run(route, words, options) {
          const text = words.map((w) => (typeof w === "string" ? w : w.raw)).join(" ");
          if (!pushed && text.includes("thread start")) {
            pushed = true;
            b.push((session) => {
              if (change === "pause") writeFileSync(join(session, "dispatch-control.json"), `${JSON.stringify({ paused: true, pausedProjects: [], note: "" }, null, 2)}\n`);
              else {
                const loops = JSON.parse(readFileSync(join(session, "loops.json"), "utf8"));
                loops.hunt[HOUSEHOLD].enabled = false;
                writeFileSync(join(session, "loops.json"), `${JSON.stringify(loops, null, 2)}\n`);
              }
            }, `Change the hunt: ${change}`);
          }
          return remote.run(route, words, options);
        },
      };
      expect(runTick(deps, { host: HOST, init: true })).toBe(0);
      const reason = change === "disable" ? "hunt disabled (enabled: false)" : "central dispatch paused";
      expect(lines(b.out, `OBSERVE hunt:${HOUSEHOLD} `)).toEqual([`OBSERVE hunt:${HOUSEHOLD} drop (${reason}; the work was not sent)`]);
      expect(huntThread(b).messages).toHaveLength(1);
      expect(readState(b.statePath)!.entries).toEqual([]);
    }
  });

  test("a hunt takes a slot an interrupted firing left dirty, but never one a board item records", () => {
    const b = huntBoard({});
    const slot = join(b.localHome, "work", "household-app", ".worktrees", `${HOST}-hunter-1`);
    writeFileSync(join(slot, "proof.test.ts"), "left by an interrupted proof\n");
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, `START hunt:${HOUSEHOLD} `)).toHaveLength(1);

    const claimed = huntBoard({ x: itemText("x", { state: "in-progress", assignee: "hunter" }) });
    const claimedSlot = join(claimed.localHome, "work", "household-app", ".worktrees", `${HOST}-hunter-1`);
    claimed.push((session) => {
      const path = join(session, "items/x.md");
      writeFileSync(path, readFileSync(path, "utf8").replace("---\n\nBody", `execution:\n  host: ${HOST}\n  worktree: ${claimedSlot}\n---\n\nBody`));
    }, "Record x in the hunter slot");
    sh(claimed.clone, ["pull", "--quiet"]);
    expect(runPlan(claimed.deps(), { host: HOST })).toBe(0);
    expect(lines(claimed.out, `SKIP hunt:${HOUSEHOLD} `)).toEqual([`SKIP hunt:${HOUSEHOLD} kind=hunt project=${HOUSEHOLD} lane=hunter reason=no worker: ${HOST}: no idle hunter slot`]);
  });

  test("hunt work is sent at most once: after an ambiguous send the thread is kept while it works, then dropped", () => {
    const b = huntBoard({});
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(huntThread(b).messages).toHaveLength(2);
    // The send went through, but the tick stopped before it saved the running phase.
    setHuntPhase(b, "sending");
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, `OBSERVE hunt:${HOUSEHOLD} `)).toEqual([`OBSERVE hunt:${HOUSEHOLD} keep (running)`]);
    b.fake.update((s) => (s.threads[0]!.status = "idle"));
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, `OBSERVE hunt:${HOUSEHOLD} `)).toEqual([`OBSERVE hunt:${HOUSEHOLD} drop (the hunt thread ended)`]);
    expect(huntThread(b).messages).toHaveLength(2);
    expect(b.fake.read().calls.filter((call) => call[1] === "send")).toHaveLength(1);
  });

  test("a failed hunt send is not retried: the entry stays sending and ends when its thread is idle", () => {
    const b = huntBoard({});
    b.fake.update((s) => (s.failSend = true));
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(readState(b.statePath)!.entries.map((e) => e.phase)).toEqual(["sending"]);
    b.fake.update((s) => {
      s.failSend = false;
      s.threads[0]!.status = "idle";
    });
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(huntThread(b).messages).toHaveLength(1);
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("a project without permanent slots on the worker starts no hunt", () => {
    const b = huntBoard({});
    const project = join(b.localHome, "work", "household-app");
    for (const lane of ["claude", "hunter"]) {
      sh(project, ["worktree", "remove", "--force", join(project, ".worktrees", `${HOST}-${lane}-1`)]);
      sh(project, ["branch", "-D", `agents/${HOST}-${lane}-1`]);
    }
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, `SKIP hunt:${HOUSEHOLD} `)).toEqual([`SKIP hunt:${HOUSEHOLD} kind=hunt project=${HOUSEHOLD} lane=hunter reason=no worker: ${HOST}: no permanent hunter slots for ${HOUSEHOLD}`]);
  });

  test("the backoff reads the integration head through a worker when the control host has no checkout", () => {
    const b = huntBoard({}, { remote: ["worker-a"] });
    rmSync(join(b.localHome, "work", "household-app"), { recursive: true, force: true });
    const head = slotted(b.workers["worker-a"]!.home, "worker-a");
    const backedOff = (commit: string) => {
      const now = Date.now() + LATER;
      const state = { ...emptyHuntState("c-mark"), emptyStreak: 5, lastFiring: { at: new Date(now).toISOString(), commit } };
      b.push((session) => writeFileSync(join(session, `hunt/${HOUSEHOLD}.json`), `${JSON.stringify(state, null, 2)}\n`), `Record a firing at ${commit}`);
      sh(b.clone, ["pull", "--quiet"]);
      writeFileSync(b.statePath, JSON.stringify({ version: 1, entries: [], cooldowns: {}, hunts: { [HOUSEHOLD]: { lastStartAt: new Date(now - 10 * 3_600_000).toISOString() } } }));
      b.out.length = 0;
      expect(runPlan(b.deps(), { host: HOST })).toBe(0);
      return [...lines(b.out, "START hunt:"), ...lines(b.out, "SKIP hunt:")];
    };
    expect(backedOff(head)).toEqual([expect.stringMatching(/reason=backing off until \S+ \(every 20h after 5 empty firings in a row\)$/)]);
    expect(backedOff("c-older")).toEqual([`START hunt:${HOUSEHOLD} kind=hunt project=${HOUSEHOLD} worker=worker-a executor=t3 lane=hunter`]);
  });

  test("a hunt thread that could not be started ends without touching any item and cools the worker down", () => {
    const b = huntBoard({});
    b.fake.update((s) => (s.failStart = true));
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "END ")).toEqual([expect.stringContaining(`END hunt:${HOUSEHOLD} (the thread could not be started`)]);
    const state = readState(b.statePath)!;
    expect(state.entries).toEqual([]);
    expect(Object.keys(state.cooldowns)).toEqual([HOST]);
    expect(b.commits().some((subject) => subject.startsWith("Dispatch ") || subject.startsWith("Release "))).toBe(false);
  });
});

function waitForJob(worker: Worker, token: string, phase: string): Record<string, unknown> {
  const path = join(worker.home, ".local/state/dcl/jobs", `${token}.json`);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const status = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      if (status.phase === phase) return status;
    }
    Bun.sleepSync(50);
  }
  throw new Error(`job ${token} never reached ${phase}`);
}

function logLine(slug: string, line: string): (session: string) => void {
  return (session) => {
    const path = join(session, "items", `${slug}.md`);
    writeFileSync(path, readFileSync(path, "utf8").replace(/\n$/, `\n- 2026-11-26: ${line}\n`));
  };
}

describe("remote workers", () => {
  test("verify runs as a Codex job with the pickup prompt, on the worker with most free slots, never on the control host", () => {
    const b = board({ a: itemText("a"), c: itemText("c", { project: DAYBOOK }) }, {}, { remote: ["worker-a", "worker-b"], slots: 1, executors: CODEX_CHECKS });
    for (const host of ["worker-a", "worker-b"]) b.workers[host]!.codex({ sessionId: `s-${host}`, hold: true });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "STARTED ")).toEqual([
      "STARTED a worker=worker-a executor=codex-cli job=d-00000001",
      "STARTED c worker=worker-b executor=codex-cli job=d-00000002",
    ]);
    const call = b.workers["worker-a"]!.codexCalls()[0]!;
    expect(call.args.slice(0, 6)).toEqual(["exec", "--json", "--sandbox", "danger-full-access", "-m", "model-c"]);
    expect(call.stdin).toContain("Central dispatch assigned you the board item a");
    expect(call.stdin).toContain("Host: worker-a. Lane: codex. Claim token: d-00000001.");
    expect(realpathSync(call.cwd)).toBe(realpathSync(join(b.workers["worker-a"]!.home, "work/household-app")));
    expect([b.item("a").assignee, b.item("a").execution?.host]).toEqual(["codex", "worker-a"]);
    expect(b.workers["worker-a"]!.commands().every((command) => command.includes("\nexec '/bin/sh' -lc "))).toBe(true);
    // The control host ran no job and no thread.
    expect(existsSync(join(b.localHome, ".local/state/dcl/jobs"))).toBe(false);
    expect(b.fake.read().calls.filter((c) => c[1] === "start")).toEqual([]);

    b.out.length = 0;
    expect(runStatus(b.deps())).toBe(0);
    expect(lines(b.out, "ITEM a ")).toEqual([
      `ITEM a kind=verify worker=worker-a executor=codex-cli lane=codex phase=running job=d-00000001 job-status=running session=s-worker-a job-log=worker-a:${join(b.workers["worker-a"]!.home, ".local/state/dcl/jobs/d-00000001.log")} item-state=merged token=d-00000001`,
    ]);
  });

  test("a remote Claude build uses the lane model, streams its session and resumes once", () => {
    const b = board({ a: itemText("a", { state: "idea", assignee: "-" }) }, {}, {
      remote: ["worker-a"], claudeCli: true, executors: { ...CODEX_CHECKS, build: { type: "claude-cli", lane: "claude" } },
    });
    const worker = b.workers["worker-a"]!;
    worker.codex({ sessionId: "build-session" });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(b.item("a").assignee).toBe("claude");
    expect(waitForJob(worker, "d-00000001", "exited").sessionId).toBe("build-session");
    const first = worker.codexCalls()[0]!;
    expect(first.args).toEqual(["-p", "--verbose", "--output-format", "stream-json", "--permission-mode", "auto", "--model", "model-a"]);
    expect(first.stdin).toContain("Claim token: d-00000001");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    waitForJob(worker, "d-00000001", "exited");
    expect(worker.codexCalls().map(call => call.ceiling)).toEqual(["0", "0"]);
    expect(worker.codexCalls()[1]!.args.slice(-3)).toEqual(["--resume", "build-session", "continue"]);
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.read("items/a.md")).toContain("the Claude job");
    expect(worker.codexCalls()).toHaveLength(2);
  });

  test("a stopped job is resumed once after a fresh fetch, then parked", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    const worker = b.workers["worker-a"]!;
    worker.codex({ sessionId: "s-1", exitCode: 0 });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    waitForJob(worker, "d-00000001", "exited");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "RESUME a ")).toEqual(["RESUME a started"]);
    expect(readState(b.statePath)!.entries[0]!.resumes).toBe(1);
    waitForJob(worker, "d-00000001", "exited");
    expect(worker.codexCalls().map((c) => c.args.slice(0, 2))).toEqual([["exec", "--json"], ["exec", "resume"]]);
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    const item = b.item("a");
    expect([item.state, item.nextActor, item.awaiting]).toEqual(["blocked", "owner", "unblock"]);
    expect(b.read("items/a.md")).toContain("it stopped again after one continue");
    expect(readState(b.statePath)!.cooldowns["worker-a"]).toBeDefined();
  });

  test("a result published after the tick's first fetch wins over a resume", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    const worker = b.workers["worker-a"]!;
    worker.codex({ sessionId: "s-1", exitCode: 0 });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    waitForJob(worker, "d-00000001", "exited");
    const deps = b.deps();
    const inner = deps.remote!;
    let published = false;
    deps.remote = {
      run(route, words, options) {
        const result = inner.run(route, words, options);
        // The job's own log line lands right after the tick fetched and observed the job.
        if (!published && words.includes("show")) {
          published = true;
          b.push((session) => {
            logLine("a", "Verified on dev (dispatch d-00000001).")(session);
            const path = join(session, "items/a.md");
            writeFileSync(path, readFileSync(path, "utf8").replace('state: "merged"', 'state: "tested"'));
          }, "Verify a");
        }
        return result;
      },
    };
    expect(runTick(deps, { host: HOST })).toBe(0);
    expect(lines(b.out, "OBSERVE a ")).toEqual(["OBSERVE a drop (item moved to tested)"]);
    expect(worker.codexCalls()).toHaveLength(1);
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("a job that stops before Codex reports a session is parked with the error from its log", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    const worker = b.workers["worker-a"]!;
    worker.codex({ exitCode: 1, stderr: "error: not logged in" });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    waitForJob(worker, "d-00000001", "exited");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(b.item("a").state).toBe("blocked");
    expect(b.item("a").nextStep).toContain("the Codex job stopped before it reported a session (error: not logged in)");
    expect(b.item("a").nextStep).toContain(`the Codex job d-00000001 on worker-a started by central dispatch`);
    expect(b.item("a").nextStep).toContain(`Look at its log (worker-a:${join(worker.home, ".local/state/dcl/jobs/d-00000001.log")})`);
    expect(worker.codexCalls()).toHaveLength(1);
  });

  test("a Codex start whose reply was lost keeps its slot and is adopted on the next tick, never started twice", () => {
    const b = board({ a: itemText("a"), b: itemText("b") }, {}, { remote: ["worker-a"], slots: 1, executors: CODEX_CHECKS });
    const worker = b.workers["worker-a"]!;
    worker.codex({ sessionId: "s-1", hold: true });
    worker.control({ dropReplyMatching: "--token" });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "START a outcome unknown")).toHaveLength(1);
    expect(readState(b.statePath)!.entries.map((e) => [e.slug, e.phase])).toEqual([["a", "starting"]]);
    waitForJob(worker, "d-00000001", "running");
    worker.control({});
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "OBSERVE a ")).toEqual(["OBSERVE a adopt d-00000001", "OBSERVE a keep (running)"]);
    expect(readState(b.statePath)!.entries.map((e) => [e.slug, e.phase])).toEqual([["a", "running"]]);
    expect(lines(b.out, "SKIP b ")).toEqual([`SKIP b kind=verify project=${HOUSEHOLD} reason=no worker: worker-a: no free slot (1 of 1)`]);
    expect(worker.codexCalls()).toHaveLength(1);
  });

  test("an unreachable worker keeps its entries and claims and gets nothing new", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], slots: 2, executors: CODEX_CHECKS });
    const worker = b.workers["worker-a"]!;
    worker.codex({ sessionId: "s-1", hold: true });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    const claimed = b.read("items/a.md");
    const entries = readState(b.statePath)!.entries;
    b.push((session) => b.fx.write(session, "items/b.md", itemText("b")), "File b");
    worker.control({ down: true });
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "UNREACHABLE a ")).toHaveLength(1);
    expect(lines(b.out, "WORKER worker-a ")).toEqual([expect.stringContaining("unreachable")]);
    expect(lines(b.out, "SKIP b ")).toEqual([`SKIP b kind=verify project=${HOUSEHOLD} reason=no worker: worker-a: unreachable`]);
    expect(readState(b.statePath)!.entries).toEqual(entries);
    expect(b.read("items/a.md")).toBe(claimed);
  });

  test("an entry is observed through its stored route after its worker leaves the configuration", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a", "worker-b"], slots: 1, executors: CODEX_CHECKS });
    b.workers["worker-a"]!.codex({ sessionId: "s-1", hold: true });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.push((session) => {
      const loops = JSON.parse(b.fx.read(session, "loops.json"));
      loops.dispatch.workers = loops.dispatch.workers.filter((w: { host: string }) => w.host !== "worker-a");
      b.fx.write(session, "loops.json", JSON.stringify(loops, null, 2));
    }, "Remove worker-a");
    const before = b.workers["worker-a"]!.commands().length;
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "OBSERVE a ")).toEqual(["OBSERVE a keep (running)"]);
    expect(b.workers["worker-a"]!.commands().slice(before).some((c) => c.includes("show"))).toBe(true);
    expect(lines(b.out, "WORKER ")).toEqual([expect.stringMatching(/^WORKER worker-b /)]);
  });

  test("a worker without the repo or the job launcher is skipped with the reason", () => {
    const b = board({ a: itemText("a"), c: itemText("c", { project: DAYBOOK }) }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    rmSync(join(b.workers["worker-a"]!.home, "work/daybook"), { recursive: true });
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "SKIP c ")).toEqual([`SKIP c kind=verify project=${DAYBOOK} reason=no worker: worker-a: no ${DAYBOOK} repo`]);
    const noLauncher = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS, worker: { dclHome: "~/no-dcl-here" } });
    expect(runPlan(noLauncher.deps(), { host: HOST })).toBe(0);
    expect(lines(noLauncher.out, "SKIP a ")).toEqual([`SKIP a kind=verify project=${HOUSEHOLD} reason=no worker: worker-a: codex-cli not ready (no job launcher)`]);
  });

  test("a hung T3 check blocks only builds on that worker", () => {
    const b = board({ v: itemText("v"), s: itemText("s", { state: "spec-filed", assignee: "-" }) }, {}, { remote: ["worker-a"], slots: 2, executors: CODEX_CHECKS });
    b.workers["worker-a"]!.codex({ sessionId: "s-1", hold: true });
    const deps = b.deps();
    deps.remote = failing(deps.remote!, (text) => text.includes("thread list"));
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "STARTED ")).toEqual(["STARTED v worker=worker-a executor=codex-cli job=d-00000001"]);
    expect(lines(b.out, "SKIP s ")).toEqual([`SKIP s kind=build project=${HOUSEHOLD} reason=no worker: worker-a: t3 not ready`]);
  });

  test("a legacy entry on the control host gets no continue: it is parked", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    const state = readState(b.statePath)!;
    for (const entry of state.entries) {
      delete entry.worker;
      delete entry.executor;
      delete entry.route;
    }
    writeFileSync(b.statePath, JSON.stringify(state));
    b.fake.update((s) => (s.threads[0]!.status = "completed"));
    const sends = () => b.fake.read().calls.filter((c) => c[1] === "send").length;
    const before = sends();
    b.out.length = 0;
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(b.out).toContain("LEGACY=1 entries on the control host from before workers (observed only; never sent work)");
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(sends()).toBe(before);
    expect(b.item("a").state).toBe("blocked");
    expect(b.read("items/a.md")).toContain("dispatch no longer sends work or a continue");
  });

  test("a start that never reached the worker is fenced before its claim is released, so it cannot run later", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    const worker = b.workers["worker-a"]!;
    const deps = b.deps();
    deps.remote = failing(deps.remote!, (text) => text.includes("start --token"));
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(b.read("items/a.md")).toContain("Released by central dispatch");
    expect(readState(b.statePath)!.entries).toEqual([]);
    // The request arrives late: the launcher refuses the fenced token.
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: worker.home };
    delete env.XDG_STATE_HOME;
    const late = spawnSync("bun", [join(DCL_ROOT, "tools/dispatch-job.ts"), "start", "--token", "d-00000001", "--cwd", worker.home, "--model", "m"], { env, input: "", encoding: "utf8" });
    expect(late.status).toBe(3);
    expect(worker.codexCalls()).toEqual([]);
  });

  test("an executable that resolves into a project repository on the worker is refused there", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS, worker: { codexBin: "~/bin/codex" } });
    const worker = b.workers["worker-a"]!;
    const inRepo = join(worker.home, "work/household-app/bin");
    mkdirSync(inRepo, { recursive: true });
    makeCodex(inRepo);
    symlinkSync(inRepo, join(worker.home, "bin"));
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "WORKER worker-a ")).toEqual([expect.stringContaining("dcl-guard: codex executable resolves into a project repository or the data repo; refused")]);
    expect(lines(b.out, "STARTED ")).toEqual([]);
    expect(worker.codexCalls()).toEqual([]);
  });

  test("a hung codex check disables only Codex jobs on that worker", () => {
    const b = board({ v: itemText("v"), s: itemText("s", { state: "spec-filed", assignee: "-" }) }, {}, { remote: ["worker-a"], slots: 2, executors: CODEX_CHECKS });
    const deps = b.deps();
    deps.remote = failing(deps.remote!, (text) => text.includes("--version"));
    expect(runPlan(deps, { host: HOST })).toBe(0);
    expect(lines(b.out, "WORKER worker-a ")).toEqual([expect.stringContaining("reachable repos=daybook,household-app launcher=yes codex=no")]);
    expect(lines(b.out, "SKIP v ")).toEqual([`SKIP v kind=verify project=${HOUSEHOLD} reason=no worker: worker-a: codex-cli not ready (codex does not answer)`]);
    expect(lines(b.out, "START s ")).toHaveLength(1);
  });

  test("a stopped thread in another mode whose result arrived after the first fetch pauses nothing", () => {
    const b = board({ a: itemText("a") });
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    b.fake.update((s) => {
      s.threads[0]!.status = "completed";
      s.threads[0]!.runtimeMode = "full-access";
    });
    const deps = b.deps();
    const inner = deps.remote!;
    let published = false;
    deps.remote = {
      run(route, words, options) {
        const result = inner.run(route, words, options);
        if (!published && words.includes("show")) {
          published = true;
          b.push((session) => {
            logLine("a", "Verified on dev (dispatch d-00000001).")(session);
            const path = join(session, "items/a.md");
            writeFileSync(path, readFileSync(path, "utf8").replace('state: "merged"', 'state: "tested"'));
          }, "Verify a");
        }
        return result;
      },
    };
    expect(runTick(deps, { host: HOST })).toBe(0);
    expect(existsSync(join(b.clone, "dispatch-control.json"))).toBe(false);
    expect(readState(b.statePath)!.entries).toEqual([]);
  });

  test("a tick fetches a configuration fixed upstream before refusing the one its clone has", () => {
    const b = board({ a: itemText("a") }, { maxThreads: 3 });
    expect(b.deps().config.dispatchError).toContain("maxThreads was removed");
    b.push((session) => {
      const loops = JSON.parse(b.fx.read(session, "loops.json"));
      delete loops.dispatch.maxThreads;
      b.fx.write(session, "loops.json", JSON.stringify(loops, null, 2));
    }, "Migrate the dispatch section");
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "STARTED a ")).toHaveLength(1);
    const still = board({ a: itemText("a") }, { maxThreads: 3 });
    expect(runTick(still.deps(), { host: HOST, init: true })).toBe(2);
    expect(still.out).toContain("ERROR=loops.json: dispatch.maxThreads was removed: worker slots are the only limit (set workers[].slots)");
  });

  test("a T3 start whose reply was lost over SSH is adopted through the project path it was started with", () => {
    const b = board({ s: itemText("s", { state: "spec-filed", assignee: "-" }) }, {}, { remote: ["worker-a"] });
    const worker = b.workers["worker-a"]!;
    // The start runs on the worker but its reply is lost, and T3 Code stops answering lists.
    worker.control({ dropReplyMatching: "--title" });
    const deps = b.deps();
    let startCalled = false;
    deps.remote = failing(deps.remote!, (text) => {
      if (text.includes("thread start")) startCalled = true;
      return startCalled && text.includes("thread list");
    });
    expect(runTick(deps, { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, "START s outcome unknown")).toHaveLength(1);
    expect(b.fake.read().threads).toHaveLength(1);
    // The project moves in configuration meanwhile; the lookup still uses the start's path.
    b.push((session) => {
      const loops = JSON.parse(b.fx.read(session, "loops.json"));
      loops.projects[HOUSEHOLD].repo = "~/elsewhere/household-app";
      b.fx.write(session, "loops.json", JSON.stringify(loops, null, 2));
    }, "Repoint the project");
    worker.control({});
    b.out.length = 0;
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "OBSERVE s ")[0]).toMatch(/^OBSERVE s adopt /);
    expect(b.fake.read().threads).toHaveLength(1);
    expect(readState(b.statePath)!.entries.map((e) => e.phase)).toEqual(["running"]);
  });

  test("the guard also refuses executables in a data repo or a root the worker lists itself", () => {
    const viaData = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS, worker: { codexBin: "~/board/tools/codex" } });
    const home = viaData.workers["worker-a"]!.home;
    mkdirSync(join(home, "board/tools"), { recursive: true });
    sh(join(home, "board"), ["init", "--quiet"]);
    writeFileSync(join(home, "board/BOARD.md"), "# Board\n");
    makeCodex(join(home, "board/tools"));
    expect(runPlan(viaData.deps(), { host: HOST })).toBe(0);
    expect(lines(viaData.out, "WORKER worker-a ")).toEqual([expect.stringContaining("dcl-guard: codex executable")]);

    const listed = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS, worker: { codexBin: "~/vendor/codex" } });
    const listedHome = listed.workers["worker-a"]!.home;
    mkdirSync(join(listedHome, "vendor"), { recursive: true });
    makeCodex(join(listedHome, "vendor"));
    expect(runPlan(listed.deps(), { host: HOST })).toBe(0);
    expect(lines(listed.out, "WORKER worker-a ")).toEqual([expect.stringContaining("reachable")]);
    writeFileSync(join(listedHome, ".config/dcl/guard-roots"), "~/work\n~/vendor\n");
    listed.out.length = 0;
    expect(runPlan(listed.deps(), { host: HOST })).toBe(0);
    expect(lines(listed.out, "WORKER worker-a ")).toEqual([expect.stringContaining("dcl-guard: codex executable")]);
  });

  test("a host without guard roots refuses every command, so it reads as unreachable", () => {
    for (const content of [null, "\n  \n"]) {
      const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
      const roots = join(b.workers["worker-a"]!.home, ".config/dcl/guard-roots");
      if (content === null) rmSync(roots);
      else writeFileSync(roots, content);
      expect(runPlan(b.deps(), { host: HOST })).toBe(0);
      expect(lines(b.out, "WORKER worker-a ")).toEqual([expect.stringContaining("dcl-guard: no guard roots")]);
      expect(lines(b.out, "START ")).toEqual([]);
    }
  });

  test("moving a project's configured root does not expose the old checkout's executables", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    const home = b.workers["worker-a"]!.home;
    mkdirSync(join(home, "work/household-app/tools"), { recursive: true });
    makeCodex(join(home, "work/household-app/tools"));
    b.push((session) => {
      const loops = JSON.parse(b.fx.read(session, "loops.json"));
      loops.projects[HOUSEHOLD].repo = "~/elsewhere/household-app";
      loops.dispatch.workers[0].codexBin = "~/work/household-app/tools/codex";
      b.fx.write(session, "loops.json", JSON.stringify(loops, null, 2));
    }, "Repoint the project and the executable");
    // plan never pulls; bring the dispatch clone up to the edited configuration.
    sh(b.clone, ["pull", "--quiet", "--ff-only"]);
    expect(lines(b.out, "WORKER ")).toEqual([]);
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "WORKER worker-a ")).toEqual([expect.stringContaining("dcl-guard: codex executable")]);
  });

  test("a directory inside some other checkout is not the project's repository", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    const home = b.workers["worker-a"]!.home;
    rmSync(join(home, "work/household-app"), { recursive: true });
    sh(join(home, "work"), ["init", "--quiet"]);
    mkdirSync(join(home, "work/household-app"));
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "SKIP a ")).toEqual([`SKIP a kind=verify project=${HOUSEHOLD} reason=no worker: worker-a: no ${HOUSEHOLD} repo`]);
  });
});

/** Several full ticks per test: under a loaded full suite they need more than bun's 5 s default. */
const PIPELINE_TICK_TIMEOUT_MS = 20_000;

describe("pipeline watch", () => {
  const RED_SHA = "a".repeat(40);
  const GREEN_SHA = "b".repeat(40);
  const SLUG = `${HOUSEHOLD}-pipeline-red-web-aaaaaaa`;
  const redStatus = JSON.stringify({
    version: 1,
    pipelines: [{ name: "web", runId: "7", branch: "main", state: "red", sha: RED_SHA, failedPhase: "prepare", summary: "unit tests failed", logUrl: "http://ci.example/runs/7/log" }],
  });
  const greenStatus = JSON.stringify({ version: 1, pipelines: [{ name: "web", runId: "8", branch: "main", state: "green", sha: GREEN_SHA }] });
  const pipeline = (extra: Record<string, unknown> = {}) => ({
    pipeline: { [HOUSEHOLD]: { statusCommand: "ci-status", claimCommand: "ci-claim {pipeline} {sha} {run} {item}", slack: { channel: "C0123456", tokenFile: "~/.bot" }, ...extra } },
  });

  interface Post {
    text: string;
    marker: string;
    oldest: string;
    thread?: string;
    broadcast: boolean;
    ts: string;
  }

  interface Calls {
    shell: string[];
    posts: Post[];
  }

  const FOUND_TS = "1700000000.999999";

  /** Edits the pipeline item on the remote board. */
  function editItem(b: ReturnType<typeof board>, change: (text: string) => string, message: string): void {
    b.push((session) => {
      const path = join(session, `items/${SLUG}.md`);
      writeFileSync(path, change(readFileSync(path, "utf8")));
    }, message);
  }

  const handling = (section: string) => (text: string) => text.replace("\n## Log\n", `\n## Pipeline handling\n${section}\n\n## Log\n`);

  function fakes(status: () => string, opts: { postFails?: boolean | ((marker: string) => boolean); found?: string[] } = {}): { calls: Calls; overrides: Partial<RunDeps> } {
    const calls: Calls = { shell: [], posts: [] };
    return {
      calls,
      overrides: {
        pipelineShell: (command) => {
          calls.shell.push(command);
          return command === "ci-status" ? { status: 0, stdout: status(), stderr: "" } : { status: 0, stdout: "", stderr: "" };
        },
        pipelinePost: (_slack, message) => {
          if (opts.postFails === true || (typeof opts.postFails === "function" && opts.postFails(message.marker))) throw new Error("slack down");
          if (opts.found?.includes(message.marker)) return { how: "found", ts: FOUND_TS };
          const ts = `1700000000.${String(calls.posts.length + 1).padStart(6, "0")}`;
          calls.posts.push({ ...message, ts });
          return { how: "posted", ts };
        },
        pipelineContains: (_project, ancestor, descendant) => ancestor === RED_SHA && descendant === GREEN_SHA,
      },
    };
  }

  test("a new red run files one item, claims the run, posts once, and the item is dispatched in the same tick", () => {
    const b = board({}, {}, { loops: pipeline() });
    const { calls, overrides } = fakes(() => redStatus);
    expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
    expect(b.out).toContain(`PIPELINE FILE ${SLUG} run=7`);
    const item = b.item(SLUG);
    expect([item.state, item.autonomy, item.project]).toEqual(["in-progress", "auto", HOUSEHOLD]);
    expect(b.read("BOARD.md")).toContain(`](items/${SLUG}.md)`);
    expect(calls.shell).toEqual(["ci-status", `ci-claim 'web' '${RED_SHA}' '7' '${SLUG}'`]);
    expect(calls.posts.map((p) => [p.marker, p.thread, p.broadcast])).toEqual([[`pipeline-watch ${SLUG} detected`, undefined, false]]);
    expect(calls.posts[0]!.text).toStartWith("🔵 FYI\nPipeline failure detected, agent is investigating.\n");
    const state = JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`));
    expect(state.events.map((e: { status: string; thread?: string; text?: string }) => [e.status, e.thread, e.text])).toEqual([["posted", calls.posts[0]!.ts, undefined]]);
    expect(readState(b.statePath)!.entries.map((e) => [e.slug, e.kind])).toEqual([[SLUG, "build"]]);
    expect(b.commits()).toContain(`File ${SLUG} (pipeline watch)`);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a filed item is not held by the quiet period, at the real commit time", () => {
    const b = board({}, {}, { loops: pipeline() });
    const { overrides } = fakes(() => redStatus);
    expect(runTick(b.deps({ ...overrides, now: () => new Date() }), { host: HOST, init: true })).toBe(0);
    expect(readState(b.statePath)!.entries.map((e) => [e.slug, e.kind])).toEqual([[SLUG, "build"]]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a pause published while the status command runs stops the watch before it writes, claims or posts", () => {
    const b = board({}, {}, { loops: pipeline() });
    const { calls, overrides } = fakes(() => redStatus);
    const shell = overrides.pipelineShell!;
    overrides.pipelineShell = (command, timeout) => {
      if (command === "ci-status") {
        b.push((session) => writeFileSync(join(session, CONTROL_FILE), controlText({ ...defaultControl(), pausedProjects: [HOUSEHOLD] })), "Pause the project");
      }
      return shell(command, timeout);
    };
    expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
    expect(existsSync(join(b.clone, `items/${SLUG}.md`))).toBe(false);
    expect(existsSync(join(b.clone, `pipeline/${HOUSEHOLD}.json`))).toBe(false);
    expect(calls.shell).toEqual(["ci-status"]);
    expect(calls.posts).toEqual([]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a pause published while a failing status command runs stops a pending post", () => {
    const b = board({}, {}, { loops: pipeline() });
    let now = new Date(Date.now() + LATER);
    const first = fakes(() => redStatus, { postFails: true });
    expect(runTick(b.deps({ ...first.overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    expect(JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`)).events[0].status).toBe("pending");
    now = new Date(now.getTime() + 11 * 60_000);
    const second = fakes(() => redStatus);
    second.overrides.pipelineShell = (command) => {
      second.calls.shell.push(command);
      b.push((session) => writeFileSync(join(session, CONTROL_FILE), controlText({ ...defaultControl(), pausedProjects: [HOUSEHOLD] })), "Pause the project");
      return { status: 1, stdout: "", stderr: "down" };
    };
    expect(runTick(b.deps({ ...second.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(second.calls.posts).toEqual([]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("an item tested while the status command fails still gets its fixed reply in the item's thread", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const first = fakes(() => redStatus);
    expect(runTick(b.deps({ ...first.overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    b.push((session) => {
      const path = join(session, `items/${SLUG}.md`);
      writeFileSync(path, readFileSync(path, "utf8").replace("state: idea", "state: tested"));
    }, "Verify the fix");
    now = new Date(now.getTime() + 11 * 60_000);
    const down = fakes(() => redStatus);
    down.overrides.pipelineShell = (command) => {
      down.calls.shell.push(command);
      return { status: 1, stdout: "", stderr: "down" };
    };
    expect(runTick(b.deps({ ...down.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(down.calls.posts.map((p) => [p.marker, p.thread])).toEqual([[`pipeline-watch ${SLUG} fixed`, first.calls.posts[0]!.ts]]);
    expect(down.calls.posts[0]!.text).toStartWith("🟢 Resolved\nFixed; verified on a green pipeline run that contains it.");
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a fixing decision posts one reply naming host and slot, once across ticks", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const { calls, overrides } = fakes(() => redStatus);
    const deps = () => b.deps({ ...overrides, now: () => now });
    expect(runTick(deps(), { host: HOST, init: true })).toBe(0);
    editItem(
      b,
      (text) => handling("decision: fixing")(text.replace("state: idea", "state: in-progress").replace('assignee: "-"', "assignee: codex-a\nexecution:\n  host: worker-a\n  worktree: /home/u/slots/slot-2")),
      "Start the fix",
    );
    for (let i = 0; i < 2; i++) {
      now = new Date(now.getTime() + 11 * 60_000);
      expect(runTick(deps(), { host: HOST })).toBe(0);
    }
    expect(calls.posts.map((p) => [p.marker, p.thread])).toEqual([
      [`pipeline-watch ${SLUG} detected`, undefined],
      [`pipeline-watch ${SLUG} fixing`, calls.posts[0]!.ts],
    ]);
    expect(calls.posts[1]!.text).toStartWith("🔵 FYI\nFix is in-progress, assigned to worker-a/slot-2. Do not try to fix in parallel.");
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a hand-off is broadcast in the thread with the agent's summary, secrets redacted", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const { calls, overrides } = fakes(() => redStatus);
    expect(runTick(b.deps({ ...overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    const summary = "What failed: deploy.\n\nkey AKIAABCDEFGHIJKLMNOP, token xoxb-1234-5678-abcdefghij, password=hunter2";
    editItem(b, (text) => handling(`decision: handoff\n${summary}`)(text.replace("state: idea", "state: blocked")), "Hand off");
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...overrides, now: () => now }), { host: HOST })).toBe(0);
    const reply = calls.posts[1]!;
    expect([reply.marker, reply.thread, reply.broadcast]).toEqual([`pipeline-watch ${SLUG} handoff`, calls.posts[0]!.ts, true]);
    expect(reply.text).toStartWith("🔴 Action needed\nAgent cannot fix autonomously, waiting for pick up by human engineer for attended session.");
    expect(reply.text).toContain("key [redacted], token [redacted], password=[redacted]");
    for (const secret of ["AKIA", "xoxb-", "hunter2"]) expect(reply.text).not.toContain(secret);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a long hand-off is split into at most three replies, in order", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const { calls, overrides } = fakes(() => redStatus);
    expect(runTick(b.deps({ ...overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    const summary = Array.from({ length: 1500 }, (_, i) => `evidence line ${i}`).join("\n");
    editItem(b, (text) => handling(`decision: handoff\n${summary}`)(text.replace("state: idea", "state: blocked")), "Hand off");
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...overrides, now: () => now }), { host: HOST })).toBe(0);
    const replies = calls.posts.slice(1);
    expect(replies.map((p) => [p.marker, p.thread, p.broadcast])).toEqual(
      [1, 2, 3].map((i) => [`pipeline-watch ${SLUG} handoff ${i}/3`, calls.posts[0]!.ts, i === 1]),
    );
    expect(replies[0]!.text).toContain("evidence line 0\n");
    expect(replies[2]!.text).toContain("(summary shortened)");
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("an item's replies go out in order: a failed fixing reply holds back the hand-off", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const ok = fakes(() => redStatus);
    expect(runTick(b.deps({ ...ok.overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    editItem(b, (text) => handling("decision: handoff\nWhy: deploy credentials")(text.replace("state: idea", "state: blocked")), "Hand off after fixing");
    // A fixing reply recorded earlier is still pending when the hand-off is recorded.
    const fixingFails = fakes(() => redStatus, { postFails: (marker) => marker.endsWith(" fixing") });
    const state = JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`));
    b.push((session) => {
      state.events.push({ slug: SLUG, pipeline: "web", event: "fixing", status: "pending", since: state.events[0].since, text: "Fix is in-progress, assigned to worker-a/slot-1. Do not try to fix in parallel." });
      writeFileSync(join(session, `pipeline/${HOUSEHOLD}.json`), `${JSON.stringify(state, null, 2)}\n`);
    }, "A pending fixing reply");
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...fixingFails.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(fixingFails.calls.posts).toEqual([]);
    now = new Date(now.getTime() + 11 * 60_000);
    const later = fakes(() => redStatus);
    expect(runTick(b.deps({ ...later.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(later.calls.posts.map((p) => p.marker)).toEqual([`pipeline-watch ${SLUG} fixing`, `pipeline-watch ${SLUG} handoff`]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("state from before threads finds its posted filed message and replies in its thread", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const ok = fakes(() => redStatus);
    expect(runTick(b.deps({ ...ok.overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    const state = JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`));
    const since = state.events[0].since;
    b.push((session) => {
      state.events = [{ slug: SLUG, pipeline: "web", event: "filed", status: "posted", since }];
      writeFileSync(join(session, `pipeline/${HOUSEHOLD}.json`), `${JSON.stringify(state, null, 2)}\n`);
      const path = join(session, `items/${SLUG}.md`);
      writeFileSync(path, readFileSync(path, "utf8").replace("state: idea", "state: blocked"));
    }, "State written before threads; the item is blocked");
    const upgraded = fakes(() => redStatus, { found: [`pipeline-watch ${SLUG} filed`] });
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...upgraded.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(upgraded.calls.posts.map((p) => [p.marker, p.thread])).toEqual([[`pipeline-watch ${SLUG} handoff`, FOUND_TS]]);
    const after = JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`));
    expect(after.events.map((e: { event: string; status: string; thread?: string; marker?: string }) => [e.event, e.status, e.thread, e.marker])).toEqual([
      ["detected", "posted", FOUND_TS, undefined],
      ["handoff", "posted", undefined, undefined],
    ]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a split reply interrupted after its first part sends only the rest, in order", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const ok = fakes(() => redStatus);
    expect(runTick(b.deps({ ...ok.overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    const summary = Array.from({ length: 1500 }, (_, i) => `evidence line ${i}`).join("\n");
    editItem(b, (text) => handling(`decision: handoff\n${summary}`)(text.replace("state: idea", "state: blocked")), "Hand off");
    const marker = (i: number) => `pipeline-watch ${SLUG} handoff ${i}/3`;
    const partial = fakes(() => redStatus, { postFails: (m) => m === marker(2) });
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...partial.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(partial.calls.posts.map((p) => p.marker)).toEqual([marker(1)]);
    const rest = fakes(() => redStatus, { found: [marker(1)] });
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...rest.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(rest.calls.posts.map((p) => p.marker)).toEqual([marker(2), marker(3)]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a reply waits for its thread; a detected message Slack already has gives the thread", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let now = new Date(Date.now() + LATER);
    const failing = fakes(() => redStatus, { postFails: (marker) => marker.endsWith(" detected") });
    expect(runTick(b.deps({ ...failing.overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    editItem(b, (text) => text.replace("state: idea", "state: blocked"), "Hand off");
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...failing.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(failing.calls.posts).toEqual([]);
    const found = fakes(() => redStatus, { found: [`pipeline-watch ${SLUG} detected`] });
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(b.deps({ ...found.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(found.calls.posts.map((p) => [p.marker, p.thread])).toEqual([[`pipeline-watch ${SLUG} handoff`, FOUND_TS]]);
    const state = JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`));
    expect(state.events.map((e: { event: string; status: string }) => [e.event, e.status])).toEqual([["detected", "posted"], ["handoff", "posted"]]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a disable published during one project's status command keeps the next project's command from running", () => {
    const both = {
      pipeline: {
        [HOUSEHOLD]: { statusCommand: "ci-status" },
        [DAYBOOK]: { statusCommand: "ci-status-daybook" },
      },
    };
    const b = board({}, {}, { loops: both });
    const { calls, overrides } = fakes(() => greenStatus);
    const shell = overrides.pipelineShell!;
    overrides.pipelineShell = (command, timeout) => {
      if (command === "ci-status") {
        b.push((session) => {
          const loops = JSON.parse(readFileSync(join(session, "loops.json"), "utf8"));
          loops.pipeline[DAYBOOK].enabled = false;
          writeFileSync(join(session, "loops.json"), `${JSON.stringify(loops, null, 2)}\n`);
        }, "Disable the daybook watch");
      }
      return shell(command, timeout);
    };
    expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
    expect(calls.shell).toEqual(["ci-status"]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a pause published during the first claim stops the second claim", () => {
    const twoRed = JSON.stringify({
      version: 1,
      pipelines: [
        { name: "web", runId: "7", branch: "main", state: "red", sha: RED_SHA, failedPhase: "prepare", summary: "unit tests failed", logUrl: "http://ci.example/runs/7/log" },
        { name: "api", runId: "9", branch: "main", state: "red", sha: GREEN_SHA, failedPhase: "prepare", summary: "build failed", logUrl: "http://ci.example/runs/9/log" },
      ],
    });
    const b = board({}, {}, { loops: pipeline({ slack: undefined }), worker: { kinds: ["verify"] } });
    const { calls, overrides } = fakes(() => twoRed);
    const shell = overrides.pipelineShell!;
    overrides.pipelineShell = (command, timeout) => {
      if (command.startsWith("ci-claim") && calls.shell.filter((c) => c.startsWith("ci-claim")).length === 0) {
        b.push((session) => writeFileSync(join(session, CONTROL_FILE), controlText({ ...defaultControl(), pausedProjects: [HOUSEHOLD] })), "Pause the project");
      }
      return shell(command, timeout);
    };
    expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
    expect(calls.shell.filter((c) => c.startsWith("ci-claim")).length).toBe(1);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a pause published during the first post stops the second post", () => {
    const b = board({}, {}, { loops: pipeline({ everyMinutes: 1440 }), worker: { kinds: ["verify"] } });
    const twoRed = JSON.stringify({
      version: 1,
      pipelines: [
        { name: "web", runId: "7", branch: "main", state: "red", sha: RED_SHA, failedPhase: "prepare", summary: "unit tests failed", logUrl: "http://ci.example/runs/7/log" },
        { name: "api", runId: "9", branch: "main", state: "red", sha: GREEN_SHA, failedPhase: "prepare", summary: "build failed", logUrl: "http://ci.example/runs/9/log" },
      ],
    });
    const { calls, overrides } = fakes(() => twoRed);
    const post = overrides.pipelinePost!;
    overrides.pipelinePost = (slack, message) => {
      if (calls.posts.length === 0) {
        b.push((session) => writeFileSync(join(session, CONTROL_FILE), controlText({ ...defaultControl(), pausedProjects: [HOUSEHOLD] })), "Pause the project");
      }
      return post(slack, message);
    };
    expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
    expect(calls.posts.length).toBe(1);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a replaced status command during a failing check stops a pending post, though Slack is unchanged", () => {
    const b = board({}, {}, { loops: pipeline() });
    let now = new Date(Date.now() + LATER);
    const first = fakes(() => redStatus, { postFails: true });
    expect(runTick(b.deps({ ...first.overrides, now: () => now }), { host: HOST, init: true })).toBe(0);
    now = new Date(now.getTime() + 11 * 60_000);
    const second = fakes(() => redStatus);
    second.overrides.pipelineShell = (command) => {
      second.calls.shell.push(command);
      b.push((session) => {
        const loops = JSON.parse(readFileSync(join(session, "loops.json"), "utf8"));
        loops.pipeline[HOUSEHOLD].statusCommand = "ci-status-v2";
        writeFileSync(join(session, "loops.json"), `${JSON.stringify(loops, null, 2)}\n`);
      }, "Replace the status command");
      return { status: 1, stdout: "", stderr: "down" };
    };
    expect(runTick(b.deps({ ...second.overrides, now: () => now }), { host: HOST })).toBe(0);
    expect(second.calls.posts).toEqual([]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("the next tick within everyMinutes runs no command; a due one files nothing new for the same run", () => {
    const b = board({}, {}, { loops: pipeline() });
    const { calls, overrides } = fakes(() => redStatus);
    let now = new Date(Date.now() + LATER);
    const deps = () => b.deps({ ...overrides, now: () => now });
    expect(runTick(deps(), { host: HOST, init: true })).toBe(0);
    expect(runTick(deps(), { host: HOST })).toBe(0);
    expect(calls.shell.filter((c) => c === "ci-status").length).toBe(1);
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(deps(), { host: HOST })).toBe(0);
    expect(calls.shell.filter((c) => c === "ci-status").length).toBe(2);
    expect(calls.posts.length).toBe(1);
    expect(lines(b.out, "PIPELINE FILE").length).toBe(1);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a failed post stays pending and is retried; a post Slack already has is not repeated", () => {
    const b = board({}, {}, { loops: pipeline({ everyMinutes: 1440 }) });
    const failing = fakes(() => redStatus, { postFails: true });
    expect(runTick(b.deps(failing.overrides), { host: HOST, init: true })).toBe(0);
    expect(b.out.some((line) => line.startsWith(`WARN pipeline ${HOUSEHOLD}: slack`))).toBe(true);
    expect(JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`)).events[0].status).toBe("pending");
    const found = fakes(() => redStatus, { found: [`pipeline-watch ${SLUG} detected`] });
    expect(runTick(b.deps(found.overrides), { host: HOST })).toBe(0);
    expect(found.calls.posts).toEqual([]);
    expect(found.calls.shell).toEqual([]);
    expect(JSON.parse(b.read(`pipeline/${HOUSEHOLD}.json`)).events[0].status).toBe("posted");
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("an idle item is dropped when a green run contains its commit", () => {
    const b = board({}, {}, { loops: pipeline(), worker: { kinds: ["verify"] } });
    let status = redStatus;
    const { calls, overrides } = fakes(() => status);
    let now = new Date(Date.now() + LATER);
    const deps = () => b.deps({ ...overrides, now: () => now });
    expect(runTick(deps(), { host: HOST, init: true })).toBe(0);
    expect(b.item(SLUG).state).toBe("idea");
    status = greenStatus;
    now = new Date(now.getTime() + 11 * 60_000);
    expect(runTick(deps(), { host: HOST })).toBe(0);
    expect(b.out).toContain(`PIPELINE DROP ${SLUG} green=bbbbbbb`);
    expect(b.item(SLUG).state).toBe("dropped");
    expect(calls.posts.map((p) => [p.marker, p.thread])).toEqual([
      [`pipeline-watch ${SLUG} detected`, undefined],
      [`pipeline-watch ${SLUG} resolved`, calls.posts[0]!.ts],
    ]);
    expect(calls.posts[1]!.text).toStartWith("🟢 Resolved\nPipeline is green again at bbbbbbb without an agent fix; closing.");
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("watch runs the pipeline watch alone: it files and posts, but starts, probes and records no dispatch work", () => {
    const b = board({}, {}, { loops: pipeline() });
    const { calls, overrides } = fakes(() => redStatus);
    expect(runWatch(b.deps(overrides), { host: HOST })).toBe(0);
    expect(b.out).toContain(`PIPELINE FILE ${SLUG} run=7`);
    expect(b.item(SLUG).state).toBe("idea");
    expect(calls.posts.map((p) => p.marker)).toEqual([`pipeline-watch ${SLUG} detected`]);
    expect(lines(b.out, "WORKER ")).toEqual([]);
    expect(lines(b.out, "START")).toEqual([]);
    expect(b.fake.read().threads).toEqual([]);
    expect(existsSync(b.statePath)).toBe(false);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("watch refuses another control host, a held lock, and obeys pause", () => {
    const b = board({}, {}, { loops: pipeline() });
    const { calls, overrides } = fakes(() => redStatus);
    expect(runWatch(b.deps(overrides), { host: "elsewhere" })).toBe(2);
    const lock = join(b.clone, ".loops-sync.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, startedAt: "2000-01-01T00:00:00.000Z", pidStart: processStartTime(process.ppid) }));
    expect(runWatch(b.deps(overrides), { host: HOST })).toBe(1);
    expect(lines(b.out, "ERROR=").at(-1)).toBe("ERROR=another sync, tick or pause holds the data repo lock");
    rmSync(lock);
    expect(runPause(b.deps(), { paused: true })).toBe(0);
    expect(runWatch(b.deps(overrides), { host: HOST })).toBe(0);
    expect(calls.shell).toEqual([]);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a failing or invalid status command is one WARN and files nothing", () => {
    const b = board({}, {}, { loops: pipeline() });
    const { overrides } = fakes(() => "{not json");
    expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
    expect(lines(b.out, `WARN pipeline ${HOUSEHOLD}`)).toEqual([`WARN pipeline ${HOUSEHOLD}: the status output is not JSON`]);
    expect(existsSync(join(b.clone, `pipeline/${HOUSEHOLD}.json`))).toBe(false);
  }, PIPELINE_TICK_TIMEOUT_MS);

  test("a disabled block, a paused project, or no block runs no command", () => {
    for (const loops of [pipeline({ enabled: false }), {}]) {
      const b = board({}, {}, { loops });
      const { calls, overrides } = fakes(() => redStatus);
      expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
      expect(calls.shell).toEqual([]);
    }
    const b = board({}, {}, { loops: pipeline() });
    expect(runPause(b.deps(), { paused: true, project: HOUSEHOLD })).toBe(0);
    const { calls, overrides } = fakes(() => redStatus);
    expect(runTick(b.deps(overrides), { host: HOST, init: true })).toBe(0);
    expect(calls.shell).toEqual([]);
  }, PIPELINE_TICK_TIMEOUT_MS);
});

describe("worker roster", () => {
  function roster(b: Board, text: string): string {
    const path = join(b.localHome, "hosts.txt");
    writeFileSync(join(b.localHome, ".config/dcl/worker-roster.json"), JSON.stringify({
      path, flags: { approved: "require", ready: "require", offline: "deny", limited: "ignore" },
    }));
    writeFileSync(path, text);
    return path;
  }

  test("plan intersects configured workers and eligible routes before probing", () => {
    const b = board({}, {}, { remote: ["worker-a", "worker-b", "worker-c", "worker-d"] });
    roster(b, [
      "# agent@worker-a worker-a approved,ready",
      "agent@worker-b worker-b approved,ready,offline",
      "agent@worker-c worker-c approved",
      "agent@worker-d worker-d limited,ready,approved # active",
      "agent@extra extra approved,ready",
    ].join("\n"));
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "WORKER ").map(line => line.split(" ")[1])).toEqual(["worker-d"]);
    for (const name of ["worker-a", "worker-b", "worker-c"]) expect(b.workers[name]!.commands()).toEqual([]);
  });

  test("excluded saved jobs retain their claims without SSH until the exact route returns", () => {
    const b = board({ a: itemText("a") }, {}, { remote: ["worker-a"], executors: CODEX_CHECKS });
    const worker = b.workers["worker-a"]!;
    worker.codex({ sessionId: "session-a", hold: true });
    const active = "agent@worker-a worker-a approved,ready";
    const path = roster(b, active);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(0);
    const calls = worker.commands();
    const entries = readState(b.statePath)!.entries;
    expect(entries).toHaveLength(1);
    writeFileSync(path, "# " + active);
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(runTick(b.deps(), { host: HOST })).toBe(0);
    writeFileSync(path, "agent@replacement worker-a approved,ready");
    expect(runStatus(b.deps())).toBe(0);
    expect(b.out.join("\n")).toContain("roster-excluded");
    expect(worker.commands()).toEqual(calls);
    expect(readState(b.statePath)!.entries).toEqual(entries);
    expect(b.item("a").execution?.host).toBe("worker-a");
    writeFileSync(path, active);
    expect(runStatus(b.deps())).toBe(0);
    expect(worker.commands().length).toBeGreaterThan(calls.length);
  });

  test("legacy local observations recheck eligibility between T3 calls", () => {
    const b = board({});
    const path = roster(b, "local " + HOST + " approved,ready");
    const entries = ["a", "b"].map(slug => ({
      slug, project: HOUSEHOLD, kind: "verify", lane: "claude", phase: "running", threadId: slug, token: "d-" + slug,
    }));
    writeFileSync(b.statePath, JSON.stringify({ version: 1, entries }));
    const starter = b.deps().starter!;
    const calls: string[] = [];
    const deps = b.deps({ starter: {
      ...starter,
      show(id) {
        calls.push(id);
        writeFileSync(path, "# controller offline");
        return starter.show(id);
      },
    } });
    expect(runStatus(deps)).toBe(2);
    expect(calls).toEqual(["a"]);
    expect(b.out.join("\n")).toContain("ERROR=worker roster changed");
  });

  test("a roster withdrawal between probes stops the next command", () => {
    const b = board({}, {}, { remote: ["worker-a", "worker-b"] });
    const path = roster(b, "agent@worker-a worker-a approved,ready\nagent@worker-b worker-b approved,ready");
    const inner = b.deps().remote!;
    const remote: Remote = {
      run(route, words, options) {
        writeFileSync(path, "# offline");
        return inner.run(route, words, options);
      },
    };
    expect(runPlan(b.deps({ remote }), { host: HOST })).toBe(2);
    expect(b.workers["worker-a"]!.commands()).toHaveLength(1);
    expect(b.workers["worker-b"]!.commands()).toEqual([]);
  });

  test("the controller must qualify too and a broken policy never disables checks", () => {
    const b = board({});
    const path = roster(b, "local " + HOST + " approved");
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "WORKER ")).toEqual([]);
    writeFileSync(path, "local " + HOST + " approved,ready");
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(lines(b.out, "WORKER ")).toHaveLength(1);
    const policy = join(b.localHome, ".config/dcl/worker-roster.json");
    writeFileSync(policy, '{"path":"/invalid","flags":{"ready":"allow"}}');
    expect(runStatus(b.deps())).toBe(2);
    rmSync(policy);
    symlinkSync(join(b.localHome, "missing"), policy);
    expect(runStatus(b.deps())).toBe(2);
  });

  test("a board requiring a roster never falls back when the policy is missing", () => {
    const b = board({}, { requireWorkerRoster: true }, { remote: ["worker-a"] });
    expect(runPlan(b.deps(), { host: HOST })).toBe(2);
    expect(runStatus(b.deps())).toBe(2);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(2);
    expect(b.workers["worker-a"]!.commands()).toEqual([]);
    expect(runWatch(b.deps(), { host: HOST })).toBe(0);
    roster(b, "agent@worker-a worker-a approved,ready");
    expect(runPlan(b.deps(), { host: HOST })).toBe(0);
    expect(b.workers["worker-a"]!.commands()).toHaveLength(2);
  });

  test("pipeline-only watches do not depend on the worker roster", () => {
    const b = board({});
    rmSync(roster(b, ""));
    expect(runWatch(b.deps(), { host: HOST })).toBe(0);
  });

  test("missing or malformed roster refuses the whole run before contact", () => {
    const b = board({}, {}, { remote: ["worker-a"] });
    const active = "agent@worker-a worker-a approved,ready";
    const path = roster(b, active);
    for (const bad of [active, "invalid row data extra", "agent@other other typo", "agent@other worker-a ready"]) {
      writeFileSync(path, active + "\n" + bad);
      expect(runPlan(b.deps(), { host: HOST })).toBe(2);
    }
    writeFileSync(path, "  \n");
    expect(runPlan(b.deps(), { host: HOST })).toBe(2);
    rmSync(path);
    expect(runTick(b.deps(), { host: HOST, init: true })).toBe(2);
    expect(b.out.join("\n")).toContain("ERROR=worker roster");
    expect(b.workers["worker-a"]!.commands()).toEqual([]);
  });
});
