import {fakeAgy, neon, pin} from "./fake-agy.ts";
import {quotaFixture, quotaRoute} from "./quota-fixture.ts";
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {TEST_IDENTITIES} from "../test-identities.ts";
import { DEFAULT_REVIEW_MAX_ROUNDS } from "../config.ts";
import {
  addReviewRound,
  carryForwardDispositions,
  createReviewLedger,
  recordDisposition,
  supersedeLedgerBase,
} from "./review-ledger.ts";
import { reviewEvidencePaths } from "./review-status.ts";

const CLI = resolve(import.meta.dirname, "cli-review.ts");

function git(repository: string, args: string[]): string {
  const result = spawnSync("git", ["-C", repository, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  return result.stdout.trim();
}

function patchId(repository: string, commit: string): string {
  const patch = spawnSync("git", ["-C", repository, "show", "--pretty=format:", "--patch", commit], {
    encoding: "utf8",
  });
  if (patch.status !== 0) throw new Error(patch.stderr || "git show failed");
  const identity = spawnSync("git", ["patch-id", "--stable"], {encoding: "utf8", input: patch.stdout});
  if (identity.status !== 0) throw new Error(identity.stderr || "git patch-id failed");
  return identity.stdout.trim().split(/\s+/)[0];
}

function createRepository(): { repository: string; headSha: string } {
  const repository = mkdtempSync(`${tmpdir()}/loops-review-status-`);
  git(repository, ["init", "-q", "-b", "feature/review-receipt"]);
  git(repository, ["config", "user.email", "test@example.com"]);
  git(repository, ["config", "user.name", "Test"]);
  writeFileSync(`${repository}/change.txt`, "review me\n");
  git(repository, ["add", "change.txt"]);
  git(repository, ["commit", "-q", "-m", "Add change"]);
  return { repository, headSha: git(repository, ["rev-parse", "HEAD"]) };
}

function createReviewRepository(): { repository: string; baseSha: string; headSha: string } {
  const repository = mkdtempSync(`${tmpdir()}/loops-review-start-`);
  git(repository, ["init", "-q", "-b", "master"]);
  git(repository, ["config", "user.email", "test@example.com"]);
  git(repository, ["config", "user.name", "Test"]);
  writeFileSync(`${repository}/base.txt`, "base\n");
  git(repository, ["add", "base.txt"]);
  git(repository, ["commit", "-q", "-m", "Add base"]);
  const baseSha = git(repository, ["rev-parse", "HEAD"]);
  git(repository, ["switch", "-q", "-c", "feature/review-receipt"]);
  writeFileSync(`${repository}/change.txt`, "review me\n");
  git(repository, ["add", "change.txt"]);
  git(repository, ["commit", "-q", "-m", "Add change"]);
  return { repository, baseSha, headSha: git(repository, ["rev-parse", "HEAD"]) };
}

/** A range whose diff exceeds spawnSync's 1 MiB default maxBuffer. Written as one large file so
 * the repo stays cheap to build; what matters is the size of `git diff base..head`. */
function createLargeDiffRepository(): { repository: string; baseSha: string; headSha: string } {
  const repository = mkdtempSync(`${tmpdir()}/loops-review-large-`);
  git(repository, ["init", "-q", "-b", "master"]);
  git(repository, ["config", "user.email", "test@example.com"]);
  git(repository, ["config", "user.name", "Test"]);
  writeFileSync(`${repository}/base.txt`, "base\n");
  git(repository, ["add", "base.txt"]);
  git(repository, ["commit", "-q", "-m", "Add base"]);
  const baseSha = git(repository, ["rev-parse", "HEAD"]);
  git(repository, ["switch", "-q", "-c", "feature/review-receipt"]);
  // ~1.6 MiB of added lines: comfortably past the 1 MiB default, well under the 16 MiB ceiling.
  let big = "";
  for (let line = 0; line < 40_000; line += 1) big += `line ${line} ${"x".repeat(32)}\n`;
  writeFileSync(`${repository}/big.txt`, big);
  git(repository, ["add", "big.txt"]);
  git(repository, ["commit", "-q", "-m", "Add a large file"]);
  return { repository, baseSha, headSha: git(repository, ["rev-parse", "HEAD"]) };
}

function createReviewDataRepo(maxRounds: number, metadataPaths: string[] = []): string {
  const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
  writeFileSync(
    `${dataRepo}/loops.json`,
    `${JSON.stringify({
      review: {
        reviewer: "codex",
        maxRounds,
        ...(metadataPaths.length > 0 ? {metadataPaths} : {}),
      },
    })}\n`,
  );
  return dataRepo;
}

function createPersonaDataRepo(extraReview: Record<string, unknown> = {}): string {
  const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-personas-`);
  writeFileSync(
    `${dataRepo}/loops.json`,
    `${JSON.stringify({
      review: {
        reviewer: "codex",
        maxRounds: 5,
        personas: [
          {name: "diff", fromRound: 1, toRound: 1, model: "sol-model", effort: "high"},
          {name: "adversarial", fromRound: 1, toRound: 1, model: "sol-model", effort: "high"},
          {name: "confirmation", fromRound: 2, model: "terra-model", effort: "medium"},
        ],
        ...extraReview,
      },
    })}\n`,
  );
  return dataRepo;
}

function readItemLedger(repository: string, item: string): any {
  const paths = reviewEvidencePaths(repository, git(repository, ["branch", "--show-current"]), item);
  return JSON.parse(readFileSync(paths.jsonPath, "utf8"));
}

function createFakeCodex(): string {
  const directory = mkdtempSync(`${tmpdir()}/loops-fake-codex-`);
  const executable = `${directory}/codex`;
  writeFileSync(
    executable,
    [
      "#!/usr/bin/env bun",
      'import { appendFileSync } from "node:fs";',
      "const args = Bun.argv.slice(2);",
      'const outputIndex = args.indexOf("--output-last-message");',
      'if (outputIndex < 0 || !args[outputIndex + 1]) throw new Error("missing output path");',
      // Faithful to the real contract: codex takes `-` and reads instructions from stdin,
      // so the prompt never appears in argv. Asserting the `-` here keeps this fake from
      // silently passing if the caller ever puts the prompt back on the command line -
      // which is what hit MAX_ARG_STRLEN (E2BIG) on a large diff.
      'if (args.at(-1) !== "-") throw new Error("expected the stdin sentinel as the last arg");',
      "const prompt = await Bun.stdin.text();",
      'const inputLine = prompt.split("\\n").find((line) => line.startsWith("AUDIT_INPUT="));',
      'if (!inputLine) throw new Error("missing audit input");',
      'const audit = JSON.parse(inputLine.slice("AUDIT_INPUT=".length));',
      'const schema = await Bun.file(args[args.indexOf("--output-schema") + 1]).json();',
      'const item = schema.properties.obligations.items;',
      'for (const id of audit.requiredObligationIds) {',
      '  const type = audit.obligations.find(o => o.findingId === id).type;',
      '  const branch = (item.anyOf ?? [item]).find(b => b.properties.findingId.enum?.includes(id));',
      '  const choices = branch?.properties.status.enum;',
      '  const terminal = type === "documentation" ? "documented" : "fixed";',
      '  if (!choices?.includes(terminal) || choices.length !== 3) throw new Error("wrong obligation choices for " + id);',
      '}',
      'if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, `${audit.pass}\\n`);',
      'if (process.env.FAKE_CODEX_TRACE) appendFileSync(process.env.FAKE_CODEX_TRACE, `${audit.pass} start ${Date.now()}\\n`);',
      'if (process.env.FAKE_CODEX_SLEEP_MS) await new Promise((done) => setTimeout(done, Number(process.env.FAKE_CODEX_SLEEP_MS)));',
      'if (process.env.FAKE_FAIL_PASS && process.env.FAKE_FAIL_PASS === audit.pass) { if (process.env.FAKE_CODEX_TRACE) appendFileSync(process.env.FAKE_CODEX_TRACE, `${audit.pass} failed ${Date.now()}\\n`); process.exit(1); }',
      'let covered = process.env.FAKE_SKIP_FILE && (!process.env.FAKE_SKIP_FILE_PASS || process.env.FAKE_SKIP_FILE_PASS === audit.pass) ? audit.manifest.files.slice(0, -1) : audit.manifest.files;',
      // Faithful to a compliant reviewer on a remediation round: the prompt embeds
      // remediationFiles and instructs auditing that range, so coverage comes back with
      // those hunks unioned in (measured with codex/gpt-5.6-terra, 2026-08-09).
      'if (process.env.FAKE_UNION_REMEDIATION) covered = covered.map((file) => { const extra = (audit.manifest.remediationFiles ?? []).find((r) => r.path === file.path); return extra ? { path: file.path, hunks: [...new Set([...extra.hunks, ...file.hunks])] } : file; });',
      // Faithful to a compliant reviewer: the prompt names every metadata file and asks for
      // it to be inspected, so coverage comes back including them. The validator must permit
      // that - rejecting it invalidated rounds that had found nothing wrong.
      'const files = [...covered, ...(audit.manifest.metadataFiles ?? [])];',
      // Typed statuses mirror a compliant reviewer: remediation obligations classify
      // fixed, documentation obligations documented, unless a test overrides either.
      'const obligationStatusFor = (obligation) => obligation.type === "documentation" ? (process.env.FAKE_DOC_STATUS ?? "documented") : (process.env.FAKE_OBLIGATION_STATUS ?? "fixed");',
      'const obligations = audit.requiredObligationIds.length > 0 ? audit.obligations.map((obligation) => ({ findingId: obligation.findingId, status: obligationStatusFor(obligation), evidence: "verified" })) : [];',
      'const findings = process.env.FAKE_FINDINGS_JSON ? JSON.parse(process.env.FAKE_FINDINGS_JSON) : [];',
      'const notes = process.env.FAKE_NOTES_JSON ? JSON.parse(process.env.FAKE_NOTES_JSON) : [];',
      'await Bun.write(args[outputIndex + 1], JSON.stringify({ pass: audit.pass, summary: "clean", coverage: { files, instructionFiles: audit.manifest.instructionFiles, callsites: [] }, obligations, findings, notes }));',
      'if (process.env.FAKE_CODEX_TRACE) appendFileSync(process.env.FAKE_CODEX_TRACE, `${audit.pass} end ${Date.now()}\\n`);',
      "",
    ].join("\n"),
  );
  chmodSync(executable, 0o755);
  return executable;
}

function createFakeClaude(): string {
  const directory = mkdtempSync(`${tmpdir()}/loops-fake-claude-`);
  const executable = `${directory}/claude`;
  writeFileSync(
    executable,
    [
      "#!/usr/bin/env bun",
      'import {appendFileSync} from "node:fs";',
      "const args = Bun.argv.slice(2);",
      "const prompt = args.at(-1);",
      'if (!prompt) throw new Error("missing prompt");',
      'const inputLine = prompt.split("\\n").find((line) => line.startsWith("AUDIT_INPUT="));',
      'if (!inputLine) throw new Error("missing audit input");',
      'const audit = JSON.parse(inputLine.slice("AUDIT_INPUT=".length));',
      'if (process.env.FAKE_CLAUDE_ARGS) appendFileSync(process.env.FAKE_CLAUDE_ARGS, `${JSON.stringify({pass: audit.pass, model: args[args.indexOf("--model") + 1], effort: args[args.indexOf("--effort") + 1]})}\\n`);',
      'if (process.env.FAKE_CLAUDE_FAIL) process.exit(1);',
      'const review = {pass: audit.pass, summary: "clean", coverage: {files: [...audit.manifest.files, ...(audit.manifest.metadataFiles ?? [])], instructionFiles: audit.manifest.instructionFiles, callsites: []}, obligations: [], findings: process.env.FAKE_FINDINGS_JSON ? JSON.parse(process.env.FAKE_FINDINGS_JSON) : [], notes: []};',
      'process.stdout.write(JSON.stringify({is_error: false, structured_output: review}));',
      "",
    ].join("\n"),
  );
  chmodSync(executable, 0o755);
  return executable;
}

function runStart(
  repository: string,
  dataRepo: string,
  item: string,
  baseRef = "master",
  extraEnv: Record<string, string> = {},
  extraArgs: string[] = [],
) {
  mkdirSync(`${dataRepo}/items`, {recursive: true});
  const itemPath = `${dataRepo}/items/${item}.md`;
  if (!existsSync(itemPath)) {
    writeFileSync(itemPath, `---\ntitle: Review test\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\nnext-actor: agent\nnext-step: Review\nupdated: 2026-07-23\n---\n`);
  }
  return spawnSync(
    "bun",
    ["run", CLI, "start", "--item", item, "--base", baseRef, "--data-repo", dataRepo, ...extraArgs],
    {
      cwd: repository,
      encoding: "utf8",
      env: { ...process.env, CODEX_BIN: createFakeCodex(), ...extraEnv },
    },
  );
}

/** Writes the tracked item with an explicit `links:` block, so a test can pin how a
 * link is resolved rather than relying on runStart's link-less default. */
function writeItemWithLinks(dataRepo: string, item: string, links: Record<string, string>): void {
  mkdirSync(`${dataRepo}/items`, {recursive: true});
  const linkLines = Object.entries(links)
    .map(([key, value]) => `  ${key}: ${value}`)
    .join("\n");
  writeFileSync(
    `${dataRepo}/items/${item}.md`,
    `---\ntitle: Review test\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\n` +
      `next-actor: agent\nnext-step: Review\nupdated: 2026-07-23\nlinks:\n${linkLines}\n---\n`,
  );
}

function runStatus(repository: string, item?: string, cwd = repository, dataRepo?: string) {
  return spawnSync("bun", [
    "run",
    CLI,
    "status",
    ...(item ? ["--item", item] : []),
    ...(dataRepo ? ["--data-repo", dataRepo] : []),
  ], {
    cwd,
    encoding: "utf8",
  });
}

function runDisposition(
  repository: string,
  item: string,
  findingId: string,
  status: string,
  reason: string,
  extraArgs: string[] = [],
  extraEnv: Record<string, string> = {},
) {
  return spawnSync(
    "bun",
    ["run", CLI, "disposition", "--item", item, "--finding", findingId, "--status", status, "--reason", reason, ...extraArgs],
    { cwd: repository, encoding: "utf8", env: {...process.env, ...extraEnv} },
  );
}

/** A finding the fake reviewer reports, satisfying the response schema. */
function fakeFinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    priority: "P2",
    title: "Lock loss on crash",
    file: "change.txt",
    line: 1,
    evidence: "lock file survives a crash",
    impact: "next writer waits forever",
    direction: "document or fix the recovery path",
    confidence: "high",
    origin: "original",
    causality: "introduced",
    obligationId: null,
    obligationIds: null,
    ...overrides,
  };
}

function followUpItemText(sourceItem: string, findingId: string, state = "idea", includeContext = true): string {
  return (
    `---\ntitle: Repair the crash lock\nproject: test\nstate: ${state}\nassignee: "-"\nautonomy: auto\n` +
    `next-actor: agent\nnext-step: Investigate the review finding\nupdated: 2026-08-23\n---\n\n` +
    `Review source: \`${sourceItem}#${findingId}\`\n` +
    (includeContext
      ? "Review finding: Lock loss on crash\n" +
        "Review location: `change.txt:1`\n" +
        "Review evidence: lock file survives a crash\n" +
        "Review impact: next writer waits forever\n" +
        "Review direction: document or fix the recovery path\n"
      : "")
  );
}

function commitDataRepo(dataRepo: string, message: string): void {
  if (!existsSync(`${dataRepo}/.git`)) {
    git(dataRepo, ["init", "-q", "-b", "master"]);
    git(dataRepo, ["config", "user.email", "test@example.com"]);
    git(dataRepo, ["config", "user.name", "Test"]);
  }
  git(dataRepo, ["add", "."]);
  git(dataRepo, ["commit", "-q", "-m", message]);
}

function readLedgerJson(repository: string, item: string): any {
  const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
  return JSON.parse(readFileSync(paths.jsonPath, "utf8"));
}

describe("cli-review status", () => {
  test("prints passed evidence for a clean current-HEAD review", () => {
    const { repository, headSha } = createRepository();
    const paths = reviewEvidencePaths(repository, "feature/review-receipt");
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    const ledger = addReviewRound(
      createReviewLedger({ branch: "feature/review-receipt", baseRef: "master", baseSha: "base" }),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-19T12:00:00Z",
        review: { summary: "clean", findings: [] },
      },
    );
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);

    const result = runStatus(repository);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(
      `REVIEW_STATUS=passed model="codex (default)" epoch=1 rounds=1 total_rounds=1 residual_notes=0 head=${headSha} ledger=${relative(repository, paths.markdownPath)}\nREVIEW_LINE=REVIEW: PASSED - codex (default), 1 round`,
    );
  });

  test("selects item-scoped evidence when a persistent branch is reused", () => {
    const { repository, headSha } = createRepository();
    const firstPaths = reviewEvidencePaths(repository, "feature/review-receipt", "first-item");
    const secondPaths = reviewEvidencePaths(repository, "feature/review-receipt", "second-item");
    expect(firstPaths.jsonPath).not.toBe(secondPaths.jsonPath);
    mkdirSync(dirname(secondPaths.jsonPath), { recursive: true });
    const ledger = addReviewRound(
      createReviewLedger({
        item: "second-item",
        branch: "feature/review-receipt",
        baseRef: "parent-head",
        baseSha: "base",
      }),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-19T12:00:00Z",
        review: { summary: "clean", findings: [] },
      },
    );
    writeFileSync(secondPaths.jsonPath, `${JSON.stringify(ledger)}\n`);

    const result = runStatus(repository, "second-item");

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(
      `REVIEW_STATUS=passed item="second-item" model="codex (default)" epoch=1 rounds=1 total_rounds=1 residual_notes=0 head=${headSha} ledger=${relative(repository, secondPaths.markdownPath)}\nREVIEW_LINE=REVIEW: PASSED - codex (default), 1 round`,
    );
  });

  test("prints not_run and exits nonzero when the branch has no ledger", () => {
    const { repository, headSha } = createRepository();
    const paths = reviewEvidencePaths(repository, "feature/review-receipt");

    const result = runStatus(repository);

    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe(
      `REVIEW_STATUS=not_run head=${headSha} ledger=${relative(repository, paths.markdownPath)} reason="no review ledger for current branch"\nREVIEW_LINE=REVIEW: NOT RUN - no review ledger for current branch`,
    );
  });

  test("blocks a ledger recorded for a different branch", () => {
    const { repository, headSha } = createRepository();
    const paths = reviewEvidencePaths(repository, "feature/review-receipt");
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    const ledger = addReviewRound(
      createReviewLedger({ branch: "another-branch", baseRef: "master", baseSha: "base" }),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-19T12:00:00Z",
        review: { summary: "clean", findings: [] },
      },
    );
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);

    const result = runStatus(repository);

    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe(
      `REVIEW_STATUS=blocked head=${headSha} ledger=${relative(repository, paths.markdownPath)} reason="review evidence is invalid: review ledger branch is another-branch, expected feature/review-receipt"\nREVIEW_LINE=REVIEW: BLOCKED - review evidence is invalid: review ledger branch is another-branch, expected feature/review-receipt`,
    );
  });

  test("prints blocked when the branch ledger is invalid", () => {
    const { repository, headSha } = createRepository();
    const paths = reviewEvidencePaths(repository, "feature/review-receipt");
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    writeFileSync(paths.jsonPath, "{}\n");

    const result = runStatus(repository);

    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe(
      `REVIEW_STATUS=blocked head=${headSha} ledger=${relative(repository, paths.markdownPath)} reason="review evidence is invalid: review ledger version must be 1"\nREVIEW_LINE=REVIEW: BLOCKED - review evidence is invalid: review ledger version must be 1`,
    );
  });

  test("blocks an otherwise-passed review when implementation changes are uncommitted", () => {
    const { repository, headSha } = createRepository();
    const paths = reviewEvidencePaths(repository, "feature/review-receipt");
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    const ledger = addReviewRound(
      createReviewLedger({ branch: "feature/review-receipt", baseRef: "master", baseSha: "base" }),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-19T12:00:00Z",
        review: { summary: "clean", findings: [] },
      },
    );
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    writeFileSync(`${repository}/uncommitted.txt`, "not reviewed\n");

    const result = runStatus(repository);

    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe(
      `REVIEW_STATUS=blocked head=${headSha} ledger=${relative(repository, paths.markdownPath)} reason="working tree has uncommitted changes outside .reviews"\nREVIEW_LINE=REVIEW: BLOCKED - working tree has uncommitted changes outside .reviews`,
    );
  });

  test("still blocks on dirty files elsewhere when run from a subdirectory", () => {
    const { repository, headSha } = createRepository();
    const paths = reviewEvidencePaths(repository, "feature/review-receipt");
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    const ledger = addReviewRound(
      createReviewLedger({ branch: "feature/review-receipt", baseRef: "master", baseSha: "base" }),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-19T12:00:00Z",
        review: { summary: "clean", findings: [] },
      },
    );
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    writeFileSync(`${repository}/uncommitted.txt`, "not reviewed\n");
    mkdirSync(`${repository}/sub`);

    const result = runStatus(repository, undefined, `${repository}/sub`);

    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe(
      `REVIEW_STATUS=blocked head=${headSha} ledger=${relative(repository, paths.markdownPath)} reason="working tree has uncommitted changes outside .reviews"\nREVIEW_LINE=REVIEW: BLOCKED - working tree has uncommitted changes outside .reviews`,
    );
  });
});

