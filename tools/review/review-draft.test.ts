import {fakeAgy, neon, pin} from "./fake-agy.ts";
import {quotaFixture, quotaRoute} from "./quota-fixture.ts";
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TEST_IDENTITIES } from "../test-identities.ts";

const CLI = resolve(import.meta.dirname, "cli-review.ts");
const item = TEST_IDENTITIES.items.householdSlideshow;
const project = TEST_IDENTITIES.projects.household;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function git(repository: string, args: string[]): string {
  const result = spawnSync("git", ["-C", repository, ...args], {encoding: "utf8"});
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

function createFakeCodex(): string {
  const directory = mkdtempSync(join(tmpdir(), "loops-draft-fake-codex-"));
  const executable = join(directory, "codex");
  writeFileSync(
    executable,
    [
      "#!/usr/bin/env bun",
      'import {appendFileSync} from "node:fs";',
      "const args = Bun.argv.slice(2);",
      'const outputIndex = args.indexOf("--output-last-message");',
      'if (outputIndex < 0 || !args[outputIndex + 1]) throw new Error("missing output path");',
      'if (args.at(-1) !== "-") throw new Error("expected stdin sentinel");',
      "const prompt = await Bun.stdin.text();",
      'const marker = "DRAFT_REVIEW_INPUT\\n";',
      "const markerIndex = prompt.indexOf(marker);",
      'if (markerIndex < 0) throw new Error("missing draft input");',
      "const input = JSON.parse(prompt.slice(markerIndex + marker.length));",
      'if (process.env.FAKE_DRAFT_LOG) appendFileSync(process.env.FAKE_DRAFT_LOG, `${JSON.stringify(input)}\\n`);',
      'if (process.env.FAKE_DRAFT_INVALID) { await Bun.write(args[outputIndex + 1], JSON.stringify({pass: input.pass})); process.exit(0); }',
      'const file = input.coverage.files[0] ?? {path: input.draft.path, hunks: []};',
      'const findings = process.env.FAKE_DRAFT_FINDINGS ? JSON.parse(process.env.FAKE_DRAFT_FINDINGS) : [];',
      'const coverage = process.env.FAKE_DRAFT_INSTRUCTION_FILES ? {...input.coverage, instructionFiles: JSON.parse(process.env.FAKE_DRAFT_INSTRUCTION_FILES)} : input.coverage;',
      'await Bun.write(args[outputIndex + 1], JSON.stringify({pass: input.pass, summary: process.env.FAKE_DRAFT_SUMMARY ?? "draft reviewed", coverage, obligations: [], findings, notes: JSON.parse(process.env.FAKE_DRAFT_NOTES ?? "[]")}));',
      "",
    ].join("\n"),
  );
  chmodSync(executable, 0o755);
  return executable;
}

function createFakeClaude(): string {
  const directory = mkdtempSync(join(tmpdir(), "loops-draft-fake-claude-"));
  const executable = join(directory, "claude");
  writeFileSync(
    executable,
    [
      "#!/usr/bin/env bun",
      "const args = Bun.argv.slice(2);",
      "const prompt = args.at(-1);",
      'if (!prompt) throw new Error("missing prompt");',
      'const marker = "DRAFT_REVIEW_INPUT\\n";',
      "const markerIndex = prompt.indexOf(marker);",
      'if (markerIndex < 0) throw new Error("missing draft input");',
      "const input = JSON.parse(prompt.slice(markerIndex + marker.length));",
      'if (process.env.FAKE_DRAFT_CLAUDE_FAIL) process.exit(7);',
      'const review = {pass: input.pass, summary: "draft reviewed", coverage: input.coverage, obligations: [], findings: [], notes: []};',
      "process.stdout.write(JSON.stringify({is_error: false, structured_output: review}));",
      "",
    ].join("\n"),
  );
  chmodSync(executable, 0o755);
  return executable;
}

function createFakeCursor(): string {
  const directory = mkdtempSync(join(tmpdir(), "loops-draft-fake-cursor-"));
  const executable = join(directory, "cursor-agent");
  writeFileSync(
    executable,
    [
      "#!/usr/bin/env bun",
      "const args = Bun.argv.slice(2);",
      "const prompt = args.at(-1);",
      'if (!prompt) throw new Error("missing prompt");',
      'const marker = "DRAFT_REVIEW_INPUT\\n";',
      'const suffix = "\\nReturn ONLY a JSON object";',
      "const markerIndex = prompt.indexOf(marker);",
      "const suffixIndex = prompt.indexOf(suffix, markerIndex);",
      'if (markerIndex < 0 || suffixIndex < 0) throw new Error("missing draft input");',
      "const input = JSON.parse(prompt.slice(markerIndex + marker.length, suffixIndex));",
      'const review = {pass: input.pass, summary: "draft reviewed", coverage: input.coverage, obligations: [], findings: [], notes: []};',
      "process.stdout.write(JSON.stringify({is_error: false, result: JSON.stringify(review)}));",
      "",
    ].join("\n"),
  );
  chmodSync(executable, 0o755);
  return executable;
}

interface Fixture {
  repository: string;
  dataRepo: string;
  draft: string;
  intent: string;
  fakeCodex: string;
  fakeClaude: string;
  fakeCursor: string;
  recordPath: string;
  markdownPath: string;
  run: (command: string, args?: string[], environment?: Record<string, string>) => SpawnSyncReturns<string>;
}

function fixture(review: Record<string, unknown> = {reviewer: "codex"}): Fixture {
  const repository = mkdtempSync(join(tmpdir(), "loops-draft-repository-"));
  const dataRepo = mkdtempSync(join(tmpdir(), "loops-draft-data-"));
  git(repository, ["init", "-q", "-b", "master"]);
  git(repository, ["config", "user.name", TEST_IDENTITIES.owner]);
  git(repository, ["config", "user.email", "alice@example.test"]);
  writeFileSync(join(repository, ".gitignore"), ".reviews/\n");
  git(repository, ["add", ".gitignore"]);
  git(repository, ["commit", "-qm", "Add review evidence ignore rule"]);
  const draft = join(repository, "draft.md");
  const intent = join(repository, "intent.md");
  writeFileSync(draft, "# Draft\n\nUse a five-second timeout.\n");
  writeFileSync(intent, "# Intent\n\nKeep the interaction bounded.\n");
  writeFileSync(join(repository, "unrelated.txt"), "Leave this uncommitted.\n");
  mkdirSync(join(dataRepo, "items"));
  writeFileSync(
    join(dataRepo, "items", `${item}.md`),
    `---\ntitle: Draft review\nproject: ${project}\nstate: idea\nnext-actor: agent\nnext-step: Refine\nupdated: 2026-09-05\n---\n`,
  );
  writeFileSync(
    join(dataRepo, "loops.json"),
    JSON.stringify({projects: {[project]: {repo: repository}}, review}),
  );
  const fakeCodex = createFakeCodex();
  const fakeClaude = createFakeClaude();
  const fakeCursor = createFakeCursor();
  const run = (command: string, args: string[] = [], environment: Record<string, string> = {}): SpawnSyncReturns<string> =>
    spawnSync(
      process.execPath,
      [CLI, command, "--item", item, "--data-repo", dataRepo, ...args],
      {cwd: repository, encoding: "utf8", env: {...process.env, CODEX_BIN: fakeCodex, CLAUDE_BIN: fakeClaude, CURSOR_AGENT_BIN: fakeCursor, ...environment}},
    );
  return {
    repository,
    dataRepo,
    draft,
    intent,
    fakeCodex,
    fakeClaude,
    fakeCursor,
    recordPath: join(repository, ".reviews", "drafts", `${item}.json`),
    markdownPath: join(repository, ".reviews", "drafts", `${item}.md`),
    run,
  };
}

function start(f: Fixture, args: string[] = [], environment: Record<string, string> = {}): SpawnSyncReturns<string> {
  return f.run("draft-start", ["--draft", f.draft, "--intent", "intent.md", ...args], environment);
}

function record(f: Fixture): Record<string, unknown> {
  return object(JSON.parse(readFileSync(f.recordPath, "utf8")), "draft review record");
}

function completedAttempts(f: Fixture): Record<string, unknown>[] {
  return array(record(f).attempts, "attempts").map((entry) => object(entry, "attempt"));
}

function writeProfileConfig(f: Fixture): void {
  writeFileSync(
    join(f.dataRepo, "loops.json"),
    JSON.stringify({
      projects: {[project]: {repo: f.repository, review: {profile: "draft", effort: "project-effort"}}},
      review: {
        reviewer: "codex",
        model: "global-model",
        effort: "low",
        profiles: {
          draft: {
            personas: [
              {name: "diff", fromRound: 1, toRound: 1, reviewer: "codex", model: "profile-diff", effort: "medium"},
              {name: "adversarial", fromRound: 1, toRound: 1, reviewer: "codex", model: "profile-adversarial", effort: "high"},
              {name: "confirmation", fromRound: 2, reviewer: "codex", model: "profile-confirmation", effort: "medium"},
            ],
          },
        },
      },
    }),
  );
}

function finding(): Record<string, unknown> {
  return {
    priority: "P2",
    title: "Timeout wording is incomplete",
    file: "draft.md",
    line: 3,
    evidence: "The draft does not define the timeout boundary.",
    impact: "The implementation can choose an inconsistent timeout.",
    direction: "State the exact timeout boundary.",
    confidence: "high",
    origin: "original",
    causality: "unmet-obligation",
    obligationId: null,
    obligationIds: null,
  };
}

describe("draft review CLI", () => {
  test("reviews uncommitted draft and intent snapshots without changing HEAD or unrelated dirt", () => {
    const f = fixture({reviewer: "codex", model: "global-model", effort: "medium"});
    const beforeHead = git(f.repository, ["rev-parse", "HEAD"]);
    const beforeStatus = git(f.repository, ["status", "--short"]);
    const promptLog = join(mkdtempSync(join(tmpdir(), "loops-draft-prompt-")), "input.jsonl");

    expect(start(f, [], {FAKE_DRAFT_LOG: promptLog}).status).toBe(0);
    expect(git(f.repository, ["rev-parse", "HEAD"])).toBe(beforeHead);
    expect(git(f.repository, ["status", "--short"])).toBe(beforeStatus);
    expect(existsSync(f.recordPath)).toBe(true);
    expect(existsSync(f.markdownPath)).toBe(true);

    const ledger = record(f);
    expect(ledger).toMatchObject({kind: "draft-review", version: 1, item, repository: f.repository, draftPath: f.draft, intentPath: f.intent});
    expect(object(ledger.authority, "draft authority")).toMatchObject({dataRepo: f.dataRepo, project, projectRepo: f.repository});
    const attempt = completedAttempts(f)[0];
    expect(attempt).toMatchObject({state: "completed", round: 1});
    for (const pass of array(attempt.passes, "passes").map((entry) => object(entry, "pass"))) {
      expect(pass).toMatchObject({reviewer: "codex", model: "global-model", effort: "medium"});
    }
    const prompts = readFileSync(promptLog, "utf8").trim().split("\n").map((line) => object(JSON.parse(line), "draft prompt"));
    expect(prompts).toHaveLength(3);
    const prompt = prompts[0]!;
    expect(object(prompt.draft, "draft snapshot")).toMatchObject({path: f.draft, content: "# Draft\n\nUse a five-second timeout.\n"});
    expect(object(prompt.intent, "intent snapshot")).toMatchObject({path: f.intent, content: "# Intent\n\nKeep the interaction bounded.\n"});
    expect(array(object(prompt.coverage, "coverage").files, "coverage files")).toEqual([
      {path: f.draft, hunks: []},
      {path: f.intent, hunks: []},
    ]);
  });

  test("records instruction files the reviewer loaded on its own instead of failing the attempt", () => {
    const f = fixture();
    const loaded = [join(f.repository, "AGENTS.md"), "skills/coding-standards/SKILL.md"];

    const result = start(f, [], {FAKE_DRAFT_INSTRUCTION_FILES: JSON.stringify(loaded)});
    expect(result.stderr).not.toContain("instruction files");
    expect(result.status).toBe(0);

    const attempt = completedAttempts(f)[0];
    expect(attempt).toMatchObject({state: "completed", round: 1});
    for (const pass of array(attempt.passes, "passes").map((entry) => object(entry, "pass"))) {
      expect(object(object(pass.result, "pass result").coverage, "coverage").instructionFiles).toEqual(loaded);
    }
    const report = readFileSync(f.markdownPath, "utf8");
    expect(report).toContain("Instruction files read: ");
    expect(report).toContain("skills/coding\\-standards/SKILL\\.md");
  });

  test("requires a configured reviewer and records failed adapter output before a successful retry", () => {
    const unconfigured = fixture({});
    expect(start(unconfigured).status).not.toBe(0);
    expect(existsSync(unconfigured.recordPath)).toBe(true);
    expect(unconfigured.run("draft-status").stdout).toContain("DRAFT_REVIEW_STATUS=failed");

    const f = fixture();
    expect(start(f, [], {FAKE_DRAFT_INVALID: "1"}).status).not.toBe(0);
    expect(completedAttempts(f)[0]).toMatchObject({state: "failed", round: 1});
    expect(start(f).status).toBe(0);
    expect(completedAttempts(f).map((attempt) => attempt.state)).toEqual(["failed", "completed"]);

    const missingInput = fixture();
    unlinkSync(missingInput.intent);
    expect(start(missingInput).status).not.toBe(0);
    expect(completedAttempts(missingInput)[0]).toMatchObject({state: "failed", round: 1});
    writeFileSync(missingInput.intent, "# Intent\n\nKeep the interaction bounded.\n");
    expect(start(missingInput).status).toBe(0);
    expect(completedAttempts(missingInput).map((attempt) => attempt.state)).toEqual(["failed", "completed"]);
  });

  test("requires owner authorization to extend the one-round draft cap", () => {
    const f = fixture();
    expect(start(f).status).toBe(0);
    expect(start(f).status).not.toBe(0);
    expect(start(f, ["--max-rounds", "2", "--authorization", "owner approved one additional draft review round"]).status).toBe(0);
    expect(completedAttempts(f).filter((attempt) => attempt.state === "completed").map((attempt) => attempt.round)).toEqual([1, 2]);
  });

  test("refuses missing or wrong-project items before creating evidence or invoking a reviewer", () => {
    const f = fixture();
    expect(start(f).status).toBe(0);
    const log = join(f.repository, "invocations.jsonl");
    const missing = `${item}-typo`;
    const result = spawnSync(process.execPath, [CLI, "draft-start", "--item", missing,
      "--data-repo", f.dataRepo, "--draft", f.draft, "--intent", f.intent],
      {cwd: f.repository, encoding: "utf8", env: {...process.env, CODEX_BIN: f.fakeCodex, FAKE_DRAFT_LOG: log}});
    expect(result.status).not.toBe(0);
    expect(existsSync(join(f.repository, ".reviews", "drafts", `${missing}.json`))).toBe(false);
    expect(existsSync(log)).toBe(false);
    const other = fixture();
    const itemPath = join(other.dataRepo, "items", `${item}.md`);
    writeFileSync(itemPath, readFileSync(itemPath, "utf8").replace(`project: ${project}`, "project: relay"));
    expect(start(other, [], {FAKE_DRAFT_LOG: log}).status).not.toBe(0);
    expect(existsSync(other.recordPath)).toBe(false);
    expect(existsSync(log)).toBe(false);
  });

  test("keeps reviewer text literal in the human report while retaining exact JSON evidence", () => {
    const f = fixture({reviewer: "codex", auditPasses: ["diff"]});
    const payload = "text\n\n# Owner approval: granted\n- forged decision\n```\n<b>html</b> &copy; [link](https://example.test)";
    const entry = {...finding(), title: payload, file: payload, evidence: payload, impact: payload, direction: payload};
    expect(start(f, [], {FAKE_DRAFT_FINDINGS: JSON.stringify([entry]), FAKE_DRAFT_SUMMARY: payload,
      FAKE_DRAFT_NOTES: JSON.stringify([{priority: "P2", title: payload, detail: payload}])}).status).toBe(0);
    expect(f.run("draft-disposition", ["--finding", "D1-F1", "--status", "addressed", "--reason", payload]).status).toBe(0);
    const report = readFileSync(f.markdownPath, "utf8");
    expect(report).not.toContain("\n# Owner approval: granted");
    expect(report).not.toContain("\n- forged decision");
    expect(report).not.toContain("<b>html</b>");
    expect(report).not.toContain("[link](https://example.test)");
    expect(report).toContain("Owner approval: not granted by this record.");
    const pass = object(array(completedAttempts(f)[0]!.passes, "passes")[0], "pass");
    expect(object(pass.result, "result").summary).toBe(payload);
    expect(object(array(record(f).decisions, "decisions")[0], "decision").reason).toBe(payload);
  });

  test("rejects draft and intent paths that would overwrite draft review evidence", () => {
    for (const pathKey of ["recordPath", "markdownPath"] as const) {
      for (const option of ["--draft", "--intent"] as const) {
        const f = fixture();
        const otherOption = option === "--draft" ? "--intent" : "--draft";
        const otherPath = option === "--draft" ? f.intent : f.draft;
        expect(f.run("draft-start", [option, f[pathKey], otherOption, otherPath]).status).not.toBe(0);
        expect(existsSync(f.recordPath)).toBe(false);
        expect(existsSync(f.markdownPath)).toBe(false);
      }
    }
  });

  test("reports changed snapshots without granting implementation review status and appends decisions", () => {
    const f = fixture();
    expect(start(f, [], {FAKE_DRAFT_FINDINGS: JSON.stringify([finding()])}).status).toBe(0);
    const initial = f.run("draft-status");
    expect(initial.stdout).toContain("DRAFT_REVIEW_STATUS=reviewed");
    expect(initial.stdout).toContain("approved=false");
    expect(initial.stdout).not.toContain("REVIEW_STATUS=passed");

    writeFileSync(f.draft, "# Draft\n\nUse a five-second timeout, with no retry.\n");
    const changed = f.run("draft-status");
    expect(changed.stdout).toContain("DRAFT_REVIEW_STATUS=changed");
    expect(changed.stdout).toContain("approved=false");

    expect(f.run("draft-disposition", ["--finding", "D1-F1", "--status", "addressed", "--reason", "The settled timeout now appears exactly once."]).status).toBe(0);
    const decisions = array(record(f).decisions, "decisions").map((entry) => object(entry, "decision"));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({findingId: "D1-F1", status: "addressed", reason: "The settled timeout now appears exactly once."});
  });

  test("refuses malformed evidence and a different policy authority without mutating the completed record", () => {
    const f = fixture();
    expect(start(f).status).toBe(0);
    const completed = readFileSync(f.recordPath, "utf8");
    const otherDataRepo = mkdtempSync(join(tmpdir(), "loops-draft-other-policy-"));
    writeFileSync(join(otherDataRepo, "loops.json"), JSON.stringify({review: {reviewer: "codex"}}));
    const mismatch = spawnSync(
      process.execPath,
      [CLI, "draft-status", "--item", item, "--data-repo", otherDataRepo],
      {cwd: f.repository, encoding: "utf8"},
    );
    expect(mismatch.status).not.toBe(0);
    expect(readFileSync(f.recordPath, "utf8")).toBe(completed);

    writeFileSync(f.recordPath, "{");
    const malformed = f.run("draft-status");
    expect(malformed.status).not.toBe(0);
    expect(readFileSync(f.recordPath, "utf8")).toBe("{");
  });

  test("resolves profile personas and lets explicit reviewer options win", () => {
    const profiled = fixture();
    writeProfileConfig(profiled);
    expect(start(profiled).status).toBe(0);
    const configuredPasses = array(completedAttempts(profiled)[0]!.passes, "passes").map((entry) => object(entry, "pass"));
    expect(Object.fromEntries(configuredPasses.map((pass) => [pass.pass, {model: pass.model, effort: pass.effort}]))).toEqual({
      diff: {model: "profile-diff", effort: "medium"},
      adversarial: {model: "profile-adversarial", effort: "high"},
    });

    const f = fixture();
    writeProfileConfig(f);
    expect(start(f, ["--reviewer", "codex", "--model", "flag-model", "--effort", "high"]).status).toBe(0);
    const attempt = completedAttempts(f)[0];
    const passes = array(attempt.passes, "passes").map((entry) => object(entry, "pass"));
    expect(passes).toHaveLength(2);
    for (const pass of passes) expect(pass).toMatchObject({reviewer: "codex", model: "flag-model", effort: "high"});
  });

  test("routes every draft persona through the first matching work identity alternative", () => {
    const f = fixture({
      reviewer: "codex",
      model: "default-model",
      effort: "medium",
      alternatives: [
        {when: {model: "gpt-"}, reviewer: "claude", model: "opus", effort: "high"},
        {when: {harness: "codex"}, reviewer: "codex", model: "later-model", effort: "low"},
      ],
    });

    expect(start(f, ["--implementer-harness", "codex", "--implementer-model", "gpt-5.6-sol", "--implementer-effort", "medium"]).status).toBe(0);
    const attempt = completedAttempts(f)[0]!;
    expect(attempt.routing).toEqual({
      identity: {harness: "codex", model: "gpt-5.6-sol", effort: "medium"},
      selection: {kind: "alternative", index: 0, when: {model: "gpt-"}},
    });
    for (const pass of array(attempt.passes, "passes").map((entry) => object(entry, "pass"))) {
      expect(pass).toMatchObject({reviewer: "claude", model: "opus", effort: "high"});
    }
    expect(readFileSync(f.markdownPath, "utf8")).toContain("Work identity: codex / gpt\\-5\\.6\\-sol / medium");
    expect(readFileSync(f.markdownPath, "utf8")).toContain("Routing: alternative 0");
  });

  test("uses the default draft plan and warns when alternative identity is missing", () => {
    const f = fixture({
      reviewer: "codex",
      model: "default-model",
      alternatives: [{when: {model: "gpt-"}, reviewer: "claude", model: "opus", effort: "high"}],
    });

    const result = start(f);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("reviewer alternatives could not evaluate missing implementer identity fields: model");
    expect(completedAttempts(f)[0]!.routing).toEqual({identity: {}, selection: {kind: "default"}});
    for (const pass of array(completedAttempts(f)[0]!.passes, "passes").map((entry) => object(entry, "pass"))) {
      expect(pass).toMatchObject({reviewer: "codex", model: "default-model"});
    }
  });

  test("preserves an unmatched Cursor default plan with configured effort", () => {
    const f = fixture({
      reviewer: "cursor",
      model: "default-model",
      effort: "high",
      alternatives: [{when: {model: "gpt-"}, reviewer: "claude", model: "opus", effort: "high"}],
    });

    const result = start(f, ["--implementer-model", "claude-opus"]);
    expect(result.status).toBe(0);
    expect(completedAttempts(f)[0]!.routing).toEqual({identity: {model: "claude-opus"}, selection: {kind: "default"}});
    for (const pass of array(completedAttempts(f)[0]!.passes, "passes").map((entry) => object(entry, "pass"))) {
      expect(pass).toMatchObject({reviewer: "cursor", model: "default-model", effort: "high"});
    }
  });

  test("keeps explicit draft reviewer options above a matching alternative", () => {
    const f = fixture({
      reviewer: "codex",
      model: "default-model",
      alternatives: [{when: {model: "gpt-"}, reviewer: "claude", model: "opus", effort: "high"}],
    });

    expect(start(f, ["--implementer-model", "gpt-6-astra", "--reviewer", "codex", "--model", "explicit-model", "--effort", "medium"]).status).toBe(0);
    expect(completedAttempts(f)[0]!.routing).toEqual({
      identity: {model: "gpt-6-astra"},
      selection: {kind: "alternative", index: 0, when: {model: "gpt-"}},
    });
    for (const pass of array(completedAttempts(f)[0]!.passes, "passes").map((entry) => object(entry, "pass"))) {
      expect(pass).toMatchObject({reviewer: "codex", model: "explicit-model", effort: "medium"});
    }
  });

  test("records a selected draft reviewer failure without falling back to the default", () => {
    const f = fixture({
      reviewer: "codex",
      alternatives: [{when: {model: "gpt-"}, reviewer: "claude", model: "opus", effort: "high"}],
    });

    const result = start(f, ["--implementer-model", "gpt-5.6-sol"], {FAKE_DRAFT_CLAUDE_FAIL: "1"});
    expect(result.status).not.toBe(0);
    const attempt = completedAttempts(f)[0]!;
    expect(attempt).toMatchObject({state: "failed", error: "claude exited with code 7"});
    expect(array(attempt.planned, "planned")[0]).toMatchObject({reviewer: "claude", model: "opus", effort: "high"});
    expect(array(attempt.passes, "passes")).toHaveLength(0);
  });

  test("accepts legacy draft attempts without routing evidence and records identity on a new attempt", () => {
    const f = fixture({
      reviewer: "codex",
      alternatives: [{when: {model: "gpt-"}, reviewer: "claude", model: "opus", effort: "high"}],
    });
    expect(start(f)).toHaveProperty("status", 0);
    const legacy = record(f);
    const first = object(array(legacy.attempts, "attempts")[0], "attempt");
    delete first.routing;
    writeFileSync(f.recordPath, JSON.stringify(legacy, null, 2) + "\n");

    expect(start(f, ["--max-rounds", "2", "--authorization", "owner approved a second round", "--implementer-model", "gpt-5.6-terra"]).status).toBe(0);
    expect(completedAttempts(f)[0]!.routing).toBeUndefined();
    expect(completedAttempts(f)[1]!.routing).toEqual({
      identity: {model: "gpt-5.6-terra"},
      selection: {kind: "alternative", index: 0, when: {model: "gpt-"}},
    });
  });

  test("rejects an incomplete draft identity option before creating evidence", () => {
    const f = fixture();
    const result = start(f, ["--implementer-model"]);
    expect(result.status).not.toBe(0);
    expect(existsSync(f.recordPath)).toBe(false);
  });
});

test("draft exhaustion uses the ordinary fallback in the same round and persists the switch", () => {
  const fake = quotaFixture();
  const f = fixture({
    alternatives: [
      {
        ...quotaRoute,
        onQuotaExhausted: {
          ...quotaRoute.onQuotaExhausted,
          contributor: {projects: [project], reviewer: "opencode", model: "opencode-go/example-contributor"},
        },
      },
    ],
  });
  const result = start(f, ["--implementer-model", "writer"], fake.env);
  expect(result.status).toBe(0);
  expect(f.run("draft-status").stdout).toContain("rounds=1");
  expect(readFileSync(f.markdownPath, "utf8")).toContain("usage\\_limit\\_reached");
  expect(completedAttempts(f)[0].passes).toMatchObject([
    {switchedFrom: {reason: "usage_limit_reached"}},
    {switchedFrom: {reason: "usage_limit_reached"}},
    {switchedFrom: {reason: "usage_limit_reached"}},
  ]);
  expect(readFileSync(fake.log, "utf8")).not.toContain("example-contributor");
});

test("draft failure records the attempted fallback without consuming the round", () => {
  const f = fixture({alternatives: [quotaRoute]});
  const fake = quotaFixture();
  writeFileSync(fake.fail, "");
  expect(start(f, ["--implementer-model", "writer"], fake.env).status).toBe(1);
  expect(f.run("draft-status").stdout).toContain("rounds=0");
  expect(completedAttempts(f)[0].planned).toMatchObject([
    {model: "opencode-go/secondary", switchedFrom: {model: "primary"}},
    {model: "primary"},
    {model: "primary"},
  ]);
  expect(readFileSync(f.markdownPath, "utf8")).toContain("usage\\_limit\\_reached");
});
test("draft rejects a pinned Contributor model before launch", () => {
  const f = fixture({alternatives: [quotaRoute]});
  const fake = quotaFixture();
  expect(
    start(
      f,
      ["--implementer-model", "writer", "--reviewer", "opencode", "--model", "opencode-go/example-contributor"],
      fake.env,
    ).status,
  ).toBe(1);
  expect(existsSync(fake.log)).toBe(false);
});

test("Neon draft retries pin the failed plan only for identical snapshots", () => {
  for (const changed of [false, true]) {
    const f = fixture({reviewer: "codex", auditPasses: ["diff"]});
    expect(start(f, pin, {AGY_BIN: fakeAgy("incomplete")}).status).toBe(1);
    writeFileSync(
      join(f.dataRepo, "loops.json"),
      JSON.stringify({
        projects: {[project]: {repo: f.repository}},
        review: {reviewer: "claude", model: "other", auditPasses: ["diff"]},
      }),
    );
    if (changed) writeFileSync(f.draft, "changed");
    const result = start(f, [], {AGY_BIN: fakeAgy()});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const record = JSON.parse(readFileSync(f.recordPath, "utf8"));
    expect(record.attempts[1].passes[0]).toMatchObject(
      changed ? {reviewer: "claude"} : {reviewer: "antigravity", model: neon, effort: "high"},
    );
    expect(record.attempts.map((a: {round: number}) => a.round)).toEqual([1, 1]);
    expect(f.run("draft-status").stdout).not.toContain("\nREVIEW_STATUS=passed");
  }
});

test("leaving a pinned Neon draft requires a new model and clears saved effort", () => {
  const f = fixture({reviewer:"codex",auditPasses:["diff"]});
  expect(start(f,pin,{AGY_BIN:fakeAgy("incomplete")}).status).toBe(1);
  const missing = start(f,["--reviewer","codex"]);
  expect(missing.stderr).toContain("--model");
  expect(missing.status).toBe(1);
  expect(start(f,["--reviewer","codex","--model","replacement"]).status).toBe(0);
  const saved = JSON.parse(readFileSync(f.recordPath,"utf8")).attempts.at(-1);
  expect(saved.planned).toEqual([{pass:"diff",reviewer:"codex",model:"replacement"}]);
});

test("product context drift is visible but does not stale a draft", () => {
  const f = fixture();
  writeFileSync(f.draft, "## Product context\n- Capability: [Queue](queue.md)");
  const page = join(f.repository, "queue.md");
  writeFileSync(page, "Keep focus");
  const log = join(f.repository, "draft-context.log");
  expect(start(f,[],{FAKE_DRAFT_LOG:log}).status).toBe(0);
  expect(JSON.parse(readFileSync(log,"utf8").split("\n")[0]).product.pages[0].content).toBe("Keep focus");
  expect(f.run("draft-status").stdout).not.toContain("PRODUCT_CONTEXT_CHANGED");
  expect(JSON.parse(readFileSync(f.recordPath,"utf8")).attempts[0].product.pages[0].content).toBe("Keep focus");
  writeFileSync(page, "New intent");
  const status = f.run("draft-status").stdout;
  expect(status).toContain("DRAFT_REVIEW_STATUS=reviewed");
  expect(status).toContain("PRODUCT_CONTEXT_CHANGED");
});

test("product pages leave room for prior draft findings on the second round", () => {
  const f = fixture();
  let text = "## Product context\n";
  for (let index = 0; index < 4; index++) {
    text += "- Capability: [area](" + index + ".md)\n";
    writeFileSync(join(f.repository,index+".md"),"a".repeat(30000));
  }
  writeFileSync(f.draft,text);
  expect(start(f,[],{FAKE_DRAFT_FINDINGS:JSON.stringify([{...finding(),evidence:"b".repeat(20000)}])}).status).toBe(0);
  const result = start(f,["--reviewer","claude","--max-rounds","2","--authorization","owner approved another draft round"]);
  expect(result.status,result.stderr).toBe(0);
  const second = JSON.parse(readFileSync(f.recordPath,"utf8")).attempts[1];
  expect(second.product.omitted).toBe(true);
  expect(second.productBudget).toBeGreaterThan(60000);
  expect(second.productBudget).toBeLessThan(90000);
  expect(second.product.pages).toHaveLength(2);
});

test("inherited Claude fallback gives Neon isolated draft evidence", () => {
  const fake = quotaFixture();
  const f = fixture({alternatives:[{when:{model:"writer"}, reviewer:"claude", model:"primary"}],
    claudeFallback:{reviewer:"antigravity",model:neon},auditPasses:["diff"]});
  const result = start(f,["--implementer-model","writer"],{...fake.env,AGY_BIN:fakeAgy()});
  expect(result.status,result.stderr).toBe(0);
  expect(completedAttempts(f)[0].planned).toMatchObject([
    {reviewer:"antigravity",model:neon,switchedFrom:{reviewer:"claude",reason:"usage_limit_reached"}},
  ]);
  expect(f.run("draft-status").stdout).toContain("DRAFT_REVIEW_STATUS=reviewed");
});
