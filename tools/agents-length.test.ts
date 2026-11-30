// Cover for the instruction-file length check: real scratch git repositories with bare
// origins, because what the check promises is about git state (the remote-tracking ref,
// tree modes, a failed fetch), not about strings.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { countLines, isPointerOnly, measureProjects, exitCode, formatRow } from "./agents-length.ts";
import { DEFAULT_AGENTS_DOC_MAX_LINES, loadConfig, resolveAgentsDocLimit, type LoopsConfig } from "./config.ts";
import { sh } from "./test-git-fixture.ts";
import { TEST_IDENTITIES } from "./test-identities.ts";

const { calendar, coordination, integration, household } = TEST_IDENTITIES.projects;
const DCL_HOME = resolve(import.meta.dirname, "..");
const CLI = join(DCL_HOME, "tools", "cli-agents-length.ts");

const created: string[] = [];
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "dcl-agents-length-"));
  created.push(dir);
  return dir;
}

function lines(n: number): string {
  return Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
}

/** A bare origin on `branch` seeded with `files` (a `{ symlink }` value makes a link), and a
 * clone of it at `<base>/<name>`. Returns the clone path. */
function project(
  base: string,
  name: string,
  files: Record<string, string | { symlink: string }>,
  branch = "master",
): string {
  const origin = join(base, `${name}.git`);
  sh(base, ["init", "--quiet", "--bare", `--initial-branch=${branch}`, origin]);
  const clone = join(base, name);
  sh(base, ["clone", "--quiet", origin, clone]);
  sh(clone, ["config", "user.name", "Test"]);
  sh(clone, ["config", "user.email", "test@example.invalid"]);
  sh(clone, ["config", "commit.gpgsign", "false"]);
  sh(clone, ["checkout", "--quiet", "-B", branch]);
  for (const [path, content] of Object.entries(files)) {
    const full = join(clone, path);
    mkdirSync(dirname(full), { recursive: true });
    if (typeof content === "string") writeFileSync(full, content);
    else symlinkSync(content.symlink, full);
  }
  sh(clone, ["add", "-A"]);
  sh(clone, ["commit", "--quiet", "-m", "Seed"]);
  sh(clone, ["push", "--quiet", "origin", `HEAD:${branch}`]);
  return clone;
}

function config(projects: LoopsConfig["projects"], extra: Partial<LoopsConfig> = {}): LoopsConfig {
  return {
    owner: TEST_IDENTITIES.owner,
    priorityProjects: [],
    integrationBranch: "master",
    landedAdapter: "git",
    githubTokens: {},
    trackers: {},
    projects,
    review: {},
    ...extra,
  };
}

describe("countLines", () => {
  test("counts like wc -l, plus an unterminated last line", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
    expect(countLines("a\n\nb\n")).toBe(3);
  });
});

describe("isPointerOnly", () => {
  test("an @AGENTS.md import or a single line naming AGENTS.md is a pointer", () => {
    expect(isPointerOnly("@AGENTS.md\n")).toBe(true);
    expect(isPointerOnly("\n@./AGENTS.md\n\n")).toBe(true);
    expect(isPointerOnly("See AGENTS.md.\n")).toBe(true);
    expect(isPointerOnly("@AGENTS.md\n\nSee [AGENTS.md](AGENTS.md) for the agent guide to this repo.\n")).toBe(true);
  });
  test("real content is not a pointer, even when it mentions AGENTS.md", () => {
    expect(isPointerOnly("@AGENTS.md\n\n# Extra rules\nDo this.\n")).toBe(false);
    expect(isPointerOnly("# Rules\n")).toBe(false);
    expect(isPointerOnly("Read AGENTS.md.\nAlso read AGENTS.md twice.\nAnd AGENTS.md again.\nAGENTS.md!\n")).toBe(false);
    expect(isPointerOnly("")).toBe(false);
  });
});