describe("cli-review start", () => {
  // `~/...` is the convention every item file in a real data repo uses for links, and
  // the CLI already expands it for --data-repo. It did not for links.spec, so an item
  // that recorded its spec the documented way could never be reviewed at all: the path
  // resolved against the data repo as a literal "~" directory and start refused.
  test("resolves a links.spec recorded as a ~ path", () => {
    const {repository} = createReviewRepository();
    const item = "home-relative-spec";
    const dataRepo = createReviewDataRepo(5);
    const home = mkdtempSync(`${tmpdir()}/loops-review-home-`);
    mkdirSync(`${home}/specs`, {recursive: true});
    writeFileSync(`${home}/specs/thing.md`, "# Spec\n\nThe reviewed change is specified here.\n");
    writeItemWithLinks(dataRepo, item, {spec: "~/specs/thing.md"});

    const result = runStart(repository, dataRepo, item, "master", {HOME: home});
    expect(result.stderr).not.toContain("was not found");
    expect(result.status).toBe(0);
  });

  test("still refuses a links.spec that genuinely does not exist", () => {
    const {repository} = createReviewRepository();
    const item = "missing-spec";
    const dataRepo = createReviewDataRepo(5);
    const home = mkdtempSync(`${tmpdir()}/loops-review-home-`);
    writeItemWithLinks(dataRepo, item, {spec: "~/specs/absent.md"});

    const result = runStart(repository, dataRepo, item, "master", {HOME: home});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("was not found");
  });

  test("keeps a clean review terminal after a metadata-only finalization commit", () => {
    const {repository} = createReviewRepository();
    const item = "metadata-finalization";
    const dataRepo = createReviewDataRepo(5, ["docs/release-state.md"]);
    expect(runStart(repository, dataRepo, item).status).toBe(0);

    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/release-state.md`, "landed pointer\n");
    git(repository, ["add", "docs/release-state.md"]);
    git(repository, ["commit", "-q", "-m", "Record landing metadata"]);

    const status = runStatus(repository, item);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("REVIEW_STATUS=passed");
    expect(status.stdout).toContain(`head=${git(repository, ["rev-parse", "HEAD"])}`);
  });

  test("does not let metadata-only finalization hide a failed current-HEAD review attempt", () => {
    const {repository} = createReviewRepository();
    const item = "metadata-failed-attempt";
    const dataRepo = createReviewDataRepo(5, ["docs/release-state.md"]);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);

    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/release-state.md`, "landed pointer\n");
    git(repository, ["add", "docs/release-state.md"]);
    git(repository, ["commit", "-q", "-m", "Record landing metadata"]);
    const currentHead = git(repository, ["rev-parse", "HEAD"]);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    ledger.failures = [{
      headSha: currentHead,
      model: "codex (default)",
      attemptedAt: "2099-01-01T00:00:00Z",
      reason: "review failed",
    }];
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);

    const status = runStatus(repository, item);
    expect(status.status).toBe(1);
    expect(status.stdout).toContain("latest review attempt failed");
  });

  test("completes a round when the range's diff exceeds spawnSync's default output buffer", () => {
    // spawnSync's default maxBuffer is 1 MiB. A review range outgrows that long before anything
    // else strains, and when it does spawnSync returns status=null with an EMPTY stderr - so the
    // failure surfaced as "git <args> failed" with no cause, while running the same `git diff` by
    // hand succeeded. A whole round died on it 2026-08-08 at a diff of 1,093,049 bytes.
    const {repository} = createLargeDiffRepository();
    const item = "large-diff-range";

    const result = runStart(repository, createReviewDataRepo(5), item);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain("failed");
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.failures ?? []).toHaveLength(0);
    expect(ledger.rounds[0].audit.manifest.files.map((file: {path: string}) => file.path)).toEqual([
      "big.txt",
    ]);
  });

  test("completes a round when the reviewed range itself contains a metadata path", () => {
    const {repository} = createReviewRepository();
    const item = "metadata-in-range";
    // The shape that blocks a data repo committing its own ledger: the evidence file is
    // inside the reviewed range and matches metadataPaths, so it reaches the reviewer as a
    // file to inspect and comes back in coverage.
    mkdirSync(`${repository}/.reviews`, {recursive: true});
    writeFileSync(`${repository}/.reviews/round.md`, "prior round evidence\n");
    git(repository, ["add", "-f", ".reviews/round.md"]);
    git(repository, ["commit", "-q", "-m", "Commit review evidence"]);

    const result = runStart(repository, createReviewDataRepo(5, [".reviews/**"]), item);

    expect(result.status).toBe(0);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.failures ?? []).toHaveLength(0);
    expect(ledger.rounds[0].audit.manifest.files.map((file: {path: string}) => file.path)).toEqual([
      "change.txt",
    ]);
    expect(ledger.rounds[0].audit.manifest.metadataFiles.map((file: {path: string}) => file.path)).toEqual([
      ".reviews/round.md",
    ]);
  });

  test("writes each pass prompt only when LOOPS_REVIEW_DUMP_PROMPT names a directory", () => {
    const {repository} = createReviewRepository();
    const dumpDirectory = `${mkdtempSync(`${tmpdir()}/loops-review-dump-`)}/prompts`;

    expect(runStart(repository, createReviewDataRepo(5), "dump-off").status).toBe(0);
    expect(existsSync(dumpDirectory)).toBe(false);

    expect(
      runStart(repository, createReviewDataRepo(5), "dump-on", "master", {
        LOOPS_REVIEW_DUMP_PROMPT: dumpDirectory,
      }).status,
    ).toBe(0);

    expect(readdirSync(dumpDirectory).sort()).toEqual([
      "dump-on-epoch1-round1-adversarial.prompt.txt",
      "dump-on-epoch1-round1-diff.prompt.txt",
      "dump-on-epoch1-round1-integration.prompt.txt",
    ]);
    // The dump is the reviewer's actual input, so a rejected round can be reproduced by
    // hand rather than reconstructed from this tool's source.
    const dumped = readFileSync(`${dumpDirectory}/dump-on-epoch1-round1-diff.prompt.txt`, "utf8");
    expect(dumped).toContain("AUDIT_PASS=diff");
    expect(dumped).toContain("change.txt");
  });

  test("runs three validated audit passes inside one logical round", () => {
    const { repository } = createReviewRepository();
    const item = "structured-audit";
    const invocationLog = `${mkdtempSync(`${tmpdir()}/loops-review-invocations-`)}/passes.log`;

    const result = runStart(repository, createReviewDataRepo(5), item, "master", {
      FAKE_CODEX_LOG: invocationLog,
    });

    expect(result.status).toBe(0);
    expect(readFileSync(invocationLog, "utf8").trim().split("\n")).toEqual([
      "diff",
      "integration",
      "adversarial",
    ]);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.rounds[0].audit.passes.map((pass: {pass: string}) => pass.pass)).toEqual([
      "diff",
      "integration",
      "adversarial",
    ]);
    expect(ledger.rounds[0].audit.manifest.files).toEqual([{path: "change.txt", hunks: ["-0,0 +1,1"]}]);
    expect(ledger.rounds[0].audit.manifest.contextReferences[0].label).toBe("item");
  });

  test("fails the logical attempt when one pass omits manifest coverage", () => {
    const { repository } = createReviewRepository();
    const item = "incomplete-coverage";
    const dataRepo = createReviewDataRepo(5);

    const result = runStart(repository, dataRepo, item, "master", {FAKE_SKIP_FILE: "1"});

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("coverage is incomplete for change.txt");
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(ledger.rounds).toHaveLength(0);
    expect(ledger.failures).toMatchObject([{epoch: 1, logicalRound: 1, attempt: "a"}]);

    expect(runStart(repository, dataRepo, item, "master", {FAKE_SKIP_FILE: "1"}).status).toBe(1);
    const retried = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(retried.rounds).toHaveLength(0);
    expect(retried.failures).toMatchObject([
      {epoch: 1, logicalRound: 1, attempt: "a"},
      {epoch: 1, logicalRound: 1, attempt: "b"},
    ]);
  });

  test("uses the configured five-round cap", () => {
    const { repository, baseSha, headSha } = createReviewRepository();
    const item = "five-round-review";
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    let ledger = createReviewLedger({ item, branch: "feature/review-receipt", baseRef: "master", baseSha });
    for (let roundNumber = 1; roundNumber <= 4; roundNumber += 1) {
      ledger = addReviewRound(ledger, {
        headSha,
        model: "codex (default)",
        reviewedAt: `2026-07-21T12:00:0${roundNumber}Z`,
        review: {
          summary: "non-actionable suggestion",
          findings: [{
            priority: "P2",
            title: "Suggestion",
            evidence: "Not a defect",
            impact: "None",
            direction: "Keep the implementation",
            confidence: "high",
          }],
        },
      });
      ledger = recordDisposition(ledger, `E1-R${roundNumber}-F1`, "rejected", "Not an actionable defect");
    }
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);

    const result = runStart(repository, createReviewDataRepo(5), item);

    expect(result.status).toBe(0);
    const updated = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(updated.rounds).toHaveLength(5);
    expect(updated.rounds[4].findings).toEqual([]);
  });

  test("applies the reviewed repository's project review override from loops.json", () => {
    const { repository, baseSha, headSha } = createReviewRepository();
    const item = "project-override-review";
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    // One recorded round with a rejected finding: the global five-round policy would run
    // a confirming round, so only the project override's cap of 1 can refuse this start.
    let ledger = createReviewLedger({ item, branch: "feature/review-receipt", baseRef: "master", baseSha });
    ledger = addReviewRound(ledger, {
      headSha,
      model: "codex (default)",
      reviewedAt: "2026-07-21T12:00:01Z",
      review: {
        summary: "non-actionable suggestion",
        findings: [{
          priority: "P2",
          title: "Suggestion",
          evidence: "Not a defect",
          impact: "None",
          direction: "Keep the implementation",
          confidence: "high",
        }],
      },
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "rejected", "Not an actionable defect");
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    writeFileSync(
      `${dataRepo}/loops.json`,
      `${JSON.stringify({
        review: { reviewer: "codex", maxRounds: 5 },
        projects: { atlas: { repo: repository, review: { maxRounds: 1 } } },
      })}\n`,
    );

    const result = runStart(repository, dataRepo, item);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("review round limit of 1 reached");
  });

  test("waives a classed finding end to end and fails closed without the data repo", () => {
    const { repository } = createReviewRepository();
    const item = "waiver-flow-review";
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    writeFileSync(
      `${dataRepo}/loops.json`,
      `${JSON.stringify({
        review: {
          reviewer: "codex",
          maxRounds: 5,
          classes: [{ name: "coordination-prose", match: ["change.txt"], waivablePriorities: ["P2", "P3"] }],
        },
      })}\n`,
    );
    const first = runStart(repository, dataRepo, item, "master", {
      FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
    });
    expect(first.status).toBe(0);

    const unauthorized = runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
      "--class",
      "coordination-prose",
    ]);
    expect(unauthorized.status).not.toBe(0);
    expect(unauthorized.stderr).toContain("waiver is not authorized: no data repo resolved");

    const waived = runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
      "--class",
      "coordination-prose",
      "--data-repo",
      dataRepo,
    ]);
    expect(waived.status).toBe(0);
    expect(readLedgerJson(repository, item).rounds[0].findings[0].disposition.class).toBe("coordination-prose");

    // Status resolves the classes via $LOOPS_DATA_REPO; without it the waiver blocks.
    const blocked = runStatus(repository, item);
    expect(blocked.stdout).toContain("not authorized");
    const passed = spawnSync("bun", ["run", CLI, "status", "--item", item], {
      cwd: repository,
      encoding: "utf8",
      env: { ...process.env, LOOPS_DATA_REPO: dataRepo },
    });
    expect(passed.stdout).toContain("REVIEW_STATUS=passed");

    // The documented flow passes --data-repo explicitly to start and disposition, so
    // status must accept it too; resolving from the environment alone left every
    // waiver recorded that way blocked at the gate that has to certify it.
    const passedByFlag = spawnSync(
      "bun",
      ["run", CLI, "status", "--item", item, "--data-repo", dataRepo],
      { cwd: repository, encoding: "utf8" },
    );
    expect(passedByFlag.status).toBe(0);
    expect(passedByFlag.stdout).toContain("REVIEW_STATUS=passed");

    const rejected = spawnSync("bun", ["run", CLI, "status", "--data-repo"], {
      cwd: repository,
      encoding: "utf8",
    });
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain("status accepts only");

    // A second data repo whose global classes waive the very same path and priority.
    // Both gates must refuse it: the waiver's authority is the repo the ledger recorded,
    // not whichever loops.json the caller names afterwards.
    const foreignRepo = mkdtempSync(`${tmpdir()}/loops-review-foreign-`);
    writeFileSync(
      `${foreignRepo}/loops.json`,
      `${JSON.stringify({
        review: {
          reviewer: "codex",
          maxRounds: 5,
          classes: [{ name: "coordination-prose", match: ["change.txt"], waivablePriorities: ["P2", "P3"] }],
        },
      })}\n`,
    );
    expect(readLedgerJson(repository, item).authority).toEqual({dataRepo: realpathSync.native(dataRepo)});
    const foreignStatus = spawnSync(
      "bun",
      ["run", CLI, "status", "--item", item, "--data-repo", foreignRepo],
      { cwd: repository, encoding: "utf8" },
    );
    expect(foreignStatus.status).not.toBe(0);
    expect(foreignStatus.stdout).toContain("not authorized");
    const foreignWaiver = runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
      "--class",
      "coordination-prose",
      "--data-repo",
      foreignRepo,
    ]);
    expect(foreignWaiver.status).not.toBe(0);
    expect(foreignWaiver.stderr).toContain("is not this review's policy authority");
  });

  test("binds a waiver to the project whose policy the review started under", () => {
    const { repository } = createReviewRepository();
    const item = "waiver-project-authority";
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    const writeConfig = (projects: Record<string, unknown>) =>
      writeFileSync(
        `${dataRepo}/loops.json`,
        `${JSON.stringify({
          review: { reviewer: "codex", maxRounds: 5 },
          projects,
        })}\n`,
      );
    // The reviewed checkout is registered as "target", whose block waives P2 on the file.
    writeConfig({
      target: {
        repo: repository,
        review: { classes: [{ name: "coordination-prose", match: ["change.txt"], waivablePriorities: ["P2"] }] },
      },
    });
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(readLedgerJson(repository, item).authority).toEqual({
      dataRepo: realpathSync.native(dataRepo),
      project: "target",
      projectRepo: realpathSync.native(repository),
    });

    // Unregistering that project would otherwise fall the resolution through to the
    // global block; the recorded authority has to refuse instead.
    writeConfig({});
    const unregistered = runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
      "--class",
      "coordination-prose",
      "--data-repo",
      dataRepo,
    ]);
    expect(unregistered.status).not.toBe(0);
    expect(unregistered.stderr).toContain("is no longer registered");

    writeConfig({
      target: {
        repo: repository,
        review: { classes: [{ name: "coordination-prose", match: ["change.txt"], waivablePriorities: ["P2"] }] },
      },
    });
    const waived = runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
      "--class",
      "coordination-prose",
      "--data-repo",
      dataRepo,
    ]);
    expect(waived.status).toBe(0);
    const passed = spawnSync(
      "bun",
      ["run", CLI, "status", "--item", item, "--data-repo", dataRepo],
      { cwd: repository, encoding: "utf8" },
    );
    expect(passed.stdout).toContain("REVIEW_STATUS=passed");

    // A registered name is not an identity: keeping "target" but repointing it at
    // another checkout makes its policy somebody else's, and both gates must refuse.
    const elsewhere = mkdtempSync(`${tmpdir()}/loops-review-elsewhere-`);
    writeConfig({
      target: {
        repo: elsewhere,
        review: { classes: [{ name: "coordination-prose", match: ["change.txt"], waivablePriorities: ["P2"] }] },
      },
    });
    const repointedStatus = spawnSync(
      "bun",
      ["run", CLI, "status", "--item", item, "--data-repo", dataRepo],
      { cwd: repository, encoding: "utf8" },
    );
    expect(repointedStatus.status).not.toBe(0);
    expect(repointedStatus.stdout).toContain("not authorized");
    const repointedWaiver = runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
      "--class",
      "coordination-prose",
      "--data-repo",
      dataRepo,
    ]);
    expect(repointedWaiver.status).not.toBe(0);
    expect(repointedWaiver.stderr).toContain("now points at");

    // An authority naming a project but no checkout cannot rule a repoint out, so it
    // refuses rather than skips - otherwise a ledger in the older shape would be the
    // way around the check.
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const stored = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    delete stored.authority.projectRepo;
    writeFileSync(paths.jsonPath, `${JSON.stringify(stored)}\n`);
    writeConfig({
      target: {
        repo: elsewhere,
        review: { classes: [{ name: "coordination-prose", match: ["change.txt"], waivablePriorities: ["P2"] }] },
      },
    });
    const uncheckable = runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
      "--class",
      "coordination-prose",
      "--data-repo",
      dataRepo,
    ]);
    expect(uncheckable.status).not.toBe(0);
    expect(uncheckable.stderr).toContain("without the checkout it pointed at");
  });

  test("refuses a ledger consumed outside the checkout its project authorized", () => {
    const { repository } = createReviewRepository();
    const item = "waiver-checkout-binding";
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    writeFileSync(
      `${dataRepo}/loops.json`,
      `${JSON.stringify({
        review: { reviewer: "codex", maxRounds: 5 },
        projects: {
          target: {
            repo: repository,
            review: { classes: [{ name: "coordination-prose", match: ["change.txt"], waivablePriorities: ["P2"] }] },
          },
        },
      })}\n`,
    );
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "waived-by-policy", "Prose nit", [
        "--class",
        "coordination-prose",
        "--data-repo",
        dataRepo,
      ]).status,
    ).toBe(0);

    // The same ledger, same branch, same reviewed SHA, in a different checkout. The
    // config half of the binding still passes; the checkout half must not.
    const copy = createReviewRepository();
    const from = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const to = reviewEvidencePaths(copy.repository, "feature/review-receipt", item);
    mkdirSync(dirname(to.jsonPath), { recursive: true });
    const ledger = JSON.parse(readFileSync(from.jsonPath, "utf8"));
    ledger.rounds[0].headSha = copy.headSha;
    writeFileSync(to.jsonPath, `${JSON.stringify(ledger)}\n`);

    const copied = spawnSync(
      "bun",
      ["run", CLI, "status", "--item", item, "--data-repo", dataRepo],
      { cwd: copy.repository, encoding: "utf8" },
    );
    expect(copied.status).not.toBe(0);
    expect(copied.stdout).toContain("not authorized");
  });

  test("applies no review classes at start when the recorded authority no longer governs", () => {
    const { repository } = createReviewRepository();
    const item = "class-authority-binding";
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    const writeConfig = (projects: Record<string, unknown>) =>
      writeFileSync(
        `${dataRepo}/loops.json`,
        `${JSON.stringify({ review: { reviewer: "codex", maxRounds: 5 }, projects })}\n`,
      );
    // Round 1 starts under a project with no classes at all.
    writeConfig({ target: { repo: repository } });
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(runDisposition(repository, item, "E1-R1-F1", "rejected", "Not a defect").status).toBe(0);
    writeFileSync(`${repository}/change.txt`, "review me\nagain\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Touch the file again"]);

    // Repointing the recorded project at another checkout must not let a fresh config
    // steer this round: the start-side consumer, reviewer guidance, fails closed to no
    // classes and announces it, exactly like the disposition-side gates.
    const elsewhere = mkdtempSync(`${tmpdir()}/loops-review-elsewhere-`);
    writeConfig({
      target: {
        repo: elsewhere,
        review: {
          classes: [
            {
              name: "bookkeeping",
              match: ["change.txt"],
              waivablePriorities: ["P3"],
              guidance: "Only factual errors.",
            },
          ],
        },
      },
    });
    const log = `${mkdtempSync(`${tmpdir()}/loops-fake-log-`)}/passes.log`;
    const result = runStart(repository, dataRepo, item, "master", { FAKE_CODEX_LOG: log });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("review classes are not applied this round");
    expect(existsSync(log)).toBe(true);
  });

  test("runs a governance round with the declared change surface recorded in the ledger", () => {
    const repository = mkdtempSync(`${tmpdir()}/loops-review-governance-`);
    git(repository, ["init", "-q", "-b", "master"]);
    git(repository, ["config", "user.email", "test@example.com"]);
    git(repository, ["config", "user.name", "Test"]);
    writeFileSync(`${repository}/AGENTS.md`, "# Rules\n\nOld rule.\n");
    git(repository, ["add", "AGENTS.md"]);
    git(repository, ["commit", "-q", "-m", "Add rules"]);
    git(repository, ["switch", "-q", "-c", "feature/review-receipt"]);
    writeFileSync(`${repository}/AGENTS.md`, "# Rules\n\nNew rule.\n");
    git(repository, ["add", "AGENTS.md"]);
    git(repository, ["commit", "-q", "-m", "Rewrite the rule"]);
    const item = "governance-rewrite-review";
    const dataRepo = createReviewDataRepo(5);
    mkdirSync(`${dataRepo}/items`, {recursive: true});
    mkdirSync(`${dataRepo}/docs/specs`, {recursive: true});
    writeFileSync(`${dataRepo}/docs/specs/rewrite.md`, "# Approved spec\n");
    writeFileSync(
      `${dataRepo}/items/${item}.md`,
      `---\ntitle: Review test\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\n` +
        `next-actor: agent\nnext-step: Review\nupdated: 2026-08-18\nreview:\n  rewrites: [AGENTS.md]\n` +
        `links:\n  spec: docs/specs/rewrite.md\n---\n`,
    );

    const result = runStart(repository, dataRepo, item);

    expect(result.status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds[0].audit.manifest.instructionFilesUnderRevision).toEqual(["AGENTS.md"]);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    expect(readFileSync(paths.markdownPath, "utf8")).toContain(
      "Instruction files under revision (declared change surface): AGENTS.md",
    );
  });

  test("discovers every harness's project rule files as instruction files", () => {
    const repository = mkdtempSync(`${tmpdir()}/loops-review-instruction-files-`);
    git(repository, ["init", "-q", "-b", "master"]);
    git(repository, ["config", "user.email", "test@example.com"]);
    git(repository, ["config", "user.name", "Test"]);
    for (const path of [".cursor/rules/style.mdc", ".kiro/steering/product.md", ".grok/rules/style.md", "docs/notes.md"]) {
      mkdirSync(`${repository}/${path.slice(0, path.lastIndexOf("/"))}`, {recursive: true});
      writeFileSync(`${repository}/${path}`, "# Rules\n");
    }
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "Add rules"]);
    git(repository, ["switch", "-q", "-c", "feature/review-receipt"]);
    writeFileSync(`${repository}/change.txt`, "review me\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "Add change"]);
    const item = "harness-rule-files";

    const result = runStart(repository, createReviewDataRepo(5), item, "master");

    expect(result.status).toBe(0);
    expect(readLedgerJson(repository, item).rounds[0].audit.manifest.instructionFiles).toEqual([
      ".cursor/rules/style.mdc",
      ".grok/rules/style.md",
      ".kiro/steering/product.md",
    ]);
  });

  test("refuses a rewrite declaration a rebased base, not the item's patch, satisfies", () => {
    const repository = mkdtempSync(`${tmpdir()}/loops-review-rewrites-basedelta-`);
    git(repository, ["init", "-q", "-b", "master"]);
    git(repository, ["config", "user.email", "test@example.com"]);
    git(repository, ["config", "user.name", "Test"]);
    writeFileSync(`${repository}/AGENTS.md`, "# Rules\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "Add rules"]);
    git(repository, ["switch", "-q", "-c", "feature/review-receipt"]);
    writeFileSync(`${repository}/change.txt`, "review me\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "Add change"]);
    const item = "rewrites-base-delta";
    const dataRepo = createReviewDataRepo(5);
    mkdirSync(`${dataRepo}/docs/specs`, {recursive: true});
    writeFileSync(`${dataRepo}/docs/specs/rewrite.md`, "# Approved spec\n");
    expect(runStart(repository, dataRepo, item, "master").status).toBe(0);

    // The integration base moves and touches AGENTS.md; the item's own patch does not.
    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/AGENTS.md`, "# Rules\n\nBase-side edit.\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "Edit rules on the base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);
    writeItemWithLinks(dataRepo, item, {spec: "docs/specs/rewrite.md"});
    const itemPath = `${dataRepo}/items/${item}.md`;
    writeFileSync(
      itemPath,
      readFileSync(itemPath, "utf8").replace("links:", "review:\n  rewrites: [AGENTS.md]\nlinks:"),
    );

    const result = runStart(repository, dataRepo, item, "master");

    // The manifest folds the base delta in, so an unscoped check would accept this.
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("which is not changed in");
  });

  test("discovers skill rule files and lets an item declare a skill rewrite", () => {
    const repository = mkdtempSync(`${tmpdir()}/loops-review-skill-governance-`);
    git(repository, ["init", "-q", "-b", "master"]);
    git(repository, ["config", "user.email", "test@example.com"]);
    git(repository, ["config", "user.name", "Test"]);
    mkdirSync(`${repository}/skills/loops-pickup`, {recursive: true});
    writeFileSync(`${repository}/AGENTS.md`, "# Rules\n");
    writeFileSync(`${repository}/skills/loops-pickup/SKILL.md`, "# Pickup\n\nOld step.\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "Add rules and a skill"]);
    git(repository, ["switch", "-q", "-c", "feature/review-receipt"]);
    writeFileSync(`${repository}/skills/loops-pickup/SKILL.md`, "# Pickup\n\nNew step.\n");
    git(repository, ["add", "."]);
    git(repository, ["commit", "-q", "-m", "Rewrite the skill"]);
    const item = "skill-rewrite-review";
    const dataRepo = createReviewDataRepo(5);
    mkdirSync(`${dataRepo}/items`, {recursive: true});
    mkdirSync(`${dataRepo}/docs/specs`, {recursive: true});
    writeFileSync(`${dataRepo}/docs/specs/rewrite.md`, "# Approved spec\n");
    writeFileSync(
      `${dataRepo}/items/${item}.md`,
      `---\ntitle: Review test\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\n` +
        `next-actor: agent\nnext-step: Review\nupdated: 2026-08-18\nreview:\n  rewrites: [skills/loops-pickup/SKILL.md]\n` +
        `links:\n  spec: docs/specs/rewrite.md\n---\n`,
    );

    const result = runStart(repository, dataRepo, item);

    expect(result.status).toBe(0);
    const manifest = readLedgerJson(repository, item).rounds[0].audit.manifest;
    // A skill is authority the reviewer reads AND subject the item may declare; the two
    // questions share one discovered set.
    expect(manifest.instructionFiles).toEqual(["AGENTS.md", "skills/loops-pickup/SKILL.md"]);
    expect(manifest.instructionFilesUnderRevision).toEqual(["skills/loops-pickup/SKILL.md"]);
  });

  test("fails a rewrites declaration closed on every invalid leg", () => {
    // AGENTS.md exists at the base; the reviewed branch changes only change.txt.
    const repository = mkdtempSync(`${tmpdir()}/loops-review-rewrites-`);
    git(repository, ["init", "-q", "-b", "master"]);
    git(repository, ["config", "user.email", "test@example.com"]);
    git(repository, ["config", "user.name", "Test"]);
    writeFileSync(`${repository}/AGENTS.md`, "# Rules\n");
    git(repository, ["add", "AGENTS.md"]);
    git(repository, ["commit", "-q", "-m", "Add rules"]);
    git(repository, ["switch", "-q", "-c", "feature/review-receipt"]);
    writeFileSync(`${repository}/change.txt`, "review me\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Add change"]);
    const item = "invalid-rewrites-review";
    const dataRepo = createReviewDataRepo(5);
    mkdirSync(`${dataRepo}/items`, {recursive: true});
    mkdirSync(`${dataRepo}/docs/specs`, {recursive: true});
    writeFileSync(`${dataRepo}/docs/specs/rewrite.md`, "# Approved spec\n");
    const writeItem = (frontmatterTail: string) =>
      writeFileSync(
        `${dataRepo}/items/${item}.md`,
        `---\ntitle: Review test\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\n` +
          `next-actor: agent\nnext-step: Review\nupdated: 2026-08-18\n${frontmatterTail}---\n`,
      );

    // Missing links.spec: a governance rewrite needs an owner-approved spec.
    writeItem("review:\n  rewrites: [AGENTS.md]\n");
    const withoutSpec = runStart(repository, dataRepo, item);
    expect(withoutSpec.status).not.toBe(0);
    expect(withoutSpec.stderr).toContain("no links.spec");

    // Not an instruction file of the repository.
    writeItem("review:\n  rewrites: [change.txt]\nlinks:\n  spec: docs/specs/rewrite.md\n");
    const notInstruction = runStart(repository, dataRepo, item);
    expect(notInstruction.status).not.toBe(0);
    expect(notInstruction.stderr).toContain("not an instruction file");

    // An instruction file the reviewed range does not change.
    writeItem("review:\n  rewrites: [AGENTS.md]\nlinks:\n  spec: docs/specs/rewrite.md\n");
    const unchanged = runStart(repository, dataRepo, item);
    expect(unchanged.status).not.toBe(0);
    expect(unchanged.stderr).toContain("not changed in");

    // A malformed declaration aborts instead of silently running without it.
    writeItem("review:\n  rewrites: []\nlinks:\n  spec: docs/specs/rewrite.md\n");
    const malformed = runStart(repository, dataRepo, item);
    expect(malformed.status).not.toBe(0);
    expect(malformed.stderr).toContain("review.rewrites");

    // No round was recorded by any of the refused attempts.
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(ledger.rounds).toHaveLength(0);
  });

  test("keeps the global review policy for a repository registered to no project", () => {
    const { repository } = createReviewRepository();
    const item = "unregistered-repo-review";
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    writeFileSync(
      `${dataRepo}/loops.json`,
      `${JSON.stringify({
        review: { reviewer: "codex", maxRounds: 5 },
        projects: { atlas: { repo: `${tmpdir()}/somewhere-else`, review: { reviewer: "cursor", maxRounds: 1 } } },
      })}\n`,
    );

    const result = runStart(repository, dataRepo, item);

    expect(result.status).toBe(0);
    expect(readLedgerJson(repository, item).rounds).toHaveLength(1);
  });

  test("does not reset the round cap when only the base-ref spelling changes", () => {
    const { repository, baseSha, headSha } = createReviewRepository();
    const item = "same-base-different-ref";
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    let ledger = createReviewLedger({ item, branch: "feature/review-receipt", baseRef: "master", baseSha });
    for (let roundNumber = 1; roundNumber <= 5; roundNumber += 1) {
      ledger = addReviewRound(ledger, {
        headSha,
        model: "codex (default)",
        reviewedAt: `2026-07-21T12:00:0${roundNumber}Z`,
        review: {
          summary: "non-actionable suggestion",
          findings: [{
            priority: "P2",
            title: "Suggestion",
            evidence: "Not a defect",
            impact: "None",
            direction: "Keep the implementation",
            confidence: "high",
          }],
        },
      });
      ledger = recordDisposition(ledger, `E1-R${roundNumber}-F1`, "rejected", "Not an actionable defect");
    }
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);

    const result = runStart(repository, createReviewDataRepo(5), item, baseSha);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("round limit of 5 reached");
    const unchanged = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(unchanged.rounds).toHaveLength(5);
    expect(readdirSync(dirname(paths.jsonPath)).some((name) => name.startsWith("superseded-"))).toBe(false);
  });

  test("does not extend the round cap for a patch-equivalent base-delta audit", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "base-delta-cap";
    const dataRepo = createReviewDataRepo(1);
    expect(runStart(repository, dataRepo, item, baseSha, {}, ["--implementer-harness", "codex"]).status).toBe(0);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    const result = runStart(repository, dataRepo, item);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("round limit of 1 reached");
  });

  test("rejects an incomplete remediation obligation without a linked actionable finding", () => {
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "unlinked-remediation";
    const dataRepo = createReviewDataRepo(5);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    let ledger = addReviewRound(
      createReviewLedger({item, branch: "feature/review-receipt", baseRef: baseSha, baseSha}),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-23T12:00:00Z",
        review: {summary: "fix", findings: [{
          priority: "P1",
          title: "Defect",
          evidence: "broken",
          impact: "incorrect",
          direction: "fix it",
          confidence: "high",
        }]},
      },
    );
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix", {causality: "introduced"});
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    writeFileSync(`${repository}/change.txt`, "review me\nfix attempt\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Attempt fix"]);

    const result = runStart(repository, dataRepo, item, baseSha, {FAKE_OBLIGATION_STATUS: "incomplete"});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("E1-R1-F1 must remain an actionable finding");
  });

  test("keeps sibling obligations answered by one finding that names them all", () => {
    // Measured on real reviews, three times across two changes: one defect reported once
    // per pass becomes several accepted findings, so the next round carries several
    // obligations for it. The reviewer marks the whole set incomplete and attaches its
    // single follow-up to one id; the siblings then failed the round and burned a full
    // frontier-model run. Naming them all must be accepted.
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "duplicate-obligations";
    const dataRepo = createReviewDataRepo(5);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    const finding = (title: string) => ({
      priority: "P1" as const,
      title,
      evidence: "broken",
      impact: "incorrect",
      direction: "fix it",
      confidence: "high" as const,
    });
    let ledger = addReviewRound(
      createReviewLedger({item, branch: "feature/review-receipt", baseRef: baseSha, baseSha}),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-23T12:00:00Z",
        review: {summary: "fix", findings: [finding("Defect as the diff pass saw it"), finding("Defect as the adversarial pass saw it")]},
      },
    );
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix", {causality: "introduced"});
    ledger = recordDisposition(ledger, "E1-R1-F2", "accepted", "same defect, will fix with E1-R1-F1", {
      causality: "introduced",
    });
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    writeFileSync(`${repository}/change.txt`, "review me\nfix attempt\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Attempt fix"]);

    const followUp = {
      priority: "P1",
      title: "The shared root cause is still open",
      file: "change.txt",
      line: 2,
      evidence: "the conditional write is still missing",
      impact: "lost update",
      direction: "make the write conditional",
      confidence: "high",
      origin: "remediation",
      causality: "introduced",
      obligationIds: ["E1-R1-F1", "E1-R1-F2"],
    };
    const result = runStart(repository, dataRepo, item, baseSha, {
      FAKE_OBLIGATION_STATUS: "incomplete",
      FAKE_FINDINGS_JSON: JSON.stringify([followUp]),
    });

    expect(result.status).toBe(0);
    const recorded = readLedgerJson(repository, item);
    expect(recorded.rounds).toHaveLength(2);
    expect(recorded.rounds[1].findings[0].obligationIds).toEqual(["E1-R1-F1", "E1-R1-F2"]);

    // The first write is not the test: any later command reloads and rewrites the whole
    // ledger, and a decoder that drops the set would silently reduce the audit record to
    // the primary id from then on.
    expect(runDisposition(repository, item, "E1-R2-F1", "accepted", "fix the root cause").status).toBe(0);
    const afterRewrite = readLedgerJson(repository, item);
    expect(afterRewrite.rounds[1].findings[0].obligationIds).toEqual(["E1-R1-F1", "E1-R1-F2"]);
    expect(readFileSync(reviewEvidencePaths(repository, "feature/review-receipt", item).markdownPath, "utf8"))
      .toContain("E1-R1-F1, E1-R1-F2");
  });

  test("names the pass whose classification left an obligation unanswered", () => {
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "unanswered-names-pass";
    const dataRepo = createReviewDataRepo(5);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    let ledger = addReviewRound(
      createReviewLedger({item, branch: "feature/review-receipt", baseRef: baseSha, baseSha}),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-23T12:00:00Z",
        review: {summary: "fix", findings: [{
          priority: "P1" as const,
          title: "Defect",
          evidence: "broken",
          impact: "incorrect",
          direction: "fix it",
          confidence: "high" as const,
        }]},
      },
    );
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix", {causality: "introduced"});
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    writeFileSync(`${repository}/change.txt`, "review me\nfix attempt\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Attempt fix"]);

    const result = runStart(repository, dataRepo, item, baseSha, {FAKE_OBLIGATION_STATUS: "incomplete"});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reported by the diff pass");
  });

  test("records a remediation round whose coverage unions the fix-delta hunks", () => {
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "remediation-union-coverage";
    const dataRepo = createReviewDataRepo(5);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    let ledger = addReviewRound(
      createReviewLedger({item, branch: "feature/review-receipt", baseRef: baseSha, baseSha}),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-08-09T12:00:00Z",
        review: {summary: "fix", findings: [{
          priority: "P1",
          title: "Defect",
          evidence: "broken",
          impact: "incorrect",
          direction: "fix it",
          confidence: "high",
        }]},
      },
    );
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix", {causality: "introduced"});
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    writeFileSync(`${repository}/change.txt`, "review me\nfix applied\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Apply fix"]);

    const result = runStart(repository, dataRepo, item, baseSha, {FAKE_UNION_REMEDIATION: "1"});

    expect(result.status).toBe(0);
    const refreshed = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(refreshed.rounds).toHaveLength(2);
    expect(refreshed.failures ?? []).toHaveLength(0);
  });

  test("preserves evidence and runs a base-delta audit after a patch-equivalent rebase", () => {
    const { repository, baseSha } = createReviewRepository();
    const item = "refreshed-base";
    const dataRepo = createReviewDataRepo(5);
    const first = runStart(repository, dataRepo, item, baseSha);
    expect(first.status).toBe(0);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    const newBaseSha = git(repository, ["rev-parse", "HEAD"]);
    expect(newBaseSha).not.toBe(baseSha);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    const second = runStart(repository, dataRepo, item);

    expect(second.status).toBe(0);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const refreshed = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(refreshed.baseSha).toBe(newBaseSha);
    expect(refreshed.rounds).toHaveLength(2);
    expect(refreshed.rounds[1].audit.kind).toBe("base-delta");
    expect(refreshed.rounds[1].audit.passes.map((pass: {pass: string}) => pass.pass)).toEqual([
      "integration",
      "adversarial",
    ]);
    expect(readdirSync(dirname(paths.jsonPath)).some((name) => name.startsWith("superseded-"))).toBe(false);
  });

  // Enforcement contract rule 5 replaced the fresh-ledger restart this test used to
  // assert: a changed patch series now supersedes the base IN the same ledger - round
  // mechanics reset while every round and decision stays - with a snapshot of the
  // pre-supersession evidence left beside it.
  test("supersedes the base in place when the rebased patch series changes", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "changed-rebased-patch";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item, baseSha).status).toBe(0);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);
    writeFileSync(`${repository}/change.txt`, "review me\nchanged patch\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Change reviewed patch"]);
    const newBaseSha = git(repository, ["rev-parse", "master"]);

    const restarted = runStart(repository, dataRepo, item, "master", {}, ["--implementer-harness", "claude"]);
    expect(restarted.status).toBe(0);
    expect(restarted.stdout).toContain("Review round 1 (epoch 2)");
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const superseded = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(superseded.rounds).toHaveLength(2);
    expect(superseded.baseSha).toBe(newBaseSha);
    expect(superseded.supersessions).toHaveLength(1);
    expect(superseded.supersessions[0]).toMatchObject({afterRound: 1, baseSha});
    expect(superseded.rounds[1]).toMatchObject({epoch: 2, logicalRound: 1});
    expect(superseded.implementerIdentity).toEqual({harness: "claude"});
    expect(superseded.rounds[1].audit.kind).toBe("full");
    expect(readdirSync(dirname(paths.jsonPath)).some((name) => name.startsWith("superseded-"))).toBe(true);
  });

  test("carries an open remediation obligation across a changed-patch supersession", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "supersession-remediation";
    const dataRepo = createReviewDataRepo(5);
    expect(
      runStart(repository, dataRepo, item, baseSha, {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(runDisposition(repository, item, "E1-R1-F1", "accepted", "will fix").status).toBe(0);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);
    writeFileSync(`${repository}/change.txt`, "review me\nfix folded into the changed patch\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Change reviewed patch"]);

    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.supersessions).toHaveLength(1);
    expect(ledger.rounds).toHaveLength(2);
    expect(ledger.rounds[1].audit.kind).toBe("remediation");
    expect(ledger.rounds[1].audit.obligations).toEqual([
      {findingId: "E1-R1-F1", status: "fixed", evidence: "verified", type: "remediation"},
    ]);
  });

  test("carries an open documentation obligation across a changed-patch supersession", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "supersession-documentation";
    const dataRepo = createReviewDataRepo(5);
    expect(
      runStart(repository, dataRepo, item, baseSha, {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Document the limitation"]);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);
    writeFileSync(`${repository}/change.txt`, "review me\nchanged patch\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Change reviewed patch"]);

    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.supersessions).toHaveLength(1);
    expect(ledger.rounds).toHaveLength(2);
    expect(ledger.rounds[1].audit.obligations).toEqual([
      {findingId: "E1-R1-F1", status: "documented", evidence: "verified", type: "documentation"},
    ]);
  });

  test("carries a reversal-created obligation across a changed-patch supersession", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "supersession-reversal";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, baseSha, {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Document the limitation"]);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted", "owner ruled: fix it", ["--owner"]).status,
    ).toBe(0);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);
    writeFileSync(`${repository}/change.txt`, "review me\nfix folded into the changed patch\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Change reviewed patch"]);

    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.supersessions).toHaveLength(1);
    expect(ledger.rounds.at(-1).audit.obligations).toEqual([
      {findingId: "E1-R1-F1#2", status: "fixed", evidence: "verified", type: "remediation"},
    ]);
  });

  test("refuses a base refresh at an unchanged HEAD while a reversal's obligation is open", () => {
    // The same-HEAD remediation guard must hold on every path, not only same-base:
    // shrinking the base to a mid-series ancestor changes the patch series without
    // moving HEAD, and used to reach the reviewer with no fix committed. (The
    // patch-equivalent variant of this cannot be constructed - an unchanged HEAD with
    // a changed base always changes the series except for empty-patch edge commits -
    // so the guard is placed path-independently instead of per-path.)
    const {repository, baseSha} = createReviewRepository();
    const item = "refresh-unfixed-reversal";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, baseSha, {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Document the limitation"]);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted", "owner ruled: fix it", ["--owner"]).status,
    ).toBe(0);

    const midSeriesBase = git(repository, ["rev-parse", "HEAD~1"]);
    const refreshed = runStart(repository, dataRepo, item, midSeriesBase);
    expect(refreshed.status).toBe(1);
    expect(refreshed.stderr).toContain("implement and commit");
  });

  test("keeps a documentation obligation live through a patch-equivalent rebase", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "base-delta-documentation";
    const dataRepo = createReviewDataRepo(9);
    // The doc is part of the reviewed series BEFORE the first round, so the later
    // rebase replays an unchanged patch series.
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Document the limitation"]);
    expect(
      runStart(repository, dataRepo, item, baseSha, {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.supersessions ?? []).toHaveLength(0);
    expect(ledger.rounds.at(-1).audit.kind).toBe("base-delta");
    expect(ledger.rounds.at(-1).audit.obligations).toEqual([
      {findingId: "E1-R1-F1", status: "documented", evidence: "verified", type: "documentation"},
    ]);
  });

  test("keeps the tripwire armed through a patch-equivalent rebase", () => {
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "base-delta-tripwire";
    const dataRepo = createReviewDataRepo(9);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    let ledger = createReviewLedger({
      item,
      branch: "feature/review-receipt",
      baseRef: "master",
      baseSha,
      patchIds: [patchId(repository, headSha)],
    });
    for (const roundNumber of [1, 2]) {
      ledger = addReviewRound(ledger, {
        headSha,
        model: "codex (default)",
        reviewedAt: `2026-08-14T12:00:0${roundNumber}Z`,
        review: {
          summary: "churn",
          findings: [{
            priority: "P2",
            title: `Guard interaction ${roundNumber}`,
            evidence: "the previous fix created this",
            impact: "regression",
            direction: "patch it",
            confidence: "high",
            origin: "remediation",
          }],
        },
      });
      ledger = recordDisposition(ledger, `E1-R${roundNumber}-F1`, "rejected", "Not reproducible on re-check");
    }
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    const refused = runStart(repository, dataRepo, item);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("remediation-churn tripwire");
  });

  test("keeps the tripwire armed across a changed-patch supersession", () => {
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "supersession-tripwire";
    const dataRepo = createReviewDataRepo(9);
    seedTripwireLedger(repository, item, baseSha, headSha);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    const refused = runStart(repository, dataRepo, item);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("remediation-churn tripwire");
  });

  test("records a limitation disposition with its doc path and gates P0/P1 on owner attribution", () => {
    const {repository} = createReviewRepository();
    const item = "limitation-disposition";
    const dataRepo = createReviewDataRepo(9);
    const findings = [fakeFinding(), fakeFinding({priority: "P1", title: "High severity defect"})];
    expect(
      runStart(repository, dataRepo, item, "master", {FAKE_FINDINGS_JSON: JSON.stringify(findings)}).status,
    ).toBe(0);

    const limited = runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the documented bar", [
      "--doc",
      "docs/limits.md",
    ]);
    expect(limited.status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds[0].findings[0].disposition).toEqual({
      kind: "accepted-as-limitation",
      reason: "below the documented bar",
      doc: "docs/limits.md",
      causality: "introduced",
      decidedAfterRound: 1,
    });

    const withoutOwner = runDisposition(repository, item, "E1-R1-F2", "accepted-as-limitation", "too costly", [
      "--doc",
      "docs/limits.md",
    ]);
    expect(withoutOwner.status).toBe(1);
    expect(withoutOwner.stderr).toContain("owner");
    const withOwner = runDisposition(
      repository,
      item,
      "E1-R1-F2",
      "accepted-as-limitation",
      "owner ruled 2026-08-14: below the bar",
      ["--doc", "docs/limits.md", "--owner"],
    );
    expect(withOwner.status).toBe(0);
    expect(readLedgerJson(repository, item).rounds[0].findings[1].disposition.owner).toBe(true);
  });

  test("delegates only to an authority-bound, active, committed item that preserves the finding", () => {
    const {repository} = createReviewRepository();
    const item = "causal-delegation";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding({causality: "pre-existing"})]),
      }).status,
    ).toBe(0);

    const missing = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", "follow-up-item", "--urgency", "normal", "--data-repo", dataRepo],
    );
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("follow-up-item");

    const followUpPath = `${dataRepo}/items/follow-up-item.md`;
    writeFileSync(
      followUpPath,
      followUpItemText(item, "E1-R1-F1"),
    );
    const untracked = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", "follow-up-item", "--urgency", "normal", "--data-repo", dataRepo],
    );
    expect(untracked.status).toBe(1);
    expect(untracked.stderr).toContain("committed");

    writeFileSync(followUpPath, followUpItemText(item, "E1-R1-F1", "idea", false));
    commitDataRepo(dataRepo, "Add incomplete follow-up");
    const incomplete = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", "follow-up-item", "--urgency", "normal", "--data-repo", dataRepo],
    );
    expect(incomplete.status).toBe(1);
    expect(incomplete.stderr).toContain("Review finding:");

    writeFileSync(followUpPath, followUpItemText(item, "E1-R1-F1", "dropped"));
    commitDataRepo(dataRepo, "Make follow-up terminal");
    const terminal = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", "follow-up-item", "--urgency", "normal", "--data-repo", dataRepo],
    );
    expect(terminal.status).toBe(1);
    expect(terminal.stderr).toContain("active");

    writeFileSync(`${dataRepo}/items/follow-up-target.md`, followUpItemText(item, "E1-R1-F1"));
    unlinkSync(followUpPath);
    symlinkSync("follow-up-target.md", followUpPath);
    commitDataRepo(dataRepo, "Make follow-up a symlink");
    const symlinked = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", "follow-up-item", "--urgency", "normal", "--data-repo", dataRepo],
    );
    expect(symlinked.status).toBe(1);
    expect(symlinked.stderr).toContain("regular file");

    unlinkSync(followUpPath);
    writeFileSync(followUpPath, followUpItemText(item, "E1-R1-F1"));
    commitDataRepo(dataRepo, "Activate follow-up");

    writeFileSync(`${dataRepo}/items/${item}.md`, followUpItemText(item, "E1-R1-F1"));
    commitDataRepo(dataRepo, "Add review context to source item");
    const selfDelegated = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", item, "--urgency", "normal", "--data-repo", dataRepo],
    );
    expect(selfDelegated.status).toBe(1);
    expect(selfDelegated.stderr).toContain("separate");

    const otherDataRepo = createReviewDataRepo(9);
    mkdirSync(`${otherDataRepo}/items`, {recursive: true});
    writeFileSync(`${otherDataRepo}/items/follow-up-item.md`, followUpItemText(item, "E1-R1-F1"));
    commitDataRepo(otherDataRepo, "Add follow-up to wrong board");
    const wrongBoard = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", "follow-up-item", "--urgency", "normal", "--data-repo", otherDataRepo],
    );
    expect(wrongBoard.status).toBe(1);
    expect(wrongBoard.stderr).toContain("policy authority");

    const delegated = runDisposition(
      repository,
      item,
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      ["--tracks", "follow-up-item", "--urgency", "normal"],
      {LOOPS_DATA_REPO: dataRepo},
    );
    expect(delegated.status).toBe(0);
    expect(runStatus(repository, item, repository, dataRepo).stdout).toContain("REVIEW_STATUS=passed");
    expect(readLedgerJson(repository, item).rounds[0].findings[0].disposition).toMatchObject({
      kind: "delegated-follow-up",
      causality: "pre-existing",
      tracks: "follow-up-item",
      urgency: "normal",
    });

    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const repeatedLedger = carryForwardDispositions(addReviewRound(readLedgerJson(repository, item), {
      headSha: git(repository, ["rev-parse", "HEAD"]),
      model: "codex (default)",
      reviewedAt: "2026-08-23T14:00:00Z",
      review: {
        summary: "Repeated contextual finding",
        findings: [{
          priority: "P2",
          title: "Lock loss on crash",
          file: "change.txt",
          line: 1,
          evidence: "lock file survives a crash",
          impact: "next writer waits forever",
          direction: "document or fix the recovery path",
          confidence: "high",
          origin: "original",
          causality: "pre-existing",
          repeatedFrom: ["E1-R1-F1"],
        }],
      },
    }));
    writeFileSync(paths.jsonPath, `${JSON.stringify(repeatedLedger)}\n`);
    const carriedStatus = runStatus(repository, item, repository, dataRepo);
    expect(carriedStatus.status).toBe(0);
    expect(carriedStatus.stdout).toContain("REVIEW_STATUS=passed");

    const supersededLedger = addReviewRound(
      supersedeLedgerBase(repeatedLedger, {
        baseRef: "master",
        baseSha: "new-base",
        archivedAt: "2026-08-23T14:30:00Z",
      }),
      {
        headSha: git(repository, ["rev-parse", "HEAD"]),
        model: "codex (default)",
        reviewedAt: "2026-08-23T15:00:00Z",
        review: {summary: "Clean current epoch", findings: []},
      },
    );
    writeFileSync(paths.jsonPath, `${JSON.stringify(supersededLedger)}\n`);
    expect(runStatus(repository, item, repository, dataRepo).stdout).toContain("REVIEW_STATUS=passed");

    writeFileSync(followUpPath, followUpItemText(item, "E1-R1-F1", "dropped"));
    commitDataRepo(dataRepo, "Drop delegated follow-up");
    const droppedStatus = runStatus(repository, item, repository, dataRepo);
    expect(droppedStatus.status).toBe(1);
    expect(droppedStatus.stdout).toContain("must remain active");

    writeFileSync(followUpPath, followUpItemText(item, "E1-R1-F1", "idea", false));
    commitDataRepo(dataRepo, "Erase delegated follow-up context");
    const incompleteStatus = runStatus(repository, item, repository, dataRepo);
    expect(incompleteStatus.status).toBe(1);
    expect(incompleteStatus.stdout).toContain("must contain Review finding:");
  });

  test("rejects an absolute or traversal doc path at recording time", () => {
    const {repository} = createReviewRepository();
    const item = "doc-path-shape";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);

    for (const doc of ["/etc/limits.md", "../outside.md"]) {
      const result = runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        doc,
      ]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("repository-relative");
    }
  });

  test("refuses the next round until the documentation obligation's path is a tracked regular file", () => {
    const {repository} = createReviewRepository();
    const item = "missing-documentation";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);

    const missing = runStart(repository, dataRepo, item);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("tracked regular file");

    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Document the lock limitation"]);

    const confirmed = runStart(repository, dataRepo, item);
    expect(confirmed.status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds).toHaveLength(2);
    expect(ledger.rounds[1].findings).toEqual([]);
    expect(ledger.rounds[1].audit.obligations).toEqual([
      {findingId: "E1-R1-F1", status: "documented", evidence: "verified", type: "documentation"},
    ]);
    const status = runStatus(repository, item);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("REVIEW_STATUS=passed");
  });

  test("rejects a symlinked doc path at the start gate", () => {
    const {repository} = createReviewRepository();
    const item = "symlinked-doc";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);

    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/real.md`, "documented elsewhere\n");
    symlinkSync("../real.md", `${repository}/docs/limits.md`);
    git(repository, ["add", "real.md", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Symlink the doc path"]);

    const result = runStart(repository, dataRepo, item);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("tracked regular file");
  });

  test("rejects a doc path that resolves to a directory at the start gate", () => {
    const {repository} = createReviewRepository();
    const item = "directory-doc";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs",
      ]).status,
    ).toBe(0);
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "content lives below the recorded path\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Commit a directory at the doc path"]);

    const result = runStart(repository, dataRepo, item);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("tracked regular file");
  });

  test("keeps an incomplete documentation result actionable even with an empty findings array", () => {
    const {repository} = createReviewRepository();
    const item = "incomplete-documentation";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "unrelated text\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Add an unrelated doc"]);

    const result = runStart(repository, dataRepo, item, "master", {FAKE_DOC_STATUS: "incomplete"});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("must remain an actionable finding");
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.failures).toHaveLength(1);
  });

  test("walks the owner-reversal chain: documented, reversed, unchanged-HEAD refusal, then a required fresh obligation", () => {
    const {repository} = createReviewRepository();
    const item = "limitation-reversal";
    const dataRepo = createReviewDataRepo(9);
    expect(
      runStart(repository, dataRepo, item, "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Document the lock limitation"]);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    expect(runStatus(repository, item).stdout).toContain("REVIEW_STATUS=passed");

    const withoutOwner = runDisposition(repository, item, "E1-R1-F1", "accepted", "changed my mind");
    expect(withoutOwner.status).toBe(1);
    const reversal = runDisposition(repository, item, "E1-R1-F1", "accepted", "owner ruled: fix it", ["--owner"]);
    expect(reversal.status).toBe(0);
    const reversed = readLedgerJson(repository, item);
    expect(reversed.rounds[0].findings[0].disposition).toEqual({
      kind: "accepted",
      reason: "owner ruled: fix it",
      causality: "introduced",
      owner: true,
      decidedAfterRound: 2,
    });
    expect(reversed.rounds[0].findings[0].history).toEqual([
      {
        kind: "accepted-as-limitation",
        reason: "below the bar",
        doc: "docs/limits.md",
        causality: "introduced",
        decidedAfterRound: 1,
      },
    ]);

    const unchangedHead = runStart(repository, dataRepo, item);
    expect(unchangedHead.status).toBe(1);
    expect(unchangedHead.stderr).toContain("implement and commit");
    const reopenedStatus = runStatus(repository, item);
    expect(reopenedStatus.status).toBe(1);
    expect(reopenedStatus.stdout).toContain("open obligation");

    writeFileSync(`${repository}/change.txt`, "review me\ncrash-safe now\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Fix the reversed limitation"]);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const confirmed = readLedgerJson(repository, item);
    expect(confirmed.rounds).toHaveLength(3);
    expect(confirmed.rounds[2].audit.obligations).toEqual([
      {findingId: "E1-R1-F1#2", status: "fixed", evidence: "verified", type: "remediation"},
    ]);
    expect(runStatus(repository, item).stdout).toContain("REVIEW_STATUS=passed");
  });

  /** Two completed remediation-dominated rounds at the given head, all findings
   * rejected so the round loop itself may continue. */
  function seedTripwireLedger(repository: string, item: string, baseSha: string, headSha: string): void {
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    let ledger = createReviewLedger({item, branch: "feature/review-receipt", baseRef: "master", baseSha});
    for (const roundNumber of [1, 2]) {
      ledger = addReviewRound(ledger, {
        headSha,
        model: "codex (default)",
        reviewedAt: `2026-08-14T12:00:0${roundNumber}Z`,
        review: {
          summary: "churn",
          findings: [{
            priority: "P2",
            title: `Guard interaction ${roundNumber}`,
            evidence: "the previous fix created this",
            impact: "regression",
            direction: "patch it",
            confidence: "high",
            origin: "remediation",
          }],
        },
      });
      ledger = recordDisposition(ledger, `E1-R${roundNumber}-F1`, "rejected", "Not reproducible on re-check");
    }
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
  }

  test("refuses the round after two remediation-dominated rounds until a step-back note is supplied", () => {
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "tripwire-armed";
    const dataRepo = createReviewDataRepo(9);
    seedTripwireLedger(repository, item, baseSha, headSha);

    const refused = runStart(repository, dataRepo, item);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("rounds E1-R1 and E1-R2");
    expect(refused.stderr).toContain("1/1");
    expect(refused.stderr).toContain("--step-back");
  });

  test("rejects a pre-trigger step-back note and accepts an updated one", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "tripwire-freshness";
    const dataRepo = createReviewDataRepo(9);
    writeFileSync(`${repository}/step-back.md`, "Invariants: none yet. Decision: continue.\n");
    git(repository, ["add", "step-back.md"]);
    git(repository, ["commit", "-q", "-m", "Write a note before the tripwire fired"]);
    const headWithNote = git(repository, ["rev-parse", "HEAD"]);
    seedTripwireLedger(repository, item, baseSha, headWithNote);

    const stale = runStart(repository, dataRepo, item, "master", {}, ["--step-back", "step-back.md"]);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("unchanged from round E1-R2");

    writeFileSync(
      `${repository}/step-back.md`,
      "Invariants: lock identity, release-on-crash. Decision: rewrite from the invariant list. Covers E1-R1-F1, E1-R2-F1.\n",
    );
    git(repository, ["add", "step-back.md"]);
    git(repository, ["commit", "-q", "-m", "Step back after rounds 1 and 2"]);

    const accepted = runStart(repository, dataRepo, item, "master", {}, ["--step-back", "step-back.md"]);
    expect(accepted.status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds).toHaveLength(3);
    expect(ledger.rounds[2].stepBack).toEqual({
      path: "step-back.md",
      triggerRounds: [1, 2],
      triggerRoundIds: ["E1-R1", "E1-R2"],
    });
  });

  test("fails closed when the triggering round's reviewed tree is unavailable", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "tripwire-pruned-trigger";
    const dataRepo = createReviewDataRepo(9);
    seedTripwireLedger(repository, item, baseSha, "0123456789abcdef0123456789abcdef01234567");
    writeFileSync(
      `${repository}/step-back.md`,
      "Invariants: lock identity. Decision: rewrite. Covers E1-R1-F1, E1-R2-F1.\n",
    );
    git(repository, ["add", "step-back.md"]);
    git(repository, ["commit", "-q", "-m", "Fresh step-back note"]);

    const result = runStart(repository, dataRepo, item, "master", {}, ["--step-back", "step-back.md"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("reviewed tree");
    expect(result.stderr).toContain("not available");
  });

  test("refuses --step-back while no tripwire is armed", () => {
    const {repository} = createReviewRepository();
    const item = "step-back-unarmed";
    const dataRepo = createReviewDataRepo(9);
    writeFileSync(`${repository}/step-back.md`, "premature\n");
    git(repository, ["add", "step-back.md"]);
    git(repository, ["commit", "-q", "-m", "Premature note"]);

    const result = runStart(repository, dataRepo, item, "master", {}, ["--step-back", "step-back.md"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no remediation-churn tripwire is armed");
  });

  test("starts a fresh confirming review after an accepted fix is rebased", () => {
    const { repository, baseSha, headSha } = createReviewRepository();
    const item = "accepted-finding";
    const dataRepo = createReviewDataRepo(5);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), { recursive: true });
    let ledger = addReviewRound(
      createReviewLedger({
        item,
        branch: "feature/review-receipt",
        baseRef: baseSha,
        baseSha,
        patchIds: [patchId(repository, headSha)],
      }),
      {
        headSha,
        model: "codex (default)",
        reviewedAt: "2026-07-21T12:00:00Z",
        review: {
          summary: "fix required",
          findings: [{
            priority: "P1",
            title: "Defect",
            evidence: "The defect remains",
            impact: "Incorrect behavior",
            direction: "Fix it",
            confidence: "high",
          }],
        },
      },
    );
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "Will fix", {causality: "introduced"});
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    const result = runStart(repository, dataRepo, item);

    expect(result.status).toBe(0);
    const refreshed = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    expect(refreshed.rounds).toHaveLength(2);
    expect(refreshed.rounds[1].audit.kind).toBe("base-delta");
    expect(refreshed.rounds[1].audit.obligations).toEqual([
      {findingId: "E1-R1-F1", status: "fixed", evidence: "verified", type: "remediation"},
    ]);
    expect(refreshed.rounds[1].findings).toEqual([]);
    expect(readdirSync(dirname(paths.jsonPath)).some((name) => name.startsWith("superseded-"))).toBe(false);
  });
});

describe("cli-review scoped confirmation", () => {
  /** Data repo whose review policy opts into scoped confirmation rounds. */
  function createScopedDataRepo(confirmation: string): string {
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    writeFileSync(
      `${dataRepo}/loops.json`,
      `${JSON.stringify({review: {reviewer: "codex", maxRounds: 5, confirmation}})}\n`,
    );
    return dataRepo;
  }

  /** A branch whose reviewed range spans two files, with a first round that accepted a
   * finding and a fix commit touching only one of them, so a scoped round's narrower
   * range is visible in the manifest rather than merely asserted. */
  function createConfirmationRepository(): {
    repository: string;
    baseSha: string;
    firstHeadSha: string;
    item: string;
  } {
    const {repository, baseSha} = createReviewRepository();
    writeFileSync(`${repository}/other.txt`, "untouched by the fix\n");
    git(repository, ["add", "other.txt"]);
    git(repository, ["commit", "-q", "-m", "Add a second reviewed file"]);
    return {repository, baseSha, firstHeadSha: git(repository, ["rev-parse", "HEAD"]), item: "scoped-confirmation"};
  }

  /** Round 1 with one accepted finding, then the fix commit that answers it. */
  function acceptAndFix(repository: string, item: string, baseSha: string, firstHeadSha: string): void {
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    let ledger = addReviewRound(
      createReviewLedger({item, branch: "feature/review-receipt", baseRef: baseSha, baseSha}),
      {
        headSha: firstHeadSha,
        model: "codex (default)",
        reviewedAt: "2026-08-18T12:00:00Z",
        review: {
          summary: "one defect",
          findings: [
            {
              priority: "P1",
              title: "Defect",
              file: "change.txt",
              evidence: "broken",
              impact: "incorrect",
              direction: "fix it",
              confidence: "high",
            },
          ],
        },
      },
    );
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix", {causality: "introduced"});
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    writeFileSync(`${repository}/change.txt`, "review me\nfix applied\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Apply fix"]);
  }

  test("runs the obligation pass alone over the remediation range when the round qualifies", () => {
    const {repository, baseSha, firstHeadSha, item} = createConfirmationRepository();
    const dataRepo = createScopedDataRepo("scoped");
    acceptAndFix(repository, item, baseSha, firstHeadSha);
    const log = `${mkdtempSync(`${tmpdir()}/loops-fake-log-`)}/passes.log`;

    const result = runStart(repository, dataRepo, item, baseSha, {FAKE_CODEX_LOG: log});

    expect(result.status).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["diff"]);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds).toHaveLength(2);
    const audit = ledger.rounds[1].audit;
    expect(audit.kind).toBe("remediation");
    expect(audit.scope).toBe("remediation-range");
    // The recorded manifest is the range the reviewer actually saw: the fix delta, not
    // base..HEAD; otherwise the ledger would claim coverage nobody asked for.
    expect(audit.manifest.baseSha).toBe(firstHeadSha);
    expect(audit.manifest.files.map((file: {path: string}) => file.path)).toEqual(["change.txt"]);
  });

  test("keeps the full range and every pass when the policy leaves confirmation at full", () => {
    const {repository, baseSha, firstHeadSha, item} = createConfirmationRepository();
    const dataRepo = createScopedDataRepo("full");
    acceptAndFix(repository, item, baseSha, firstHeadSha);
    const log = `${mkdtempSync(`${tmpdir()}/loops-fake-log-`)}/passes.log`;

    const result = runStart(repository, dataRepo, item, baseSha, {
      FAKE_CODEX_LOG: log,
      FAKE_UNION_REMEDIATION: "1",
    });

    expect(result.status).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["diff", "integration", "adversarial"]);
    const ledger = readLedgerJson(repository, item);
    const audit = ledger.rounds[1].audit;
    expect(audit.scope).toBeUndefined();
    expect(audit.manifest.baseSha).toBe(baseSha);
    expect(audit.manifest.files.map((file: {path: string}) => file.path).sort()).toEqual(["change.txt", "other.txt"]);
  });

  test("does not narrow a round that owes no remediation", () => {
    const {repository, baseSha, item} = createConfirmationRepository();
    const dataRepo = createScopedDataRepo("scoped");
    const log = `${mkdtempSync(`${tmpdir()}/loops-fake-log-`)}/passes.log`;

    const result = runStart(repository, dataRepo, item, baseSha, {FAKE_CODEX_LOG: log});

    expect(result.status).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["diff", "integration", "adversarial"]);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds[0].audit.kind).toBe("full");
    expect(ledger.rounds[0].audit.scope).toBeUndefined();
    expect(ledger.rounds[0].audit.manifest.baseSha).toBe(baseSha);
  });

  test("does not narrow a round whose configured passes omit the diff pass", () => {
    const {repository, baseSha, firstHeadSha, item} = createConfirmationRepository();
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-data-`);
    writeFileSync(
      `${dataRepo}/loops.json`,
      `${JSON.stringify({
        review: {reviewer: "codex", maxRounds: 5, confirmation: "scoped", auditPasses: ["integration", "adversarial"]},
      })}\n`,
    );
    acceptAndFix(repository, item, baseSha, firstHeadSha);
    const log = `${mkdtempSync(`${tmpdir()}/loops-fake-log-`)}/passes.log`;

    const result = runStart(repository, dataRepo, item, baseSha, {
      FAKE_CODEX_LOG: log,
      FAKE_UNION_REMEDIATION: "1",
    });

    expect(result.status).toBe(0);
    // The narrowed round IS the diff pass. With diff excluded there is nothing to
    // narrow to, and scoping would run integration over the fix delta - the pass the
    // contract says to skip - so the round stays full.
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["integration", "adversarial"]);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds[1].audit.scope).toBeUndefined();
    expect(ledger.rounds[1].audit.manifest.baseSha).toBe(baseSha);
  });

  test("does not narrow a round that still owes a documentation obligation", () => {
    const {repository, baseSha, item} = createConfirmationRepository();
    const dataRepo = createScopedDataRepo("scoped");
    expect(
      runStart(repository, dataRepo, item, baseSha, {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }).status,
    ).toBe(0);
    expect(
      runDisposition(repository, item, "E1-R1-F1", "accepted-as-limitation", "below the bar", [
        "--doc",
        "docs/limits.md",
      ]).status,
    ).toBe(0);
    mkdirSync(`${repository}/docs`, {recursive: true});
    writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
    git(repository, ["add", "docs/limits.md"]);
    git(repository, ["commit", "-q", "-m", "Document the limitation"]);
    const log = `${mkdtempSync(`${tmpdir()}/loops-fake-log-`)}/passes.log`;

    const result = runStart(repository, dataRepo, item, baseSha, {FAKE_CODEX_LOG: log});

    expect(result.status).toBe(0);
    // A documentation obligation is verified against the whole reviewed range, not the
    // fix delta; the artifact it names need not be in any remediation commit.
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["diff", "integration", "adversarial"]);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds[1].audit.scope).toBeUndefined();
    expect(ledger.rounds[1].audit.manifest.baseSha).toBe(baseSha);
  });
});

describe("cli-review conditional reviewer routing", () => {
  function routingDataRepo(review: Record<string, unknown>): string {
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-routing-`);
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review})}\n`);
    return dataRepo;
  }

  test("a matching alternative can supply the reviewer and forwards Claude model and effort", () => {
    const {repository} = createReviewRepository();
    const dataRepo = routingDataRepo({
      alternatives: [{when: {harness: "codex", model: "gpt"}, reviewer: "claude", model: "opus", effort: "high"}],
    });
    const argsLog = `${mkdtempSync(`${tmpdir()}/loops-claude-args-`)}/args.log`;
    const result = runStart(repository, dataRepo, "routed", "master", {
      CLAUDE_BIN: createFakeClaude(),
      FAKE_CLAUDE_ARGS: argsLog,
    }, ["--implementer-harness", "codex-cli", "--implementer-model", "gpt-5.6-sol"]);

    expect(result.status).toBe(0);
    expect(readFileSync(argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      {pass: "diff", model: "opus", effort: "high"},
      {pass: "integration", model: "opus", effort: "high"},
      {pass: "adversarial", model: "opus", effort: "high"},
    ]);
    const routing = readItemLedger(repository, "routed").rounds[0].routing;
    expect(routing.selection).toEqual({kind: "alternative", index: 0, when: {harness: "codex", model: "gpt"}});
    expect(routing.finalPasses.every((pass: any) => pass.reviewer === "claude")).toBe(true);
  });

  test("rejects an identity option whose apparent value is another flag", () => {
    const {repository} = createReviewRepository();
    const result = runStart(repository, routingDataRepo({reviewer: "codex"}), "bad-identity", "master", {}, [
      "--implementer-harness", "--implementer-model", "gpt",
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown or incomplete argument: --implementer-harness");
  });

  test("no match without a default fails, while an explicit reviewer alone succeeds", () => {
    const first = createReviewRepository();
    const dataRepo = routingDataRepo({alternatives: [{when: {harness: "claude"}, reviewer: "codex"}]});
    const noMatch = runStart(first.repository, dataRepo, "no-match", "master", {}, [
      "--implementer-harness", "codex",
    ]);
    expect(noMatch.status).toBe(1);
    expect(noMatch.stderr).toContain("no reviewer configured");

    const second = createReviewRepository();
    expect(runStart(second.repository, routingDataRepo({}), "explicit", "master", {}, ["--reviewer", "codex"]).status).toBe(0);
  });

  test("missing identity fields warn and preserve the configured default", () => {
    const {repository} = createReviewRepository();
    const dataRepo = routingDataRepo({
      reviewer: "codex",
      alternatives: [{when: {harness: "codex", model: "gpt"}, reviewer: "claude"}],
    });
    const result = runStart(repository, dataRepo, "missing-identity");
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("missing implementer identity fields: harness, model");
    expect(readItemLedger(repository, "missing-identity").rounds[0].routing.selection).toEqual({kind: "default"});
  });

  test("a failed-attempt retry keeps its saved tuples across config edits and accepts explicit overrides", () => {
    const {repository} = createReviewRepository();
    const dataRepo = routingDataRepo({
      reviewer: "codex",
      alternatives: [{when: {harness: "codex"}, reviewer: "codex", model: "saved-model", effort: "high"}],
    });
    const identityArgs = ["--implementer-harness", "codex-cli"];
    expect(runStart(repository, dataRepo, "retry-routing", "master", {FAKE_SKIP_FILE: "1"}, identityArgs).status).toBe(1);
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review: {
      reviewer: "codex",
      alternatives: [{when: {harness: "codex"}, reviewer: "codex", model: "changed-model", effort: "low"}],
    }})}\n`);
    const retry = runStart(repository, dataRepo, "retry-routing", "master", {}, [
      ...identityArgs,
      "--effort", "medium",
    ]);
    expect(retry.status).toBe(0);
    const ledger = readItemLedger(repository, "retry-routing");
    expect(ledger.rounds[0].routing.finalPasses.every((pass: any) => pass.model === "saved-model" && pass.effort === "medium")).toBe(true);
    expect(ledger.rounds[0].routing.retryOf).toBe("E1-R1-a");
  });

  test("a default-only failed attempt also pins its retry tuple across config edits", () => {
    const {repository} = createReviewRepository();
    const dataRepo = routingDataRepo({reviewer: "codex", model: "saved-default", effort: "high"});
    expect(runStart(repository, dataRepo, "default-retry", "master", {FAKE_SKIP_FILE: "1"}).status).toBe(1);
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review: {
      reviewer: "codex", model: "changed-default", effort: "low",
    }})}\n`);
    expect(runStart(repository, dataRepo, "default-retry").status).toBe(0);
    const ledger = readItemLedger(repository, "default-retry");
    expect(ledger.failures[0].routing.finalPasses.every((pass: any) => pass.model === "saved-default")).toBe(true);
    expect(ledger.rounds[0].routing.finalPasses.every((pass: any) => pass.model === "saved-default" && pass.effort === "high")).toBe(true);
  });

  test("a new identity-less epoch rejects later identity addition", () => {
    const {repository} = createReviewRepository();
    const dataRepo = routingDataRepo({reviewer: "codex"});
    expect(runStart(repository, dataRepo, "fixed-empty-identity", "master", {FAKE_SKIP_FILE: "1"}).status).toBe(1);
    const before = readItemLedger(repository, "fixed-empty-identity");
    const result = runStart(repository, dataRepo, "fixed-empty-identity", "master", {}, [
      "--implementer-harness", "codex",
    ]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("implementer harness conflicts");
    expect(readItemLedger(repository, "fixed-empty-identity")).toEqual(before);
  });

  test("a legacy failure initializes routing without consuming an extra round", () => {
    const {repository, baseSha, headSha} = createReviewRepository();
    const item = "legacy-routing-init";
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    mkdirSync(dirname(paths.jsonPath), {recursive: true});
    const legacy = {
      version: 1,
      item,
      branch: "feature/review-receipt",
      baseRef: "master",
      baseSha,
      rounds: [],
      failures: [{headSha, model: "old", attemptedAt: "2026-09-05T00:00:00Z", reason: "timeout"}],
    };
    writeFileSync(paths.jsonPath, `${JSON.stringify(legacy)}\n`);
    const result = runStart(repository, routingDataRepo({reviewer: "codex", model: "current"}), item, "master", {}, [
      "--implementer-harness", "codex",
    ]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const ledger = readItemLedger(repository, item);
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.rounds[0]).toMatchObject({epoch: 1, logicalRound: 1});
    expect(ledger.rounds[0].routing.legacyInitialization).toBe(true);
  });

  test("a new logical round resolves the current alternative configuration", () => {
    const {repository} = createReviewRepository();
    const dataRepo = routingDataRepo({
      reviewer: "codex",
      alternatives: [{when: {harness: "codex"}, reviewer: "codex", model: "round-one"}],
    });
    const identityArgs = ["--implementer-harness", "codex-cli"];
    expect(runStart(repository, dataRepo, "new-round-routing", "master", {
      FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
    }, identityArgs).status).toBe(0);
    expect(runDisposition(repository, "new-round-routing", "E1-R1-F1", "rejected", "not a defect").status).toBe(0);
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review: {
      reviewer: "codex",
      alternatives: [{when: {harness: "codex"}, reviewer: "codex", model: "round-two"}],
    }})}\n`);
    expect(runStart(repository, dataRepo, "new-round-routing", "master", {}, identityArgs).status).toBe(0);
    const rounds = readItemLedger(repository, "new-round-routing").rounds;
    expect(rounds[0].routing.finalPasses.every((pass: any) => pass.model === "round-one")).toBe(true);
    expect(rounds[1].routing.finalPasses.every((pass: any) => pass.model === "round-two")).toBe(true);
  });

  test("a conflicting identity is rejected without appending evidence", () => {
    const {repository} = createReviewRepository();
    const dataRepo = routingDataRepo({
      reviewer: "codex",
      alternatives: [{when: {harness: "codex"}, reviewer: "codex"}],
    });
    expect(runStart(repository, dataRepo, "identity-conflict", "master", {FAKE_SKIP_FILE: "1"}, ["--implementer-harness", "codex"]).status).toBe(1);
    const before = readItemLedger(repository, "identity-conflict");
    const conflict = runStart(repository, dataRepo, "identity-conflict", "master", {}, ["--implementer-harness", "claude"]);
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain("implementer harness conflicts");
    expect(readItemLedger(repository, "identity-conflict")).toEqual(before);
  });

  test("an alternative replaces every persona tuple", () => {
    const {repository} = createReviewRepository();
    const dataRepo = createPersonaDataRepo({
      alternatives: [{when: {harness: "codex"}, reviewer: "codex", model: "routed-persona", effort: "low"}],
    });
    expect(runStart(repository, dataRepo, "persona-routing", "master", {}, [
      "--implementer-harness", "codex-cli",
    ]).status).toBe(0);
    const routing = readItemLedger(repository, "persona-routing").rounds[0].routing;
    expect(routing.finalPasses.map((pass: any) => pass.pass)).toEqual(["diff", "adversarial"]);
    expect(routing.finalPasses.every((pass: any) =>
      pass.reviewer === "codex" && pass.model === "routed-persona" && pass.effort === "low"
    )).toBe(true);
  });

  test("an alternative's persona override routes confirmation separately from the initial passes", () => {
    const routed = {
      when: {model: "gpt-"},
      reviewer: "claude",
      model: "opus-model",
      effort: "medium",
      personas: {confirmation: {model: "sonnet-model"}},
    };
    const runTwoRounds = (item: string, identity: string[], extra: string[] = []) => {
      const {repository} = createReviewRepository();
      const dataRepo = createPersonaDataRepo({alternatives: [routed]});
      const argsLog = `${mkdtempSync(`${tmpdir()}/loops-claude-persona-`)}/args.log`;
      const env = {CLAUDE_BIN: createFakeClaude(), FAKE_CLAUDE_ARGS: argsLog};
      expect(runStart(repository, dataRepo, item, "master", {
        ...env,
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
      }, identity).status).toBe(0);
      for (const finding of readItemLedger(repository, item).rounds[0].findings) {
        expect(runDisposition(repository, item, finding.id, "rejected", "not a defect").status).toBe(0);
      }
      expect(runStart(repository, dataRepo, item, "master", env, [...identity, ...extra]).status).toBe(0);
      return {repository, argsLog};
    };

    const matching = runTwoRounds("persona-alternative", ["--implementer-model", "gpt-6.1-sol"]);
    const invocations = readFileSync(matching.argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(invocations).toHaveLength(5);
    // A round's personas run concurrently, so their log entries can arrive in either order;
    // round 2 starts only after round 1 settles, so its entries are always last. Round 2
    // runs the round-1 personas over the full range beside confirmation.
    const byPass = (left: {pass: string}, right: {pass: string}) => left.pass.localeCompare(right.pass);
    expect(invocations.slice(0, 2).sort(byPass)).toEqual([
      {pass: "adversarial", model: "opus-model", effort: "medium"},
      {pass: "diff", model: "opus-model", effort: "medium"},
    ]);
    expect(invocations.slice(2).sort(byPass)).toEqual([
      {pass: "adversarial", model: "opus-model", effort: "medium"},
      {pass: "confirmation", model: "sonnet-model", effort: "medium"},
      {pass: "diff", model: "opus-model", effort: "medium"},
    ]);
    const rounds = readItemLedger(matching.repository, "persona-alternative").rounds;
    expect(rounds[1].routing.selection).toEqual({kind: "alternative", index: 0, when: {model: "gpt-"}});
    expect(rounds[1].routing.finalPasses).toEqual([
      {pass: "confirmation", reviewer: "claude", model: "sonnet-model", effort: "medium"},
      {pass: "diff", reviewer: "claude", model: "opus-model", effort: "medium"},
      {pass: "adversarial", reviewer: "claude", model: "opus-model", effort: "medium"},
    ]);

    const nonMatching = createReviewRepository();
    const defaultData = createPersonaDataRepo({alternatives: [routed]});
    expect(runStart(nonMatching.repository, defaultData, "persona-default", "master", {
      FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
    }, ["--implementer-model", "claude-opus-5-5"]).status).toBe(0);
    for (const finding of readItemLedger(nonMatching.repository, "persona-default").rounds[0].findings) {
      expect(runDisposition(nonMatching.repository, "persona-default", finding.id, "rejected", "not a defect").status).toBe(0);
    }
    expect(runStart(nonMatching.repository, defaultData, "persona-default", "master", {}, [
      "--implementer-model", "claude-opus-5-5",
    ]).status).toBe(0);
    const defaultRounds = readItemLedger(nonMatching.repository, "persona-default").rounds;
    expect(defaultRounds[0].routing.selection).toEqual({kind: "default"});
    expect(defaultRounds[0].routing.finalPasses).toEqual([
      {pass: "diff", reviewer: "codex", model: "sol-model", effort: "high"},
      {pass: "adversarial", reviewer: "codex", model: "sol-model", effort: "high"},
    ]);
    expect(defaultRounds[1].routing.finalPasses).toEqual([
      {pass: "confirmation", reviewer: "codex", model: "terra-model", effort: "medium"},
      {pass: "diff", reviewer: "codex", model: "sol-model", effort: "high"},
      {pass: "adversarial", reviewer: "codex", model: "sol-model", effort: "high"},
    ]);

    const explicit = runTwoRounds("persona-explicit", ["--implementer-model", "gpt-6.1-sol"], ["--model", "flag-model"]);
    expect(readItemLedger(explicit.repository, "persona-explicit").rounds[1].routing.finalPasses).toEqual([
      {pass: "confirmation", reviewer: "claude", model: "flag-model", effort: "medium"},
      {pass: "diff", reviewer: "claude", model: "flag-model", effort: "medium"},
      {pass: "adversarial", reviewer: "claude", model: "flag-model", effort: "medium"},
    ]);
  });

  test("a confirmation retry keeps its saved persona-override tuple across config edits", () => {
    const {repository} = createReviewRepository();
    const routed = (confirmationModel: string) => ({
      when: {model: "gpt-"},
      reviewer: "codex",
      model: "opus-model",
      effort: "medium",
      personas: {confirmation: {model: confirmationModel}},
    });
    const dataRepo = createPersonaDataRepo({alternatives: [routed("sonnet-model")]});
    const identity = ["--implementer-model", "gpt-6.1-sol"];
    expect(runStart(repository, dataRepo, "persona-retry", "master", {
      FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
    }, identity).status).toBe(0);
    for (const finding of readItemLedger(repository, "persona-retry").rounds[0].findings) {
      expect(runDisposition(repository, "persona-retry", finding.id, "rejected", "not a defect").status).toBe(0);
    }
    expect(runStart(repository, dataRepo, "persona-retry", "master", {FAKE_SKIP_FILE: "1"}, identity).status).toBe(1);
    const config = JSON.parse(readFileSync(`${dataRepo}/loops.json`, "utf8"));
    config.review.alternatives = [routed("changed-model")];
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify(config)}\n`);
    const retry = runStart(repository, dataRepo, "persona-retry", "master", {}, identity);
    expect(retry.stderr).toBe("");
    expect(retry.status).toBe(0);
    const ledger = readItemLedger(repository, "persona-retry");
    // The round-1 personas run beside confirmation; the edited override must not reach
    // the confirmation tuple the failed attempt saved.
    const savedPasses = [
      {pass: "confirmation", reviewer: "codex", model: "sonnet-model", effort: "medium"},
      {pass: "diff", reviewer: "codex", model: "opus-model", effort: "medium"},
      {pass: "adversarial", reviewer: "codex", model: "opus-model", effort: "medium"},
    ];
    expect(ledger.failures.at(-1).routing.finalPasses).toEqual(savedPasses);
    expect(ledger.rounds[1].routing.finalPasses).toEqual(savedPasses);
    expect(ledger.rounds[1].routing.retryOf).toBe("E1-R2-a");
  });

  test("rejects Cursor effort and never falls through a failed selected adapter", () => {
    const first = createReviewRepository();
    const cursor = runStart(first.repository, routingDataRepo({
      reviewer: "codex",
      alternatives: [{when: {harness: "codex"}, reviewer: "cursor", effort: "high"}],
    }), "cursor-effort", "master", {}, ["--implementer-harness", "codex"]);
    expect(cursor.status).toBe(1);
    expect(cursor.stderr).toContain("cursor reviewer does not support effort");

    const supported = createReviewRepository();
    const claudeArgs = `${mkdtempSync(`${tmpdir()}/loops-claude-override-`)}/args.log`;
    expect(runStart(supported.repository, routingDataRepo({
      alternatives: [{when: {harness: "codex"}, reviewer: "cursor", model: "routed-model", effort: "high"}],
    }), "cursor-overridden", "master", {
      CLAUDE_BIN: createFakeClaude(),
      FAKE_CLAUDE_ARGS: claudeArgs,
    }, ["--implementer-harness", "codex", "--reviewer", "claude"]).status).toBe(0);
    expect(readFileSync(claudeArgs, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      {pass: "diff", model: "routed-model", effort: "high"},
      {pass: "integration", model: "routed-model", effort: "high"},
      {pass: "adversarial", model: "routed-model", effort: "high"},
    ]);
    const overridden = readItemLedger(supported.repository, "cursor-overridden").rounds[0].routing;
    expect(overridden.explicit).toEqual({reviewer: "claude"});
    expect(overridden.finalPasses.every((pass: any) =>
      pass.reviewer === "claude" && pass.model === "routed-model" && pass.effort === "high"
    )).toBe(true);

    const second = createReviewRepository();
    const codexLog = `${mkdtempSync(`${tmpdir()}/loops-codex-fallback-`)}/passes.log`;
    const failed = runStart(second.repository, routingDataRepo({
      reviewer: "codex",
      alternatives: [{when: {harness: "codex"}, reviewer: "claude"}],
    }), "no-fallback", "master", {
      CLAUDE_BIN: createFakeClaude(),
      FAKE_CLAUDE_FAIL: "1",
      FAKE_CODEX_LOG: codexLog,
    }, ["--implementer-harness", "codex"]);
    expect(failed.status).toBe(1);
    expect(existsSync(codexLog)).toBe(false);
    expect(readItemLedger(second.repository, "no-fallback").failures[0].routing.selection.kind).toBe("alternative");
  });

  test("a scoped retry pins both its blocking and shadow persona tuples", () => {
    const {repository} = createReviewRepository();
    const dataRepo = createPersonaDataRepo({
      confirmation: "scoped",
      alternatives: [{when: {harness: "codex"}, reviewer: "codex", model: "saved-route", effort: "high"}],
    });
    const identity = ["--implementer-harness", "codex-cli"];
    expect(runStart(repository, dataRepo, "shadow-routing", "master", {
      FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
    }, identity).status).toBe(0);
    expect(runDisposition(repository, "shadow-routing", "E1-R1-F1", "accepted", "fix it", [
      "--data-repo", dataRepo,
    ]).status).toBe(0);
    writeFileSync(`${repository}/change.txt`, "review me, fixed\n");
    git(repository, ["add", "change.txt"]);
    git(repository, ["commit", "-q", "-m", "Fix boundary"]);
    expect(runStart(repository, dataRepo, "shadow-routing", "master", {
      FAKE_FAIL_PASS: "confirmation",
    }, [...identity, "--shadow-full"]).status).toBe(1);
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review: {
      reviewer: "codex",
      maxRounds: 5,
      confirmation: "scoped",
      personas: [
        {name: "diff", fromRound: 1, toRound: 1, model: "new-persona", effort: "low"},
        {name: "adversarial", fromRound: 1, toRound: 1, model: "new-persona", effort: "low"},
        {name: "confirmation", fromRound: 2, model: "new-confirmation", effort: "low"},
      ],
      alternatives: [{when: {harness: "codex"}, reviewer: "codex", model: "changed-route", effort: "low"}],
    }})}\n`);
    expect(runStart(repository, dataRepo, "shadow-routing", "master", {}, [
      ...identity, "--shadow-full",
    ]).status).toBe(0);
    const ledger = readItemLedger(repository, "shadow-routing");
    expect(ledger.failures[0].routing.finalPasses[0].model).toBe("saved-route");
    expect(ledger.failures[0].routing.shadowPasses.every((pass: any) => pass.model === "saved-route")).toBe(true);
    expect(ledger.rounds[1].routing.finalPasses[0].model).toBe("saved-route");
    expect(ledger.rounds[1].routing.shadowPasses.every((pass: any) => pass.model === "saved-route")).toBe(true);
  });
});