describe("resolveAgentsDocLimit", () => {
  test("project override, then global, then the default", () => {
    const cfg = config({ [calendar]: { agentsDoc: { maxLines: 500 } }, [coordination]: {} }, {
      agentsDoc: { maxLines: 250 },
    });
    expect(resolveAgentsDocLimit(cfg, calendar)).toBe(500);
    expect(resolveAgentsDocLimit(cfg, coordination)).toBe(250);
    expect(resolveAgentsDocLimit(config({}), coordination)).toBe(DEFAULT_AGENTS_DOC_MAX_LINES);
    expect(DEFAULT_AGENTS_DOC_MAX_LINES).toBe(300);
  });
});

describe("loadConfig agentsDoc validation", () => {
  function load(json: unknown): LoopsConfig {
    const root = scratch();
    writeFileSync(join(root, "loops.json"), JSON.stringify(json));
    return loadConfig(root);
  }
  test("accepts positive integers at both levels", () => {
    const cfg = load({ agentsDoc: { maxLines: 300 }, projects: { [calendar]: { agentsDoc: { maxLines: 40 } } } });
    expect(cfg.agentsDoc?.maxLines).toBe(300);
    expect(cfg.projects[calendar]?.agentsDoc?.maxLines).toBe(40);
  });
  test("refuses a bad limit by name instead of falling back to the default", () => {
    expect(() => load({ agentsDoc: { maxLines: 0 } })).toThrow("agentsDoc.maxLines must be a positive integer");
    expect(() => load({ agentsDoc: { maxLines: "300" } })).toThrow("agentsDoc.maxLines");
    expect(() => load({ agentsDoc: { maxLine: 300 } })).toThrow("agentsDoc.maxLine is not allowed");
    expect(() => load({ projects: { [calendar]: { agentsDoc: { maxLines: 1.5 } } } })).toThrow(
      `projects.${calendar}.agentsDoc.maxLines must be a positive integer`,
    );
  });
});