describe("cli-review persona engine (C2/C3)", () => {
  const finding = (priority: string) => JSON.stringify([{
    priority,
    title: "boundary defect",
    file: "change.txt",
    line: 1,
    evidence: "off by one",
    impact: "wrong result",
    direction: "fix the boundary",
    confidence: "high",
    origin: "original",
    causality: "introduced",
  }]);

  test("round 1 runs the covering personas concurrently with per-pass model and effort", () => {
    const { repository } = createReviewRepository();
    const dataRepo = createPersonaDataRepo();
    const trace = `${mkdtempSync(`${tmpdir()}/loops-trace-`)}/trace.log`;
    const result = runStart(repository, dataRepo, "persona-item", "master", {
      FAKE_CODEX_TRACE: trace,
      FAKE_CODEX_SLEEP_MS: "400",
    });
    expect(result.status).toBe(0);
    const ledger = readItemLedger(repository, "persona-item");
    const passes = ledger.rounds[0].audit.passes;
    expect(passes.map((pass: any) => pass.pass).sort()).toEqual(["adversarial", "diff"]);
    for (const pass of passes) {
      expect(pass.model).toBe("sol-model");
      expect(pass.effort).toBe("high");
      expect(typeof pass.elapsedMs).toBe("number");
    }
    // Wall time is the round's own clock, not the sum of the passes: with two 400ms
    // passes overlapping, the round costs about one pass, and the summed reviewer
    // compute is the larger number recorded beside it.
    const metrics = ledger.rounds[0].audit.metrics;
    expect(metrics.reviewerMs).toBeGreaterThan(metrics.elapsedMs);
    expect(metrics.elapsedMs).toBeLessThan(
      passes.reduce((total: number, pass: any) => total + pass.elapsedMs, 0),
    );
    // Concurrency: with each fake pass sleeping 400ms, a sequential engine would
    // start the second pass only after the first ended; overlap proves parallelism.
    const lines = readFileSync(trace, "utf8").trim().split("\n");
    const at = (pass: string, event: string) =>
      Number(lines.find((line) => line.startsWith(`${pass} ${event}`))!.split(" ")[2]);
    expect(Math.max(at("diff", "start"), at("adversarial", "start"))).toBeLessThan(
      Math.min(at("diff", "end"), at("adversarial", "end")),
    );
  });

  test("a pass failure fails the attempt while the sibling pass still completes", () => {
    const { repository } = createReviewRepository();
    const dataRepo = createPersonaDataRepo();
    const trace = `${mkdtempSync(`${tmpdir()}/loops-trace-`)}/trace.log`;
    const result = runStart(repository, dataRepo, "persona-item", "master", {
      FAKE_CODEX_TRACE: trace,
      FAKE_FAIL_PASS: "adversarial",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("adversarial pass failed");
    const ledger = readItemLedger(repository, "persona-item");
    expect(ledger.rounds).toHaveLength(0);
    expect(ledger.failures).toHaveLength(1);
    const lines = readFileSync(trace, "utf8");
    expect(lines).toContain("diff end");
    expect(lines).toContain("adversarial failed");
  });

  test("an explicit --reviewer and --model outrank every persona's own choice", () => {
    const { repository } = createReviewRepository();
    const dataRepo = createPersonaDataRepo();
    // The configured personas name sol-model; the run asks for one override instead.
    const result = runStart(repository, dataRepo, "persona-item", "master", {}, [
      "--reviewer",
      "codex",
      "--model",
      "flag-model",
      "--effort",
      "low",
    ]);
    expect(result.status).toBe(0);
    for (const pass of readItemLedger(repository, "persona-item").rounds[0].audit.passes) {
      expect(pass.model).toBe("flag-model");
      expect(pass.effort).toBe("low");
    }
  });

  describe("full confirmation rounds", () => {
    // A confirmation persona asked to cover a large full range alone reported only the
    // files it read and failed every attempt; the round-1 personas cover the full range.
    function confirmationSetup(): { repository: string; dataRepo: string } {
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo();
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P1")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "accepted", "fix it", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      writeFileSync(`${repository}/fix.txt`, "the fix\n");
      git(repository, ["add", "fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      return { repository, dataRepo };
    }
    const coveredPaths = (round: any, pass: string): string[] =>
      round.audit.passes.find((entry: any) => entry.pass === pass).coverage.files.map((file: any) => file.path).sort();

    test("round 2 runs the round-1 personas and confirmation on its own model over the full range", () => {
      const { repository, dataRepo } = confirmationSetup();
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.scope).toBeUndefined();
      expect(round.audit.manifest.files.map((file: any) => file.path).sort()).toEqual(["change.txt", "fix.txt"]);
      expect(round.audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["adversarial", "confirmation", "diff"]);
      const confirmation = round.audit.passes.find((pass: any) => pass.pass === "confirmation");
      expect(confirmation.model).toBe("terra-model");
      expect(confirmation.effort).toBe("medium");
      expect(coveredPaths(round, "diff")).toEqual(["change.txt", "fix.txt"]);
      expect(coveredPaths(round, "adversarial")).toEqual(["change.txt", "fix.txt"]);
      expect(coveredPaths(round, "confirmation")).toEqual(["change.txt", "fix.txt"]);
    });

    test("accepts confirmation coverage of only the files it inspected", () => {
      const { repository, dataRepo } = confirmationSetup();
      writeFileSync(`${repository}/second-fix.txt`, "more of the fix\n");
      git(repository, ["add", "second-fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix the other boundary"]);
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "confirmation"}).status,
      ).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(coveredPaths(round, "confirmation")).toEqual(["change.txt", "fix.txt"]);
      expect(coveredPaths(round, "diff")).toEqual(["change.txt", "fix.txt", "second-fix.txt"]);
    });

    test("still requires full coverage from the full-range personas", () => {
      const { repository, dataRepo } = confirmationSetup();
      const result = runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "diff"});
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("diff pass failed: coverage is incomplete");
    });

    test("splits a round after a rejected finding and a follow-up commit", () => {
      // A rejection opens no obligation, but the committed delta since the last reviewed
      // HEAD still needs the full range proven by the round-1 personas.
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo();
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P1")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "rejected", "not a defect", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      writeFileSync(`${repository}/fix.txt`, "a test backing the rejection\n");
      git(repository, ["add", "fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Test the boundary"]);
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["adversarial", "confirmation", "diff"]);
      expect(coveredPaths(round, "diff")).toEqual(["change.txt", "fix.txt"]);
      expect(coveredPaths(round, "confirmation")).toEqual(["change.txt", "fix.txt"]);
    });

    test("splits a same-HEAD round after a rejection, confirmation reading the full range", () => {
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo();
      writeFileSync(`${repository}/second.txt`, "more of the change\n");
      git(repository, ["add", "second.txt"]);
      git(repository, ["commit", "-q", "-m", "Extend the change"]);
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P1")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "rejected", "not a defect", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "confirmation"}).status,
      ).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["adversarial", "confirmation", "diff"]);
      expect(coveredPaths(round, "diff")).toEqual(["change.txt", "second.txt"]);
      expect(coveredPaths(round, "confirmation")).toEqual(["change.txt"]);
    });

    test("splits a patch-equivalent rebase round, keeping the base delta with the full-range passes", () => {
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo();
      mkdirSync(`${repository}/docs`, {recursive: true});
      writeFileSync(`${repository}/docs/limits.md`, "The lock is an optimisation; loss is tolerated.\n");
      git(repository, ["add", "docs/limits.md"]);
      git(repository, ["commit", "-q", "-m", "Document the limitation"]);
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P2")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "accepted-as-limitation", "below the bar", [
          "--doc",
          "docs/limits.md",
          "--data-repo",
          dataRepo,
        ]).status,
      ).toBe(0);
      const branch = git(repository, ["branch", "--show-current"]);
      git(repository, ["switch", "-q", "master"]);
      writeFileSync(`${repository}/base-two.txt`, "new base\n");
      git(repository, ["add", "base-two.txt"]);
      git(repository, ["commit", "-q", "-m", "Advance base"]);
      git(repository, ["switch", "-q", branch]);
      git(repository, ["rebase", "-q", "master"]);
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "confirmation"}).status,
      ).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds.at(-1);
      expect(round.audit.kind).toBe("base-delta");
      expect(round.audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["adversarial", "confirmation", "diff"]);
      expect(coveredPaths(round, "diff")).toContain("base-two.txt");
      expect(round.audit.obligations).toEqual([
        {findingId: "E1-R1-F1", status: "documented", evidence: "verified", type: "documentation"},
      ]);
    });

    function rebaseOntoNewBase(repository: string): void {
      const branch = git(repository, ["branch", "--show-current"]);
      git(repository, ["switch", "-q", "master"]);
      writeFileSync(`${repository}/base-two.txt`, "new base\n");
      git(repository, ["add", "base-two.txt"]);
      git(repository, ["commit", "-q", "-m", "Advance base"]);
      git(repository, ["switch", "-q", branch]);
      git(repository, ["rebase", "-q", "master"]);
    }

    test("keeps the diff pass as the full-range companion when it is the only round-1 persona", () => {
      // A base-delta round without obligations otherwise leaves diff out, which would
      // leave confirmation alone over the full range.
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo({
        personas: [
          {name: "diff", fromRound: 1, model: "sol-model"},
          {name: "confirmation", fromRound: 2, model: "terra-model"},
        ],
      });
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P1")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "rejected", "not a defect", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      rebaseOntoNewBase(repository);
      const result = runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "confirmation"});
      expect(result.stderr).not.toContain("coverage is incomplete");
      expect(result.status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds.at(-1);
      expect(round.audit.kind).toBe("base-delta");
      expect(round.audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["confirmation", "diff"]);
      expect(coveredPaths(round, "diff")).toContain("base-two.txt");
    });

    test("keeps a diff persona scheduled from round 2 as the full-range companion", () => {
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo({
        personas: [
          {name: "confirmation", fromRound: 1, model: "terra-model"},
          {name: "diff", fromRound: 2, model: "sol-model"},
        ],
      });
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P1")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "rejected", "not a defect", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      rebaseOntoNewBase(repository);
      const result = runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "confirmation"});
      expect(result.stderr).not.toContain("coverage is incomplete");
      expect(result.status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds.at(-1);
      expect(round.audit.kind).toBe("base-delta");
      expect(round.audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["confirmation", "diff"]);
      expect(coveredPaths(round, "diff")).toContain("base-two.txt");
    });

    test("keeps a fresh epoch's first round on complete coverage after a changed-series rebase", () => {
      // Archived rounds of the superseded base are no baseline for a fix delta.
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo({
        personas: [
          {name: "diff", fromRound: 1, model: "sol-model"},
          {name: "confirmation", fromRound: 1, model: "terra-model"},
        ],
      });
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P1")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "accepted", "fix it", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      writeFileSync(`${repository}/fix.txt`, "the fix\n");
      git(repository, ["add", "fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      const branch = git(repository, ["branch", "--show-current"]);
      git(repository, ["switch", "-q", "master"]);
      writeFileSync(`${repository}/base-two.txt`, "new base\n");
      git(repository, ["add", "base-two.txt"]);
      git(repository, ["commit", "-q", "-m", "Advance base"]);
      git(repository, ["switch", "-q", branch]);
      git(repository, ["rebase", "-q", "master"]);
      const skipped = runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "confirmation"});
      expect(skipped.status).toBe(1);
      expect(skipped.stderr).toContain("confirmation pass failed: coverage is incomplete");
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const ledger = readItemLedger(repository, "persona-item");
      expect(ledger.supersessions).toHaveLength(1);
      expect(coveredPaths(ledger.rounds.at(-1), "confirmation")).toEqual(["change.txt", "fix.txt"]);
    });

    test("with only a confirmation persona keeps it on the full range with complete coverage", () => {
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo({
        personas: [{name: "confirmation", fromRound: 1, model: "terra-model"}],
      });
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding("P1")}).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "accepted", "fix it", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      writeFileSync(`${repository}/fix.txt`, "the fix\n");
      git(repository, ["add", "fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      const skipped = runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1"});
      expect(skipped.status).toBe(1);
      expect(skipped.stderr).toContain("confirmation pass failed: coverage is incomplete");
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.passes.map((pass: any) => pass.pass)).toEqual(["confirmation"]);
      expect(coveredPaths(round, "confirmation")).toEqual(["change.txt", "fix.txt"]);
    });
  });

  describe("scoped confirmation with widening (C2)", () => {
    function scopedSetup(
      priority: string,
      extraReview: Record<string, unknown> = {},
      extraArgs: string[] = [],
    ): { repository: string; dataRepo: string } {
      const { repository } = createReviewRepository();
      const dataRepo = createPersonaDataRepo({confirmation: "scoped", ...extraReview});
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_FINDINGS_JSON: finding(priority)}, extraArgs).status,
      ).toBe(0);
      expect(
        runDisposition(repository, "persona-item", "E1-R1-F1", "accepted", "fix it", ["--data-repo", dataRepo]).status,
      ).toBe(0);
      return { repository, dataRepo };
    }

    test("a small P1 fix keeps the scoped remediation range", () => {
      const { repository, dataRepo } = scopedSetup("P1");
      writeFileSync(`${repository}/change.txt`, "review me, fixed\n");
      git(repository, ["add", "change.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.scope).toBe("remediation-range");
      expect(round.audit.passes.map((pass: any) => pass.pass)).toEqual(["confirmation"]);
    });

    test("a fix delta touching more files than the original range widens back to full", () => {
      const { repository, dataRepo } = scopedSetup("P1");
      writeFileSync(`${repository}/change.txt`, "review me, fixed\n");
      writeFileSync(`${repository}/second.txt`, "collateral\n");
      writeFileSync(`${repository}/third.txt`, "more collateral\n");
      git(repository, ["add", "change.txt", "second.txt", "third.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary widely"]);
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.scope).toBe("full-widened");
      expect(round.audit.manifest.files.length).toBeGreaterThan(1);
    });

    test("an open P0 obligation widens back to full whatever the fix size", () => {
      const { repository, dataRepo } = scopedSetup("P0");
      writeFileSync(`${repository}/change.txt`, "review me, fixed\n");
      git(repository, ["add", "change.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.scope).toBe("full-widened");
    });

    test("a widened round has the round-1 personas audit the full range and confirmation the fix delta", () => {
      // A confirmation persona asked to cover a large full range reported only the files it
      // read and failed every attempt; the full range is what the round-1 personas cover.
      const { repository, dataRepo } = scopedSetup("P0");
      writeFileSync(`${repository}/fix.txt`, "the fix\n");
      git(repository, ["add", "fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.scope).toBe("full-widened");
      expect(round.audit.manifest.files.map((file: any) => file.path).sort()).toEqual(["change.txt", "fix.txt"]);
      const byPass = new Map(round.audit.passes.map((pass: any) => [pass.pass, pass]));
      expect([...byPass.keys()].sort()).toEqual(["adversarial", "confirmation", "diff"]);
      const coveredBy = (pass: string) =>
        (byPass.get(pass) as any).coverage.files.map((file: any) => file.path).sort();
      expect(coveredBy("diff")).toEqual(["change.txt", "fix.txt"]);
      expect(coveredBy("adversarial")).toEqual(["change.txt", "fix.txt"]);
      expect(coveredBy("confirmation")).toEqual(["fix.txt"]);
    });

    function commitFix(repository: string): void {
      writeFileSync(`${repository}/fix.txt`, "the fix\n");
      git(repository, ["add", "fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
    }
    const coveredPaths = (round: any, pass: string): string[] =>
      round.audit.passes.find((entry: any) => entry.pass === pass).coverage.files.map((file: any) => file.path).sort();

    test("a widened round accepts confirmation coverage of only the fix-delta files it inspected", () => {
      const { repository, dataRepo } = scopedSetup("P0");
      commitFix(repository);
      writeFileSync(`${repository}/second-fix.txt`, "more of the fix\n");
      git(repository, ["add", "second-fix.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix the other boundary"]);
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "confirmation"}).status,
      ).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(coveredPaths(round, "confirmation")).toEqual(["fix.txt"]);
      expect(coveredPaths(round, "diff")).toEqual(["change.txt", "fix.txt", "second-fix.txt"]);
    });

    test("a widened round still requires full coverage from the full-range personas", () => {
      const { repository, dataRepo } = scopedSetup("P0");
      commitFix(repository);
      const result = runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1", FAKE_SKIP_FILE_PASS: "diff"});
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("diff pass failed: coverage is incomplete");
    });

    test("a widened round with only a confirmation persona keeps it on the full range", () => {
      const { repository, dataRepo } = scopedSetup("P0", {
        personas: [{name: "confirmation", fromRound: 1, model: "terra-model"}],
      });
      commitFix(repository);
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.scope).toBe("full-widened");
      expect(round.audit.passes.map((pass: any) => pass.pass)).toEqual(["confirmation"]);
      expect(coveredPaths(round, "confirmation")).toEqual(["change.txt", "fix.txt"]);
    });

    test("a widened round keeps the personas scheduled for its own round", () => {
      const { repository, dataRepo } = scopedSetup("P0", {
        personas: [
          {name: "diff", fromRound: 1, toRound: 1, model: "sol-model"},
          {name: "adversarial", fromRound: 2, model: "sol-model"},
          {name: "confirmation", fromRound: 2, model: "terra-model"},
        ],
      });
      commitFix(repository);
      expect(runStart(repository, dataRepo, "persona-item", "master").status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["adversarial", "confirmation", "diff"]);
      expect(coveredPaths(round, "adversarial")).toEqual(["change.txt", "fix.txt"]);
      expect(coveredPaths(round, "confirmation")).toEqual(["fix.txt"]);
    });

    test("a retry that would add a pass to an alternative route asks for an explicit route", () => {
      // The saved selection names the alternative by position; reordered or edited
      // alternatives would silently route the added pass elsewhere, so it fails closed.
      const routed = {when: {model: "gpt-"}, reviewer: "codex", model: "opus-model", effort: "medium"};
      const identity = ["--implementer-model", "gpt-6.1-sol"];
      const { repository, dataRepo } = scopedSetup("P0", {alternatives: [routed]}, identity);
      commitFix(repository);
      expect(runStart(repository, dataRepo, "persona-item", "master", {FAKE_SKIP_FILE: "1"}, identity).status).toBe(1);
      // An attempt recorded before widened rounds ran the round-1 personas saved
      // the confirmation tuple alone.
      const paths = reviewEvidencePaths(repository, git(repository, ["branch", "--show-current"]), "persona-item");
      const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
      const routing = ledger.failures.at(-1).routing;
      routing.finalPasses = routing.finalPasses.filter((pass: any) => pass.pass === "confirmation");
      writeFileSync(paths.jsonPath, `${JSON.stringify(ledger, null, 2)}\n`);
      const refused = runStart(repository, dataRepo, "persona-item", "master", {}, identity);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("pass --reviewer and --model to route diff, adversarial");
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {}, [...identity, "--reviewer", "codex", "--model", "chosen-model"]).status,
      ).toBe(0);
      const passes = readItemLedger(repository, "persona-item").rounds[1].routing.finalPasses;
      expect(passes.every((pass: any) => pass.model === "chosen-model")).toBe(true);
    });

    test("--shadow-full records the round-1 personas non-blockingly, failures included", () => {
      const { repository, dataRepo } = scopedSetup("P1");
      writeFileSync(`${repository}/change.txt`, "review me, fixed\n");
      git(repository, ["add", "change.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      const result = runStart(
        repository,
        dataRepo,
        "persona-item",
        "master",
        {FAKE_FAIL_PASS: "adversarial"},
        ["--shadow-full"],
      );
      expect(result.status).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      expect(round.audit.scope).toBe("remediation-range");
      expect(round.audit.shadow).toBeDefined();
      expect(round.audit.shadow.passes.map((pass: any) => pass.pass)).toEqual(["diff"]);
      expect(round.audit.shadow.errors).toHaveLength(1);
      expect(round.audit.shadow.errors[0]).toContain("adversarial");
    });

    test("a shadowed round's own cost is measured, not folded into the blocking round", () => {
      const { repository, dataRepo } = scopedSetup("P1");
      writeFileSync(`${repository}/change.txt`, "review me, fixed\n");
      git(repository, ["add", "change.txt"]);
      git(repository, ["commit", "-q", "-m", "Fix boundary"]);
      expect(
        runStart(repository, dataRepo, "persona-item", "master", {}, ["--shadow-full"]).status,
      ).toBe(0);
      const round = readItemLedger(repository, "persona-item").rounds[1];
      // The blocking wall clock stops before the shadow passes start, so the shadow's
      // cost has to be recorded separately or it vanishes from the C2 comparison.
      expect(round.audit.metrics.shadowElapsedMs).toBeGreaterThanOrEqual(0);
      expect(round.audit.metrics.shadowReviewerMs).toBeGreaterThanOrEqual(0);
      expect(round.audit.shadow.passes.length).toBeGreaterThan(0);
    });
  });
});

describe("cli-review taxonomy, floor, and cap wiring (C1/C7)", () => {
  /** A data repo whose review block is exactly the given keys plus a codex reviewer. */
  function keyedDataRepo(review: Record<string, unknown>): string {
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-keys-`);
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review: {reviewer: "codex", ...review}})}\n`);
    return dataRepo;
  }

  function promptsFrom(directory: string): string {
    return readdirSync(directory)
      .map((entry) => readFileSync(join(directory, entry), "utf8"))
      .join("\n");
  }

  test("capExit alone still emits the priority definitions it grades against", () => {
    const { repository } = createReviewRepository();
    const dump = mkdtempSync(`${tmpdir()}/loops-prompt-`);
    const result = runStart(repository, keyedDataRepo({maxRounds: 2, capExit: true}), "cap-item", "master", {
      LOOPS_REVIEW_DUMP_PROMPT: dump,
    });
    expect(result.status).toBe(0);
    expect(promptsFrom(dump)).toContain("Priority definitions");
  });

  test("testBackedCapExit persists policy and emits its severity definitions", () => {
    const item = TEST_IDENTITIES.items.householdSlideshow;
    const { repository } = createReviewRepository();
    const dump = mkdtempSync(`${tmpdir()}/loops-prompt-`);
    const result = runStart(repository, keyedDataRepo({maxRounds: 2, testBackedCapExit: true}), item, "master", {
      LOOPS_REVIEW_DUMP_PROMPT: dump,
    });
    expect(result.status).toBe(0);
    expect(readItemLedger(repository, item).rounds[0].audit.policy.testBackedCapExit).toBe(true);
    expect(promptsFrom(dump)).toContain("Priority definitions");
  });

  test("scoped confirmation under personas emits them for its P0 widening rule", () => {
    const { repository } = createReviewRepository();
    const dump = mkdtempSync(`${tmpdir()}/loops-prompt-`);
    const dataRepo = createPersonaDataRepo({confirmation: "scoped"});
    expect(runStart(repository, dataRepo, "persona-item", "master", {LOOPS_REVIEW_DUMP_PROMPT: dump}).status).toBe(0);
    expect(promptsFrom(dump)).toContain("Priority definitions");
  });

  test("no dependent key leaves the prompt as it was before the taxonomy existed", () => {
    const { repository } = createReviewRepository();
    const dump = mkdtempSync(`${tmpdir()}/loops-prompt-`);
    expect(runStart(repository, keyedDataRepo({maxRounds: 2}), "plain-item", "master", {
      LOOPS_REVIEW_DUMP_PROMPT: dump,
    }).status).toBe(0);
    expect(promptsFrom(dump)).not.toContain("Priority definitions");
  });

  test("a P2 the reviewer misroutes into findings is demoted to a note under the floor", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 3, severityFloor: "all-rounds"});
    const result = runStart(repository, dataRepo, "floored-item", "master", {
      FAKE_FINDINGS_JSON: JSON.stringify([
        fakeFinding({priority: "P2", title: "Missing regression test"}),
        fakeFinding({priority: "P1", title: "Wrong result on the realistic path"}),
      ]),
    });
    expect(result.status).toBe(0);
    const round = readItemLedger(repository, "floored-item").rounds[0];
    // The P1 blocks; the P2 becomes a non-blocking note that owes no disposition, and
    // its evidence and impact survive the move. Demotion happens after the passes are
    // combined, so three passes reporting one observation leave one note.
    expect(round.findings.map((finding: any) => finding.priority)).toEqual(["P1"]);
    expect(round.notes.map((note: any) => note.pass)).toEqual(["diff"]);
    expect(round.notes[0].priority).toBe("P2");
    expect(round.notes[0].title).toBe("Missing regression test");
    expect(round.notes[0].detail).toContain("lock file survives a crash");
  });

  test("round 1 keeps a P2 blocking while the floor starts at round 2", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 3, severityFloor: "round-2-plus"});
    expect(
      runStart(repository, dataRepo, "floored-later", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding({priority: "P2"})]),
      }).status,
    ).toBe(0);
    const round = readItemLedger(repository, "floored-later").rounds[0];
    expect(round.findings.map((finding: any) => finding.priority)).toEqual(["P2"]);
    expect(round.notes ?? []).toHaveLength(0);
  });

  test("naming an obligation the round closed does not exempt a new low-priority finding", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 4, severityFloor: "round-2-plus"});
    expect(
      runStart(repository, dataRepo, "closed-obl-item", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding({priority: "P2"})]),
      }).status,
    ).toBe(0);
    runDisposition(repository, "closed-obl-item", "E1-R1-F1", "accepted", "worth fixing", ["--data-repo", dataRepo]);
    writeFileSync(`${repository}/change.txt`, "fixed\n");
    git(repository, ["commit", "-qam", "Fix the nit"]);
    // The obligation is classified fixed, and a new P2 rides along on its id. With the
    // obligation closed nothing needs an actionable finding, so the floor demotes it.
    expect(
      runStart(repository, dataRepo, "closed-obl-item", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([
          fakeFinding({
            priority: "P2",
            title: "Unrelated nit riding on a closed obligation",
            obligationId: "E1-R1-F1",
            obligationIds: ["E1-R1-F1"],
          }),
        ]),
      }).status,
    ).toBe(0);
    const round = readItemLedger(repository, "closed-obl-item").rounds[1];
    expect(round.findings).toHaveLength(0);
    expect(round.notes.map((note: any) => note.title)).toEqual(["Unrelated nit riding on a closed obligation"]);
  });

  test("an owner-raised round cap outlives the invocation that authorized it", () => {
    const { repository } = createReviewRepository();
    // Configured cap 1, owner-authorized 2: the raise is what lets round 2 run at all,
    // and `status` must read the authorized cap rather than the configured one.
    const dataRepo = keyedDataRepo({maxRounds: 1, capExit: true, severityFloor: "all-rounds"});
    expect(
      runStart(repository, dataRepo, "capped-item", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding({priority: "P2", title: "Nit worth tracking"})]),
      }, ["--max-rounds", "2", "--authorization", "owner approved a second round"]).status,
    ).toBe(0);
    const ledger = readItemLedger(repository, "capped-item");
    expect(ledger.maxRoundsOverride).toBe(2);
    const paths = reviewEvidencePaths(repository, git(repository, ["branch", "--show-current"]), "capped-item");
    expect(readFileSync(paths.markdownPath, "utf8")).toContain("- Max rounds (owner-authorized): 2");
    // One live round of an authorized two: the cap is not reached, so no cap exit.
    const status = runStatus(repository, "capped-item", repository, dataRepo);
    expect(status.stdout).not.toContain("cap_exit=true");
  });

  test("--max-rounds above the configured cap refuses without the owner's recorded authorization", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 1, capExit: true});
    const refused = runStart(repository, dataRepo, "unauthorized-item", "master", {}, ["--max-rounds", "2"]);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain('--max-rounds 2 exceeds the configured cap of 1; pass --authorization "<owner ruling>"');
    const blank = runStart(repository, dataRepo, "unauthorized-item", "master", {}, ["--max-rounds", "2", "--authorization", "  "]);
    expect(blank.status).not.toBe(0);
    expect(blank.stderr).toContain("--authorization");
    const paths = reviewEvidencePaths(repository, git(repository, ["branch", "--show-current"]), "unauthorized-item");
    expect(existsSync(paths.jsonPath)).toBe(false);
  });

  test("--max-rounds within the configured cap needs no authorization", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 3});
    expect(runStart(repository, dataRepo, "within-cap-item", "master", {}, ["--max-rounds", "3"]).status).toBe(0);
  });

  test("the owner's round-cap authorization is recorded on the ledger and its evidence", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 1});
    expect(
      runStart(repository, dataRepo, "authorized-item", "master", {}, [
        "--max-rounds", "2", "--authorization", "Owner approved one more round in OUTBOX 142",
      ]).status,
    ).toBe(0);
    const ledger = readItemLedger(repository, "authorized-item");
    expect(ledger.maxRoundsOverride).toBe(2);
    expect(ledger.maxRoundsAuthorizations).toEqual([
      {maxRounds: 2, authorization: "Owner approved one more round in OUTBOX 142", recordedAt: expect.any(String)},
    ]);
    const paths = reviewEvidencePaths(repository, git(repository, ["branch", "--show-current"]), "authorized-item");
    expect(readFileSync(paths.markdownPath, "utf8")).toContain(
      "- Max rounds authorization (2): Owner approved one more round in OUTBOX 142",
    );
  });

  test("a round records the effective cap even when no cap was configured", () => {
    const { repository } = createReviewRepository();
    // `capExit` with no `maxRounds`: the built-in default governs. A measurement that
    // only recorded an explicitly configured number would later read this round's cap
    // exit as a stall, undercounting exactly the exit C7 exists to make cheap.
    const dataRepo = keyedDataRepo({capExit: true});
    expect(runStart(repository, dataRepo, "default-cap-item", "master").status).toBe(0);
    const round = readItemLedger(repository, "default-cap-item").rounds[0];
    expect(round.audit.policy.maxRounds).toBe(DEFAULT_REVIEW_MAX_ROUNDS);
    expect(round.audit.policy.capExit).toBe(true);
  });

  test("a later, lower --max-rounds cannot retract an authorization already given", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 1, capExit: true});
    expect(
      runStart(repository, dataRepo, "capped-item", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding({priority: "P1"})]),
      }, ["--max-rounds", "4", "--authorization", "owner approved four rounds"]).status,
    ).toBe(0);
    expect(readItemLedger(repository, "capped-item").maxRoundsOverride).toBe(4);
    runDisposition(repository, "capped-item", "E1-R1-F1", "accepted", "the defect is real", ["--data-repo", dataRepo]);
    writeFileSync(`${repository}/change.txt`, "fixed\n");
    git(repository, ["commit", "-qam", "Address the finding"]);
    // A second round asked for a cap of 2. The recorded authorization stays 4, so the
    // rounds the owner allowed are still there to be used.
    expect(runStart(repository, dataRepo, "capped-item", "master", {}, ["--max-rounds", "2", "--authorization", "owner approved two rounds"]).status).toBe(0);
    expect(readItemLedger(repository, "capped-item").maxRoundsOverride).toBe(4);
  });

  test("an invented obligation reference cannot keep a low-priority finding blocking", () => {
    const { repository } = createReviewRepository();
    const dataRepo = keyedDataRepo({maxRounds: 3, severityFloor: "all-rounds"});
    // No obligation is open in round 1, so the id names nothing: the floor holds and
    // the observation lands as a note rather than costing another round.
    expect(
      runStart(repository, dataRepo, "invented-item", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([
          fakeFinding({priority: "P2", title: "Nit with a made-up reference", obligationId: "invented", obligationIds: ["invented"]}),
        ]),
      }).status,
    ).toBe(0);
    const round = readItemLedger(repository, "invented-item").rounds[0];
    expect(round.findings).toHaveLength(0);
    expect(round.notes.map((note: any) => note.title)).toEqual(["Nit with a made-up reference"]);
  });

  test("a floored round keeps the finding an open low-priority obligation needs", () => {
    const { repository } = createReviewRepository();
    // round-2-plus: the P2 blocks in round 1 and becomes an obligation, and the floored
    // round 2 must still be able to report that obligation incomplete.
    const dataRepo = keyedDataRepo({maxRounds: 4, severityFloor: "round-2-plus"});
    expect(
      runStart(repository, dataRepo, "obliged-item", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding({priority: "P2"})]),
      }).status,
    ).toBe(0);
    runDisposition(repository, "obliged-item", "E1-R1-F1", "accepted", "worth fixing", ["--data-repo", dataRepo]);
    writeFileSync(`${repository}/change.txt`, "attempted\n");
    git(repository, ["commit", "-qam", "Attempt the fix"]);
    const round2 = runStart(repository, dataRepo, "obliged-item", "master", {
      FAKE_OBLIGATION_STATUS: "incomplete",
      FAKE_FINDINGS_JSON: JSON.stringify([
        fakeFinding({
          priority: "P2",
          title: "Fix is still incomplete",
          origin: "remediation",
          causality: "unmet-obligation",
          obligationId: "E1-R1-F1",
          obligationIds: ["E1-R1-F1"],
        }),
        fakeFinding({priority: "P2", title: "A free-standing nit", file: "change.txt"}),
      ]),
    });
    expect(round2.status).toBe(0);
    const round = readItemLedger(repository, "obliged-item").rounds[1];
    // The obligation carrier survives the floor; the free-standing P2 demotes.
    expect(round.findings.map((finding: any) => finding.title)).toEqual(["Fix is still incomplete"]);
    expect(round.findings[0].obligationIds).toEqual(["E1-R1-F1"]);
    expect(round.notes.map((note: any) => note.title)).toEqual(["A free-standing nit"]);
  });
});