describe("measureProjects", () => {
  test("measures every AGENTS.md and CLAUDE.md at the remote ref, skipping links and pointers", () => {
    const base = scratch();
    project(base, calendar, {
      "AGENTS.md": lines(301),
      "docs/AGENTS.md": lines(12),
      "CLAUDE.md": "@AGENTS.md\n",
      "README.md": lines(900),
    });
    project(base, coordination, {
      "AGENTS.md": lines(300),
      "CLAUDE.md": { symlink: "AGENTS.md" },
      "sub/CLAUDE.md": lines(20),
    });
    const results = measureProjects(
      config({
        [calendar]: { repo: join(base, calendar) },
        [coordination]: { repo: join(base, coordination) },
      }),
      { home: base },
    );
    expect(results.map(formatRow)).toEqual([
      `${calendar}\tAGENTS.md\t301\t300\tover`,
      `${calendar}\tdocs/AGENTS.md\t12\t300\tok`,
      `${coordination}\tAGENTS.md\t300\t300\tok`,
      `${coordination}\tsub/CLAUDE.md\t20\t300\tok`,
    ]);
    expect(exitCode(results)).toBe(1);
  });

  test("reads origin, not the working tree or unpushed commits", () => {
    const base = scratch();
    const clone = project(base, calendar, { "AGENTS.md": lines(10) });
    writeFileSync(join(clone, "AGENTS.md"), lines(900));
    sh(clone, ["commit", "--quiet", "-am", "Local only"]);
    writeFileSync(join(clone, "NEW.md"), "x");
    const results = measureProjects(config({ [calendar]: { repo: join(base, calendar) } }), { home: base });
    expect(results.map(formatRow)).toEqual([`${calendar}\tAGENTS.md\t10\t300\tok`]);
    expect(exitCode(results)).toBe(0);
  });

  test("sees a commit pushed by someone else, because it fetches", () => {
    const base = scratch();
    project(base, calendar, { "AGENTS.md": lines(10) });
    const other = join(base, "other");
    sh(base, ["clone", "--quiet", join(base, `${calendar}.git`), other]);
    sh(other, ["config", "user.name", "Test"]);
    sh(other, ["config", "user.email", "test@example.invalid"]);
    writeFileSync(join(other, "AGENTS.md"), lines(400));
    sh(other, ["commit", "--quiet", "-am", "Grow"]);
    sh(other, ["push", "--quiet", "origin", "HEAD:master"]);
    const results = measureProjects(config({ [calendar]: { repo: join(base, calendar) } }), { home: base });
    expect(results.map(formatRow)).toEqual([`${calendar}\tAGENTS.md\t400\t300\tover`]);
  });

  test("uses the project's integration branch, its limit, and expands ~", () => {
    const base = scratch();
    project(base, integration, { "AGENTS.md": lines(450) }, "main");
    const results = measureProjects(
      config({ [integration]: { repo: `~/${integration}`, integrationBranch: "main", agentsDoc: { maxLines: 500 } } }),
      { home: base },
    );
    expect(results.map(formatRow)).toEqual([`${integration}\tAGENTS.md\t450\t500\tok`]);
  });

  test("a project it cannot check is unchecked with its reason, never fine", () => {
    const base = scratch();
    project(base, calendar, { "AGENTS.md": lines(5) });
    const broken = project(base, coordination, { "AGENTS.md": lines(5) });
    sh(broken, ["remote", "set-url", "origin", join(base, "gone.git")]);
    project(base, integration, { "AGENTS.md": lines(5) }, "main");
    const results = measureProjects(
      config({
        [calendar]: { repo: join(base, calendar) },
        [coordination]: { repo: join(base, coordination) },
        [integration]: { repo: join(base, integration) },
        [household]: { repo: join(base, "nowhere") },
        noRepo: {},
      }),
      { home: base },
    );
    expect(results.map(formatRow)).toEqual([
      `${calendar}\tAGENTS.md\t5\t300\tok`,
      `${coordination}\t-\t-\t-\tunchecked\tfetch failed`,
      `${integration}\t-\t-\t-\tunchecked\tbranch not found`,
      `${household}\t-\t-\t-\tunchecked\tmissing clone`,
      `noRepo\t-\t-\t-\tunchecked\tno repo configured`,
    ]);
    expect(exitCode(results)).toBe(2);
  });

  test("over and unchecked combine into exit 3", () => {
    const base = scratch();
    project(base, calendar, { "AGENTS.md": lines(301) });
    const results = measureProjects(
      config({ [calendar]: { repo: join(base, calendar) }, [household]: { repo: join(base, "nowhere") } }),
      { home: base },
    );
    expect(exitCode(results)).toBe(3);
  });
});

describe("cli-agents-length", () => {
  function run(root: string) {
    return spawnSync("bun", [CLI], { cwd: root, encoding: "utf8", env: { ...process.env, HOME: root } });
  }

  test("prints the rows and exits with the combined bits", () => {
    const root = scratch();
    project(root, calendar, { "AGENTS.md": lines(301) });
    writeFileSync(join(root, "BOARD.md"), "# Board\n");
    writeFileSync(join(root, "loops.json"), JSON.stringify({ projects: { [calendar]: { repo: `~/${calendar}` } } }));
    const result = run(root);
    expect(result.stdout).toBe(`${calendar}\tAGENTS.md\t301\t300\tover\n`);
    expect(result.status).toBe(1);
  });

  test("outside a data repo, or with a bad configuration, exits 4 and prints no rows", () => {
    const root = scratch();
    let result = run(root);
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    writeFileSync(join(root, "BOARD.md"), "# Board\n");
    writeFileSync(join(root, "loops.json"), JSON.stringify({ agentsDoc: { maxLines: -1 } }));
    result = run(root);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain("agentsDoc.maxLines must be a positive integer");
  });
});