describe("cli-review profiles (C8)", () => {
  const MVP_PROFILE = {
    maxRounds: 2,
    severityFloor: "all-rounds",
    terminalRejection: true,
    capExit: true,
    personas: [
      {name: "diff", fromRound: 1, toRound: 1, model: "sol-model", effort: "high"},
      {name: "adversarial", fromRound: 1, toRound: 1, model: "sol-model", effort: "medium"},
      {name: "confirmation", fromRound: 2, model: "terra-model", effort: "medium"},
    ],
  };

  function profileDataRepo(review: Record<string, unknown>): string {
    const dataRepo = mkdtempSync(`${tmpdir()}/loops-review-profile-`);
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review})}\n`);
    return dataRepo;
  }

  function itemWithProfile(dataRepo: string, item: string, specLine: string | null, body = ""): void {
    mkdirSync(`${dataRepo}/items`, {recursive: true});
    writeFileSync(
      `${dataRepo}/items/${item}.md`,
      `---\ntitle: Review test\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\nnext-actor: agent\nnext-step: Review\nupdated: 2026-08-23\nreview:\n  profile: mvp\n${specLine ? `links:\n  spec: ${specLine}\n` : ""}---\n${body}`,
    );
  }

  /** Commits the item alongside the spec: the C8 gate honors an item-level selection
   * only when the item's own `review.profile` and `links.spec` are what HEAD holds. */
  function commitSelection(dataRepo: string): void {
    git(dataRepo, ["add", "-A"]);
    git(dataRepo, ["commit", "-q", "-m", "Record the item's profile selection"]);
  }

  function trackedSpec(dataRepo: string, front: string): string {
    git(dataRepo, ["init", "-q"]);
    git(dataRepo, ["config", "user.email", "test@example.com"]);
    git(dataRepo, ["config", "user.name", "Test"]);
    mkdirSync(`${dataRepo}/docs/specs`, {recursive: true});
    writeFileSync(`${dataRepo}/docs/specs/feature.md`, `---\n${front}\n---\n\nThe spec.\n`);
    git(dataRepo, ["add", "-A"]);
    git(dataRepo, ["commit", "-q", "-m", "Spec"]);
    return "docs/specs/feature.md";
  }

  test("an owner-approved spec authorizes the item's profile; the ledger and status carry it", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", maxRounds: 5, profiles: {mvp: MVP_PROFILE}});
    const specPath = trackedSpec(dataRepo, "review-profile: mvp");
    itemWithProfile(dataRepo, "profiled-item", specPath);
    commitSelection(dataRepo);
    const result = runStart(repository, dataRepo, "profiled-item", "master", {
      FAKE_NOTES_JSON: JSON.stringify([{priority: "P2", title: "minor nit", file: null, line: null, detail: "note"}]),
    });
    expect(result.status).toBe(0);
    const ledger = readItemLedger(repository, "profiled-item");
    expect(ledger.profile).toBe("mvp");
    // The mvp personas govern round 1, and all-rounds floors it: the P2 lands as a note.
    expect(ledger.rounds[0].audit.passes.map((pass: any) => pass.pass).sort()).toEqual(["adversarial", "diff"]);
    expect(ledger.rounds[0].notes).toHaveLength(2);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", "profiled-item");
    expect(readFileSync(paths.markdownPath, "utf8")).toContain("- Profile: `mvp`");
    const status = spawnSync(
      "bun",
      ["run", CLI, "status", "--item", "profiled-item", "--data-repo", dataRepo],
      {cwd: repository, encoding: "utf8"},
    );
    expect(status.stdout).toContain('profile="mvp"');
    expect(status.stdout).toContain("residual_notes=2");
  });

  test("item-level selection is refused without the spec's authorization", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", profiles: {mvp: MVP_PROFILE}});
    // No spec linked at all.
    itemWithProfile(dataRepo, "profiled-item", null);
    let result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("links no spec");
    // Spec present and tracked but not naming the profile.
    const specPath = trackedSpec(dataRepo, "status: draft");
    itemWithProfile(dataRepo, "profiled-item", specPath);
    result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not name review-profile");
    // Spec naming it but not tracked at HEAD.
    writeFileSync(`${dataRepo}/docs/specs/untracked.md`, "---\nreview-profile: mvp\n---\n");
    itemWithProfile(dataRepo, "profiled-item", "docs/specs/untracked.md");
    result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not a tracked file");
  });

  test("a committed symlink is not the regular spec the gate requires", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", maxRounds: 5, profiles: {mvp: MVP_PROFILE}});
    const specPath = trackedSpec(dataRepo, "review-profile: mvp");
    // A tracked symlink is a blob whose bytes are the link target, and `git show`
    // prints them happily. The linked spec must be a regular committed file.
    symlinkSync("feature.md", `${dataRepo}/docs/specs/link.md`);
    itemWithProfile(dataRepo, "profiled-item", "docs/specs/link.md");
    commitSelection(dataRepo);
    const result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not a tracked file");
  });

  test("an uncommitted item edit cannot select a profile the owner never recorded", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", maxRounds: 5, profiles: {mvp: MVP_PROFILE}});
    // The spec is genuinely approved for mvp; only the item's selection is local.
    const specPath = trackedSpec(dataRepo, "review-profile: mvp");
    itemWithProfile(dataRepo, "profiled-item", specPath);
    const result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("in the worktree only");
    commitSelection(dataRepo);
    expect(runStart(repository, dataRepo, "profiled-item", "master").status).toBe(0);
  });

  test("status blocks when the ledger's bound profile no longer resolves", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", maxRounds: 5, profiles: {mvp: MVP_PROFILE}});
    const specPath = trackedSpec(dataRepo, "review-profile: mvp");
    itemWithProfile(dataRepo, "profiled-item", specPath);
    commitSelection(dataRepo);
    expect(runStart(repository, dataRepo, "profiled-item", "master").status).toBe(0);
    expect(runStatus(repository, "profiled-item", repository, dataRepo).stdout).toContain("REVIEW_STATUS=passed");
    // The profile the review is bound to vanishes: the loop controls it ran under are
    // now unknown, so the clean round must not keep certifying.
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review: {reviewer: "codex", maxRounds: 5}})}\n`);
    const status = runStatus(repository, "profiled-item", repository, dataRepo);
    expect(status.stdout).toContain("REVIEW_STATUS=blocked");
    expect(status.stdout).toContain("no longer resolves");
  });

  test("a profile selected after the review started cannot certify an unbound ledger", () => {
    const { repository } = createReviewRepository();
    // Round 1 runs unprofiled under a cap of 1 and leaves an accepted P2 obligation.
    const dataRepo = profileDataRepo({reviewer: "codex", maxRounds: 1});
    writeFileSync(`${dataRepo}/loops.json`, `${JSON.stringify({review: {reviewer: "codex", maxRounds: 1}})}\n`);
    expect(
      runStart(repository, dataRepo, "unbound-item", "master", {
        FAKE_FINDINGS_JSON: JSON.stringify([{
          priority: "P2",
          title: "Nit worth tracking",
          file: "change.txt",
          line: 1,
          evidence: "small thing",
          impact: "minor",
          direction: "tidy it",
          confidence: "high",
          origin: "original",
          causality: "introduced",
          obligationId: null,
          obligationIds: null,
        }]),
      }).status,
    ).toBe(0);
    runDisposition(repository, "unbound-item", "E1-R1-F1", "accepted", "worth fixing", ["--data-repo", dataRepo]);
    expect(runStatus(repository, "unbound-item", repository, dataRepo).stdout).toContain("REVIEW_STATUS=blocked");
    // The project now selects a cap-exiting profile. The unbound review must not
    // inherit it and certify the open obligation it never ran under.
    writeFileSync(
      `${dataRepo}/loops.json`,
      `${JSON.stringify({review: {reviewer: "codex", maxRounds: 1, profile: "mvp", profiles: {mvp: {maxRounds: 1, capExit: true}}}})}\n`,
    );
    const status = runStatus(repository, "unbound-item", repository, dataRepo);
    expect(status.stdout).toContain("REVIEW_STATUS=blocked");
    expect(status.stdout).not.toContain("cap_exit=true");
  });

  test("an uncommitted spec edit cannot authorize a profile", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", maxRounds: 5, profiles: {mvp: MVP_PROFILE}});
    // Committed spec says nothing about profiles; the worktree copy claims mvp. The
    // authorization reads HEAD, so the local edit buys nothing.
    const specPath = trackedSpec(dataRepo, "status: draft");
    itemWithProfile(dataRepo, "profiled-item", specPath);
    writeFileSync(`${dataRepo}/${specPath}`, "---\nreview-profile: mvp\n---\n\nThe spec.\n");
    const result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not name review-profile");
    // Committing the same content is what authorizes it.
    git(dataRepo, ["add", "-A"]);
    git(dataRepo, ["commit", "-q", "-m", "Approve mvp for this feature"]);
    expect(runStart(repository, dataRepo, "profiled-item", "master").status).toBe(0);
    expect(readItemLedger(repository, "profiled-item").profile).toBe("mvp");
  });

  test("an unknown profile fails the start by name", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", profiles: {mvp: MVP_PROFILE}});
    const specPath = trackedSpec(dataRepo, "review-profile: turbo");
    mkdirSync(`${dataRepo}/items`, {recursive: true});
    writeFileSync(
      `${dataRepo}/items/profiled-item.md`,
      `---\ntitle: T\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\nnext-actor: agent\nnext-step: R\nupdated: 2026-08-23\nreview:\n  profile: turbo\nlinks:\n  spec: ${specPath}\n---\n`,
    );
    commitSelection(dataRepo);
    const result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('review profile "turbo" is not defined');
  });

  test("a mid-review profile change is refused like a policy change", () => {
    const { repository } = createReviewRepository();
    const dataRepo = profileDataRepo({reviewer: "codex", maxRounds: 5, profiles: {mvp: MVP_PROFILE}});
    // Round 1 without any profile.
    expect(runStart(repository, dataRepo, "profiled-item", "master").status).toBe(0);
    // Now the item selects mvp with full authorization - still refused mid-review.
    const specPath = trackedSpec(dataRepo, "review-profile: mvp");
    itemWithProfile(dataRepo, "profiled-item", specPath);
    commitSelection(dataRepo);
    const result = runStart(repository, dataRepo, "profiled-item", "master");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("mid-review profile change is refused");
  });
});

function runCarryOver(repository: string, dataRepo: string, item: string, reason?: string) {
  return spawnSync("bun", [
    "run",
    CLI,
    "carry-over",
    "--item",
    item,
    "--data-repo",
    dataRepo,
    ...(reason === undefined ? [] : ["--reason", reason]),
  ], {
    cwd: repository,
    encoding: "utf8",
  });
}

function commitFile(repository: string, path: string, content: string, message: string): string {
  writeFileSync(`${repository}/${path}`, content);
  git(repository, ["add", path]);
  git(repository, ["commit", "-q", "-m", message]);
  return git(repository, ["rev-parse", "HEAD"]);
}

describe("cli-review carry-over", () => {
  test("carries a passed review to a HEAD that moved by a trivial commit", () => {
    const {repository, headSha: reviewedHead} = createReviewRepository();
    const item = "carry-trivial";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const currentHead = commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");
    expect(runStatus(repository, item, repository, dataRepo).status).toBe(1);

    const result = runCarryOver(repository, dataRepo, item, "Only adds an ignore file; no reviewed behavior changes");

    expect(result.status).toBe(0);
    const status = runStatus(repository, item, repository, dataRepo);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain("REVIEW_STATUS=passed");
    expect(status.stdout).toContain(`carried_from=${reviewedHead} carried_files=1 independently_reviewed=false`);
    expect(status.stdout).toContain(`head=${currentHead}`);
    expect(status.stdout).toContain(
      `\nREVIEW_LINE=REVIEW: PASSED (carried over from ${reviewedHead.slice(0, 12)}; Only adds an ignore file; no reviewed behavior changes; not re-reviewed) - codex (default), 1 round\n`,
    );
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const markdown = readFileSync(paths.markdownPath, "utf8");
    expect(markdown).toContain("Only adds an ignore file; no reviewed behavior changes");
    expect(markdown).toContain(".gitignore");
  });

  test("records no delta files for a pure rebase onto a moved base", () => {
    const {repository, headSha: reviewedHead} = createReviewRepository();
    const item = "carry-rebase";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    git(repository, ["switch", "-q", "master"]);
    commitFile(repository, "unrelated.txt", "landed elsewhere\n", "Land unrelated work");
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    const result = runCarryOver(repository, dataRepo, item, "Rebased onto master; the branch's own patch is unchanged");

    expect(result.status).toBe(0);
    const status = runStatus(repository, item, repository, dataRepo);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(`carried_from=${reviewedHead} carried_files=0`);
  });

  test("a later commit invalidates the carry-over", () => {
    const {repository} = createReviewRepository();
    const item = "carry-invalidated";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");
    expect(runCarryOver(repository, dataRepo, item, "Only adds an ignore file").status).toBe(0);

    commitFile(repository, "change.txt", "changed behavior\n", "Change behavior");

    const status = runStatus(repository, item, repository, dataRepo);
    expect(status.status).toBe(1);
    expect(status.stdout).toContain("REVIEW_STATUS=blocked");
    expect(status.stdout).toContain("latest review covers");
  });

  test("refuses when the reviewed HEAD did not pass", () => {
    const {repository, headSha: reviewedHead} = createReviewRepository();
    const item = "carry-unpassed";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item, "master", {
      FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()]),
    }).status).toBe(0);
    commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");

    const result = runCarryOver(repository, dataRepo, item, "Only adds an ignore file");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`the review covering ${reviewedHead} has not passed`);
    expect(runStatus(repository, item, repository, dataRepo).status).toBe(1);
  });

  test("refuses without a reason", () => {
    const {repository} = createReviewRepository();
    const item = "carry-no-reason";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");

    for (const reason of [undefined, "   "]) {
      const result = runCarryOver(repository, dataRepo, item, reason);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("carry-over requires --reason");
    }
  });

  test("refuses with uncommitted changes", () => {
    const {repository} = createReviewRepository();
    const item = "carry-dirty";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");
    writeFileSync(`${repository}/change.txt`, "uncommitted\n");

    const result = runCarryOver(repository, dataRepo, item, "Only adds an ignore file");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("carry-over requires a clean committed working tree");
  });

  test("counts a whitespace change inside a reviewed line as a delta file", () => {
    const {repository} = createReviewRepository();
    const item = "carry-whitespace";
    const dataRepo = createReviewDataRepo(5);
    commitFile(repository, "greeting.ts", 'export const greeting = "hello world";\n', "Add greeting");
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    commitFile(repository, "greeting.ts", 'export const greeting = "helloworld";\n', "Drop the space");

    expect(runCarryOver(repository, dataRepo, item, "claimed trivial").status).toBe(0);

    const status = runStatus(repository, item, repository, dataRepo);
    expect(status.stdout).toContain("carried_files=1");
  });

  test("measures a second carry-over against the reviewed HEAD", () => {
    const {repository, headSha: reviewedHead} = createReviewRepository();
    const item = "carry-chain";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");
    expect(runCarryOver(repository, dataRepo, item, "Only adds an ignore file").status).toBe(0);
    const currentHead = commitFile(repository, ".editorconfig", "root = true\n", "Add editor config");

    expect(runCarryOver(repository, dataRepo, item, "Only adds an editor config").status).toBe(0);

    const status = runStatus(repository, item, repository, dataRepo);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(`carried_from=${reviewedHead} carried_files=2`);
    expect(status.stdout).toContain(`head=${currentHead}`);
    const ledger = readItemLedger(repository, item);
    expect(ledger.carryOvers.map((entry: {reviewedHeadSha: string}) => entry.reviewedHeadSha))
      .toEqual([reviewedHead, reviewedHead]);
  });

  test("refuses after a failed review attempt at a carried HEAD", () => {
    const {repository} = createReviewRepository();
    const item = "carry-chain-failed";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const carriedHead = commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");
    expect(runCarryOver(repository, dataRepo, item, "Only adds an ignore file").status).toBe(0);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    ledger.failures = [{headSha: carriedHead, model: "codex (default)", attemptedAt: "2099-01-01T00:00:00Z",
      reason: "review failed"}];
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    commitFile(repository, ".editorconfig", "root = true\n", "Add editor config");

    const result = runCarryOver(repository, dataRepo, item, "Only adds an editor config");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("a review attempt failed since the latest round; run a review round");
    expect(runStatus(repository, item, repository, dataRepo).status).toBe(1);
  });

  test("refuses after a failed review attempt at an earlier carried HEAD", () => {
    const {repository} = createReviewRepository();
    const item = "carry-chain-restart";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const firstCarried = commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");
    expect(runCarryOver(repository, dataRepo, item, "Only adds an ignore file").status).toBe(0);
    commitFile(repository, ".editorconfig", "root = true\n", "Add editor config");
    expect(runCarryOver(repository, dataRepo, item, "Only adds an editor config").status).toBe(0);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    ledger.failures = [{headSha: firstCarried, model: "codex (default)", attemptedAt: "2099-01-01T00:00:00Z",
      reason: "review failed"}];
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    commitFile(repository, ".prettierrc", "{}\n", "Add formatter config");

    const result = runCarryOver(repository, dataRepo, item, "Only adds a formatter config");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("a review attempt failed since the latest round; run a review round");
    expect(runStatus(repository, item, repository, dataRepo).status).toBe(1);
  });

  test("refuses to extend a carried HEAD whose review attempt failed before a later failure", () => {
    const {repository} = createReviewRepository();
    const item = "carry-failed-then-elsewhere";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    const carriedHead = commitFile(repository, ".gitignore", "node_modules/\n", "Ignore dependencies");
    expect(runCarryOver(repository, dataRepo, item, "Only adds an ignore file").status).toBe(0);
    const paths = reviewEvidencePaths(repository, "feature/review-receipt", item);
    const ledger = JSON.parse(readFileSync(paths.jsonPath, "utf8"));
    ledger.failures = [
      {headSha: carriedHead, model: "codex (default)", attemptedAt: "2099-01-01T00:00:00Z", reason: "review failed"},
      {headSha: "f".repeat(40), model: "codex (default)", attemptedAt: "2099-01-02T00:00:00Z", reason: "review failed"},
    ];
    writeFileSync(paths.jsonPath, `${JSON.stringify(ledger)}\n`);
    expect(runStatus(repository, item, repository, dataRepo).status).toBe(1);
    commitFile(repository, ".editorconfig", "root = true\n", "Add editor config");

    const result = runCarryOver(repository, dataRepo, item, "Only adds an editor config");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("a review attempt failed since the latest round; run a review round");
    expect(readItemLedger(repository, item).carryOvers).toHaveLength(1);
  });

  test("counts an indentation change as a delta file", () => {
    const {repository} = createReviewRepository();
    const item = "carry-indentation";
    const dataRepo = createReviewDataRepo(5);
    commitFile(repository, "task.py", "if ready:\n    run()\ncleanup()\n", "Add task");
    expect(runStart(repository, dataRepo, item).status).toBe(0);
    commitFile(repository, "task.py", "if ready:\n    run()\n    cleanup()\n", "Indent cleanup");

    expect(runCarryOver(repository, dataRepo, item, "claimed trivial").status).toBe(0);

    expect(runStatus(repository, item, repository, dataRepo).stdout).toContain("carried_files=1");
  });

  test("refuses when HEAD is still the reviewed HEAD", () => {
    const {repository} = createReviewRepository();
    const item = "carry-same-head";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);

    const result = runCarryOver(repository, dataRepo, item, "Nothing changed");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("HEAD is the reviewed HEAD; there is nothing to carry over");
  });
});

const LEDGER_WRITE_FAULTS = resolve(import.meta.dirname, "../__fixtures__/ledger-write-faults.ts");

/** runStart with a one-shot ledger write fault: the command's first write of the named
 * evidence kind fails, as on a full disk, and every later write succeeds. */
function runStartWithWriteFault(
  repository: string,
  dataRepo: string,
  item: string,
  fault: "json" | "markdown",
  extraEnv: Record<string, string> = {},
) {
  mkdirSync(`${dataRepo}/items`, {recursive: true});
  const itemPath = `${dataRepo}/items/${item}.md`;
  if (!existsSync(itemPath)) {
    writeFileSync(itemPath, `---\ntitle: Review test\nproject: test\nstate: in-progress\nowner: test\nautonomy: autonomous\nnext-actor: agent\nnext-step: Review\nupdated: 2026-07-23\n---\n`);
  }
  const state = join(mkdtempSync(`${tmpdir()}/loops-ledger-fault-`), "fired");
  const result = spawnSync(
    "bun",
    ["run", "--preload", LEDGER_WRITE_FAULTS, CLI, "start", "--item", item, "--base", "master", "--data-repo", dataRepo],
    {
      cwd: repository,
      encoding: "utf8",
      env: {...process.env, CODEX_BIN: createFakeCodex(), LEDGER_WRITE_FAULT: fault, LEDGER_WRITE_FAULT_STATE: state, ...extraEnv},
    },
  );
  return {...result, faultFired: existsSync(state)};
}

describe("cli-review failed attempts and partial ledger writes", () => {
  test("a failed base-delta attempt keeps the old base so the retry audits the base delta again", () => {
    const {repository, baseSha} = createReviewRepository();
    const item = "failed-base-delta";
    const dataRepo = createReviewDataRepo(5);
    expect(runStart(repository, dataRepo, item).status).toBe(0);

    git(repository, ["switch", "-q", "master"]);
    writeFileSync(`${repository}/base-two.txt`, "new base\n");
    git(repository, ["add", "base-two.txt"]);
    git(repository, ["commit", "-q", "-m", "Advance base"]);
    const newBaseSha = git(repository, ["rev-parse", "HEAD"]);
    git(repository, ["switch", "-q", "feature/review-receipt"]);
    git(repository, ["rebase", "-q", "master"]);

    const failed = runStart(repository, dataRepo, item, "master", {FAKE_FAIL_PASS: "integration"});
    expect(failed.status).not.toBe(0);
    const afterFailure = readLedgerJson(repository, item);
    expect(afterFailure.baseSha).toBe(baseSha);
    expect(afterFailure.rounds).toHaveLength(1);
    expect(afterFailure.failures).toHaveLength(1);
    expect(afterFailure.failures[0].logicalRound).toBe(2);

    const retry = runStart(repository, dataRepo, item);
    expect(retry.status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.baseSha).toBe(newBaseSha);
    expect(ledger.rounds).toHaveLength(2);
    expect(ledger.rounds[1].audit.kind).toBe("base-delta");
    expect(ledger.rounds[1].audit.manifest.files.map((file: {path: string}) => file.path)).toContain("base-two.txt");
  });

  test("a JSON write failure records the attempt and its routing against the ledger before the round", () => {
    const {repository} = createReviewRepository();
    const item = "json-write-fault";
    const dataRepo = createReviewDataRepo(5);

    const failed = runStartWithWriteFault(repository, dataRepo, item, "json");
    expect(failed.faultFired).toBe(true);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("injected ledger write fault");
    const afterFailure = readLedgerJson(repository, item);
    expect(afterFailure.rounds).toHaveLength(0);
    expect(afterFailure.failures).toHaveLength(1);
    expect(afterFailure.failures[0].logicalRound).toBe(1);
    expect(afterFailure.failures[0].routing).toBeDefined();

    const retry = runStart(repository, dataRepo, item);
    expect(retry.status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.rounds[0].routing.retryOf).toBe("E1-R1-a");
  });

  test("a Markdown write failure after the JSON commit records no failure and says the view is stale", () => {
    const {repository} = createReviewRepository();
    const item = "markdown-write-fault";
    const dataRepo = createReviewDataRepo(5);

    const failed = runStartWithWriteFault(repository, dataRepo, item, "markdown");
    expect(failed.faultFired).toBe(true);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("round 1 is recorded");
    expect(failed.stderr).toContain("shows the previous state until the next command that writes this ledger");
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds).toHaveLength(1);
    expect(ledger.failures ?? []).toHaveLength(0);
  });

  test("a failed attempt whose Markdown write fails is reported as recorded", () => {
    const {repository} = createReviewRepository();
    const item = "failed-attempt-markdown-fault";
    const dataRepo = createReviewDataRepo(5);

    const failed = runStartWithWriteFault(repository, dataRepo, item, "markdown", {FAKE_FAIL_PASS: "adversarial"});
    expect(failed.faultFired).toBe(true);
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("the failed attempt is recorded");
    expect(failed.stderr).not.toContain("could not be recorded");
    expect(failed.stderr).toContain("shows the previous state until the next command that writes this ledger");
    const ledger = readLedgerJson(repository, item);
    expect(ledger.rounds).toHaveLength(0);
    expect(ledger.failures).toHaveLength(1);
    expect(ledger.failures[0].routing).toBeDefined();
  });

  test("the round after a committed round whose Markdown write failed is not a retry", () => {
    const {repository} = createReviewRepository();
    const item = "markdown-fault-next-round";
    const dataRepo = createReviewDataRepo(5);
    const finding = JSON.stringify([fakeFinding()]);
    const faulted = runStartWithWriteFault(repository, dataRepo, item, "markdown", {FAKE_FINDINGS_JSON: finding});
    expect(faulted.faultFired).toBe(true);
    expect(readLedgerJson(repository, item).rounds).toHaveLength(1);
    expect(runDisposition(repository, item, "E1-R1-F1", "rejected", "The lock is released by the OS on crash").status).toBe(0);

    const next = runStart(repository, dataRepo, item);
    expect(next.status).toBe(0);
    const ledger = readLedgerJson(repository, item);
    expect(ledger.failures ?? []).toHaveLength(0);
    expect(ledger.rounds).toHaveLength(2);
    expect(ledger.rounds[1].routing?.retryOf).toBeUndefined();
  });
});

describe("subscription exhaustion", () => {
  const flags = ["--implementer-model", "writer"];
  function setup() {
    const {repository} = createReviewRepository();
    const data = mkdtempSync(join(tmpdir(), "quota-data-"));
    const fake = quotaFixture();
    const config = (route: object) =>
      writeFileSync(
        join(data, "loops.json"),
        JSON.stringify({
          review: {
            alternatives: [route],
            personas: [
              ...["diff", "integration", "adversarial"].map((name) => ({name, fromRound: 1, toRound: 1})),
              {name: "confirmation", fromRound: 2},
            ],
          },
        }),
      );
    config(quotaRoute);
    const run = (env = {}, extra: string[] = []) =>
      runStart(repository, data, "quota", "master", {...fake.env, ...env}, [...flags, ...extra]);
    const ledger = () => readItemLedger(repository, "quota");
    return {repository, data, fake, run, ledger, config};
  }
  test("Claude switches to indexed Neon only on subscription exhaustion or logged out", () => {
    const route = {...quotaRoute,onQuotaExhausted:{reviewer:"antigravity",model:neon}};
    const logout = {api_error:"no_credential",terminal_reason:"api_error",api_error_status:null,
      api_error_type:null,api_error_origin:null};
    for (const [fields, reason] of [[{},"usage_limit_reached"],[logout,"login_unavailable"]] as const) {
      const {run, config, ledger,repository} = setup();
      config(route);
      const result = run({AGY_BIN:fakeAgy("contract"), ERROR_FIELDS:JSON.stringify(fields)});
      expect(result.status,result.stderr).toBe(0);
      expect(ledger().rounds[0].routing.finalPasses[0]).toMatchObject({
        reviewer:"antigravity",model:neon,effort:"high",switchedFrom:{reviewer:"claude",reason},
      });
      expect(runStatus(repository,"quota").stdout).toContain("REVIEW_STATUS=passed");
    }
    for(const fields of [{api_error:"rate_limit_error"},{...logout,api_error:"other"}, {...logout,api_error_status:401}]) {
      const {run, config} = setup();
      config(route);
      expect(run({AGY_BIN:fakeAgy(), ERROR_FIELDS:JSON.stringify(fields)}).status).toBe(1);
    }
  });

  test("Neon quota fallback renders ordinary Claude repository instructions", () => {
    const {run, config, fake, ledger} = setup();
    config({when: {model: "writer"}, reviewer: "antigravity", model: neon,
      onQuotaExhausted: {reviewer: "claude", model: "fallback", effort: "medium"}});
    const result = run({AGY_BIN: fakeAgy("quota"), LIMIT_PASS: "none"});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const calls = readFileSync(fake.log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    for (const call of calls) {
      expect(call.prompt).toContain("Do not edit files, commit, push, fetch, or use the network");
      expect(call.prompt).not.toContain("Conduct a read-only review in the current worktree");
      expect(call.prompt).not.toContain("COMMITTED_CHANGES=");
    }
    expect(ledger().rounds[0].routing.finalPasses.every((pass: {reviewer: string}) => pass.reviewer === "claude")).toBe(true);
  }, 30000);
  test("Neon labels a missing historical commit without losing the current review", () => {
    const {run, ledger, repository} = setup();
    expect(run({LIMIT_PASS: "none", FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()])}).status).toBe(0);
    const id = ledger().rounds[0].findings[0].id;
    expect(runDisposition(repository, "quota", id, "rejected", "The OS releases this lock").status).toBe(0);
    const prior = ledger();
    prior.rounds[0].headSha = "f".repeat(40);
    const paths = reviewEvidencePaths(repository, git(repository, ["branch", "--show-current"]), "quota");
    writeFileSync(paths.jsonPath, JSON.stringify(prior));
    const result = run({AGY_BIN: fakeAgy("history-gap")}, pin);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(ledger().rounds).toHaveLength(2);
  });
  test("Neon still requires evidence for a reopened obligation with a numbered decision", () => {
    const {run, ledger, repository} = setup();
    const findings = JSON.stringify([fakeFinding({file: "absent.txt"})]);
    expect(run({LIMIT_PASS: "none", FAKE_FINDINGS_JSON: findings}).status).toBe(0);
    const id = ledger().rounds[0].findings[0].id;
    expect(runDisposition(repository, "quota", id, "accepted-as-limitation", "Document lock loss", [
      "--doc", "change.txt",
    ]).status).toBe(0);
    expect(runDisposition(repository, "quota", id, "accepted", "Repair the lock", ["--owner"]).status).toBe(0);
    writeFileSync(join(repository, "change.txt"), "recover the lock\n");
    git(repository, ["commit", "-qam", "Recover lock"]);
    const result = run({AGY_BIN: fakeAgy()}, pin);
    expect(result.stderr).toContain("missing prior finding evidence: absent.txt");
    expect(result.status).toBe(1);
    expect(ledger().rounds).toHaveLength(1);
  });
  test("Neon replaces all passes after a partial failure and confirms a fix after a failed Claude attempt", () => {
    for (const confirmation of [false, true]) {
      const {run, ledger, repository, fake} = setup();
      if (confirmation) {
        expect(run({LIMIT_PASS: "none", FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()])}).status).toBe(0);
        const finding = ledger().rounds[0].findings[0];
        expect(runDisposition(repository, "quota", finding.id, "accepted", "fix the lock").status).toBe(0);
        writeFileSync(join(repository, "change.txt"), "recover the lock\n");
        git(repository, ["commit", "-qam", "Recover lock"]);
      }
      writeFileSync(fake.fail, "");
      expect(run({LIMIT_PASS: confirmation ? "confirmation" : "integration"}).status).toBe(1);
      const before = ledger();
      const calls = readFileSync(fake.log, "utf8");
      const result = run({AGY_BIN: fakeAgy()}, pin);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(readFileSync(fake.log, "utf8")).toBe(calls);
      const after = ledger();
      expect(after.baseSha).toBe(before.baseSha);
      expect(after.rounds.slice(0, -1)).toEqual(before.rounds);
      const round = after.rounds.at(-1);
      expect(round.epoch).toBe(1);
      expect(round.logicalRound).toBe(confirmation ? 2 : 1);
      expect(round.routing.retryOf).toBe("E1-R" + round.logicalRound + "-a");
      expect(round.routing.finalPasses.map((p: {pass: string}) => p.pass)).toContain(
        confirmation ? "confirmation" : "integration",
      );
      for (const pass of round.routing.finalPasses)
        expect(pass).toMatchObject({reviewer: "antigravity", model: neon, effort: "high"});
      expect(runStatus(repository, "quota").stdout).toContain("REVIEW_STATUS=passed");
    }
  }, 30000);
  test("switches only the exhausted persona and records attribution", () => {
    const {run, ledger} = setup();
    const result = run({LIMIT_PASS: "integration"});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const round = ledger().rounds[0];
    expect(round.routing.finalPasses.map((p: {model: string}) => p.model)).toEqual(["primary", "opencode-go/secondary", "primary"]);
    expect(round.routing.finalPasses[1].switchedFrom.model).toBe("primary");
    expect(round.audit.passes[1].model).toBe("opencode-go/secondary");
    expect(round.audit.passes[1].tokens).toEqual({input:7, output:2, total:9});
  });
  test("a later match cannot supply quota permission to the first one", () => {
    const {run, data, fake} = setup();
    const first = {...quotaRoute, onQuotaExhausted: undefined};
    writeFileSync(join(data, "loops.json"), JSON.stringify({review: {alternatives: [first, quotaRoute]}}));
    expect(run().status).toBe(1);
    expect(readFileSync(fake.log,"utf8")).not.toContain("opencode-go/secondary");
  });
  test("a failed fallback keeps the attempted reviewer with unchanged configuration", () => {
    const {run, ledger, fake} = setup();
    writeFileSync(fake.fail, "");
    expect(run().status).toBe(1);
    unlinkSync(fake.fail);
    expect(run().status).toBe(0);
    expect(ledger().rounds[0].routing.finalPasses.map((p: {model:string}) => p.model))
      .toEqual(Array(3).fill("opencode-go/secondary"));
    expect(readFileSync(fake.log,"utf8").trim().split("\n")).toHaveLength(9);
  });
  test("exhausted confirmation honors its own primary and the shared fallback", () => {
    const {run, ledger, config, repository, fake} = setup();
    config({...quotaRoute, personas: {confirmation: {model: "confirm", effort: "high"}}});
    expect(run({LIMIT_PASS: "none", FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()])}).status).toBe(0);
    for (const finding of ledger().rounds[0].findings) {
      expect(runDisposition(repository, "quota", finding.id, "rejected", "explained").status).toBe(0);
    }
    expect(run({LIMIT_PASS: "confirmation"}).status).toBe(0);
    const pass = ledger().rounds[1].routing.finalPasses.find((p: {pass: string}) => p.pass === "confirmation");
    expect(pass).toMatchObject({model: "opencode-go/secondary", switchedFrom: {model: "confirm", effort: "high"}});
    expect(readFileSync(fake.log, "utf8")).toContain('"model":"confirm"');
  });
  test("a failed fallback pins the actual reviewer on retry despite a config change", () => {
    const {run, ledger, fake, config} = setup();
    writeFileSync(fake.fail, "");
    expect(run().status).toBe(1);
    expect(ledger().failures[0].routing.finalPasses[0].model).toBe("opencode-go/secondary");
    unlinkSync(fake.fail);
    config({...quotaRoute, model: "changed"});
    expect(run().status).toBe(0);
    expect(ledger().rounds).toHaveLength(1);
    expect(readFileSync(fake.log, "utf8").trim().split("\n")).toHaveLength(9);
  });
  for (const flag of [
    ["--effort", "high"],
    ["--model", "manual"],
    ["--reviewer", "claude"],
  ]) {
    test("pins " + flag[0], () => {
      const {run, fake} = setup();
      expect(run({}, flag).status).toBe(1);
      expect(readFileSync(fake.log, "utf8")).not.toContain("opencode-go/secondary");
    });
  }
  test("an ordinary 429 cannot authorize switching", () => {
    const {run, fake} = setup();
    expect(run({ERROR_FIELDS: '{"api_error":"rate_limit_error"}'}).status).toBe(1);
    expect(readFileSync(fake.log, "utf8")).not.toContain("opencode-go/secondary");
  });
});

describe("Contributor routing", () => {
  function publicProject() {
    const {repository} = createReviewRepository();
    const data = mkdtempSync(join(tmpdir(), "public-context-"));
    const project = TEST_IDENTITIES.projects.household;
    const fake = quotaFixture();
    const item = "public-pass";
    const text = `---\ntitle: Public review\nproject: ${project}\nstate: in-progress\n---\n`;
    mkdirSync(join(data, "items"));
    const path = join(data, "items", item + ".md");
    writeFileSync(path, text);
    writeFileSync(join(repository, "public.md"), text);
    git(repository, ["add", "public.md"]);
    git(repository, ["commit", "-qm", "Publish scope"]);
    git(repository, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    mkdirSync(join(repository, ".reviews"), {recursive: true});
    writeFileSync(join(repository, ".reviews", "private.txt"), "private-value");
    const model = "opencode-go/example-contributor";
    const config = (projects = [project], duplicate = false, personas = false) => {
      const contributor = {projects, model, reviewer: "opencode"};
      writeFileSync(
        join(data, "loops.json"),
        JSON.stringify({
          projects: {[project]: {repo: repository}, ...(duplicate ? {other: {repo: repository}} : {})},
          review: {
            ...(personas
              ? {
                  personas: [
                    {name: "diff", fromRound: 1, toRound: 1},
                    {name: "confirmation", fromRound: 2},
                  ],
                }
              : {auditPasses: ["diff"]}),
            alternatives: [{...quotaRoute, onQuotaExhausted: {...quotaRoute.onQuotaExhausted, contributor}}],
          },
        }),
      );
    };
    config();
    const run = (env = {}) =>
      runStart(repository, data, item, "master", {...fake.env, ...env}, ["--implementer-model", "writer"]);
    const calls = () =>
      readFileSync(fake.log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    return {run, calls, config, path, model, repository, data, fake};
  }
  function primaryProject() {
    const f = publicProject();
    git(f.repository, ["update-ref", "-d", "refs/remotes/origin/master"]);
    writeFileSync(f.path, readFileSync(f.path, "utf8") + "private-value");
    const project = TEST_IDENTITIES.projects.household;
    const review = {alternatives: [{when: {model: "writer"}, reviewer: "claude", model: "backup", effort: "medium"}]};
    writeFileSync(join(f.data, "loops.json"), JSON.stringify({
      projects: {[project]: {repo: f.repository, contributorPrimary: f.model, review}},
      review: {auditPasses: ["diff"]},
    }));
    return f;
  }

  test("Contributor receives committed product context without private tracker context", () => {
    const f = primaryProject();
    writeFileSync(f.path, readFileSync(f.path, "utf8").replace("state: in-progress", "state: in-progress\nlinks:\n  spec: public.md"));
    writeFileSync(join(f.repository,"public.md"), "## Approved commitments\nPreserve focus\n## Product context\n- Capability: [Queue](queue.md)");
    writeFileSync(join(f.repository,"queue.md"), "Minimize interruptions");
    git(f.repository, ["add","public.md","queue.md"]);
    git(f.repository, ["commit","-qm","Describe queue"]);
    expect(f.run({LIMIT_PASS:"none"}).status).toBe(0);
    const [call] = f.calls();
    expect(call.model).toBe(f.model);
    expect(call.prompt).toContain("Minimize interruptions");
    expect(call.prompt).toContain('PRODUCT_CONTEXT {"roles":["Capability"],"path":"product-1.md","content":"Minimize interruptions"}');
    const refs = readItemLedger(f.repository, "public-pass").rounds[0].audit.passes[0].product;
    expect(refs[0].path).toBe("product-1.md");
    expect(refs[0].content).toBeUndefined();
    expect(call.prompt).toContain("Preserve focus");
    expect(call.prompt).not.toContain("private-value");
  });

  test("public review does not inherit product selections from an unpublished parent", () => {
    const f = publicProject();
    const item = readFileSync(f.path,"utf8").replace("state: in-progress", "state: in-progress\nlinks:\n  spec: spec.md");
    writeFileSync(f.path,item);
    writeFileSync(join(f.repository,"public.md"),item);
    writeFileSync(join(f.repository,"spec.md"),"## Product context\n- Capability: [Queue](queue.md)");
    writeFileSync(join(f.repository,"benefit.md"),"Reduce noise");
    git(f.repository, ["add","public.md","spec.md","benefit.md"]);
    git(f.repository, ["commit","-qm","Publish approved source"]);
    git(f.repository, ["update-ref","refs/remotes/origin/master","HEAD"]);
    writeFileSync(join(f.repository,"queue.md"),"## Product context\n- Value proposition: [Value](benefit.md)");
    git(f.repository, ["add","queue.md"]);
    git(f.repository, ["commit","-qm","Document the area locally"]);
    expect(f.run().status).toBe(0);
    const call = f.calls().find(c => c.model === f.model);
    expect(call.prompt).not.toContain("PRODUCT_CONTEXT {");
    expect(call.prompt).toContain("Some optional product context was omitted");
  });

  test("an opted-in local tree goes to Contributor without tracker or ambient data", () => {
    const f = primaryProject();
    const result = f.run({LIMIT_PASS: "none"});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(f.calls().map(c => c.model)).toEqual([f.model]);
    const [call] = f.calls();
    for (const secret of [f.data, f.repository, "private-value"]) expect(JSON.stringify(call)).not.toContain(secret);
    expect(call.files.sort()).toEqual(["base.txt", "change.txt", "public.md"]);
    expect(call.args).toContain("--standalone");
  });

  test("unavailable Contributor switches once to Claude with the original private context", () => {
    const f = primaryProject();
    writeFileSync(f.fake.fail, "");
    const result = f.run({LIMIT_PASS: "none"});
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(f.calls().map(c => c.model)).toEqual([f.model, "backup"]);
    expect(f.calls()[1].prompt).toContain("private-value");
    expect(runStatus(f.repository, "public-pass").stdout).toContain("REVIEW_STATUS=passed");
  });

  test("a failed backup stays on Claude on retry, without a second Contributor call", () => {
    const f = primaryProject();
    writeFileSync(f.fake.fail, "");
    expect(f.run().status).toBe(1);
    expect(f.run({LIMIT_PASS: "none"}).status).toBe(0);
    expect(f.calls().map(c => c.model)).toEqual([f.model, "backup", "backup"]);
    const pass = readItemLedger(f.repository, "public-pass").rounds[0].routing.finalPasses[0];
    expect(pass).toMatchObject({reviewer: "claude", effort: "medium",
      switchedFrom: {reviewer: "opencode", reason: "contributor_unavailable"}});
  });

  test("unsafe Contributor snapshot uses only the configured fallback", () => {
    const f = primaryProject();
    symlinkSync(f.path, join(f.repository, "link"));
    git(f.repository, ["add", "link"]);
    git(f.repository, ["commit", "-qm", "Add link"]);
    expect(f.run({LIMIT_PASS: "none"}).status).toBe(0);
    expect(f.calls().map(c => c.model)).toEqual(["backup"]);
  });

  test("only the public snapshot and portable context reach the opted-in model", () => {
    const f = publicProject();
    const result = f.run();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const [primary, fallback] = f.calls();
    expect(primary.model).toBe("primary");
    expect(fallback.model).toBe(f.model);
    expect(fallback.files.sort()).toEqual(["base.txt", "change.txt", "public.md"]);
    expect(fallback.prompt).toContain("Public review");
    for (const value of [f.data, f.repository, "private-value"]) expect(JSON.stringify(fallback)).not.toContain(value);
    expect(fallback.args).not.toContain("--variant");
  });
  test("confirmation uses public notes only when the exact text is published", () => {
    const f = publicProject();
    f.config(undefined, false, true);
    const first = f.run({LIMIT_PASS: "none", FAKE_FINDINGS_JSON: JSON.stringify([fakeFinding()])});
    expect(first.status).toBe(0);
    const finding = readItemLedger(f.repository, "public-pass").rounds[0].findings[0];
    expect(runDisposition(f.repository, "public-pass", finding.id, "rejected", "explained").status).toBe(0);
    writeFileSync(join(f.repository, "response.txt"), `${finding.id} "${finding.title}" - rejected: explained`);
    git(f.repository, ["add", "response.txt"]);
    git(f.repository, ["commit", "-qm", "Publish response"]);
    git(f.repository, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
    const next = f.run({LIMIT_PASS: "confirmation"});
    expect(next.status).toBe(0);
    expect(
      f
        .calls()
        .filter((c) => c.pass === "confirmation")
        .map((c) => c.model),
    ).toEqual(["primary", f.model]);
  });
  for (const reason of ["private", "ambiguous", "disabled", "symlink", "unpublished"]) {
    test(reason + " context chooses the ordinary route", () => {
      const f = publicProject();
      if (reason === "private") writeFileSync(f.path, readFileSync(f.path, "utf8") + "private-value");
      if (reason === "ambiguous") f.config(undefined, true);
      if (reason === "disabled") f.config([]);
      if (reason === "unpublished") git(f.repository, ["update-ref", "-d", "refs/remotes/origin/master"]);
      if (reason === "symlink") {
        symlinkSync(f.path, join(f.repository, "link"));
        git(f.repository, ["add", "link"]);
        git(f.repository, ["commit", "-qm", "Add link"]);
      }
      expect(f.run().status).toBe(0);
      expect(f.calls().map((c) => c.model)).toEqual(["primary", "opencode-go/secondary"]);
    });
  }
  test("a failed Contributor pass never chains and cannot retry after revocation", () => {
    const f = publicProject();
    writeFileSync(f.fake.fail, "");
    expect(f.run().status).toBe(1);
    f.config([]);
    expect(f.run().status).toBe(1);
    expect(f.calls().map((c) => c.model)).toEqual(["primary", f.model]);
  });
});

test("a worktree edit invalidates the Neon pass before it reaches the ledger", () => {
  const {repository} = createReviewRepository();
  const data = mkdtempSync(join(tmpdir(), "review-data-"));
  writeFileSync(join(data, "loops.json"), JSON.stringify({review: {reviewer: "codex"}}));
  const result = runStart(repository, data, "manual", "master", {AGY_BIN: fakeAgy("dirty")}, pin);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Working tree changed during review");
  expect(readFileSync(join(repository, "unexpected.txt"), "utf8")).toBe("unexpected");
  expect(runStatus(repository, "manual").stdout).toContain("REVIEW_STATUS=blocked");
});

test("explicit Neon retry reviews each occurrence and earns status only with complete evidence", () => {
  const {repository} = createReviewRepository();
  const data = mkdtempSync(join(tmpdir(), "review-data-"));
  writeFileSync(
    join(data, "loops.json"),
    JSON.stringify({
      review: {
        reviewer: "codex",
        personas: [
          ...["diff", "diff", "integration"].map((name) => ({name, fromRound: 1, toRound: 1})),
          {name: "confirmation", fromRound: 2},
        ],
      },
    }),
  );
  for (const mode of ["uncovered", "incomplete", "outside", "ok"]) {
    const result = runStart(repository, data, "manual", "master", {AGY_BIN: fakeAgy(mode)}, pin);
    if (mode !== "ok") {
      expect(result.status).toBe(1);
      expect(runStatus(repository, "manual").stdout).not.toContain("REVIEW_STATUS=passed");
      continue;
    }
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  }
  const ledger = readItemLedger(repository, "manual");
  expect(ledger.rounds).toHaveLength(1);
  expect(ledger.rounds[0].routing.finalPasses.map((p: {model: string}) => p.model)).toEqual([neon, neon, neon]);
  const status = runStatus(repository, "manual").stdout;
  expect(status).toContain("REVIEW_STATUS=passed");
  expect(status).toMatch(/REVIEW_LINE=.*antigravity.*gemini-4-neon-high/);
}, 30000);
