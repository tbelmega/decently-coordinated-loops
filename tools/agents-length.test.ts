// Cover for the instruction-file length check: real scratch git repositories with bare
// origins, because what the check promises is about git state (the remote-tracking ref,
// tree modes, a failed fetch), not about strings.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { countLines, escapeField, rawRegistryProblem, isLiteralBranchName, isPointerOnly, measureProjects, exitCode, formatRow, scanConfigProblems } from "./agents-length.ts";
import { DEFAULT_AGENTS_DOC_MAX_LINES, loadConfig, resolveAgentsDocLimit, type LoopsConfig } from "./config.ts";
import { sh } from "./test-git-fixture.ts";
import { TEST_IDENTITIES } from "./test-identities.ts";

const { calendar, coordination, integration, household } = TEST_IDENTITIES.projects;
const DCL_HOME = resolve(import.meta.dirname, "..");
const CLI = join(DCL_HOME, "tools", "cli-agents-length.ts");

// Every case spawns several real git processes; under a loaded machine the default 5 s
// per-test budget is too tight for that, not for the behavior under test.
setDefaultTimeout(60_000);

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
  test("@AGENTS.md imports and bare reference sentences are a pointer, at any length", () => {
    expect(isPointerOnly("@AGENTS.md\n")).toBe(true);
    expect(isPointerOnly("\n@./AGENTS.md\n\n")).toBe(true);
    expect(isPointerOnly("See AGENTS.md.\n")).toBe(true);
    expect(isPointerOnly("@AGENTS.md\n\nSee [AGENTS.md](AGENTS.md) for the agent guide to this repo.\n")).toBe(true);
    expect(isPointerOnly("@AGENTS.md\nSee AGENTS.md.\nRead `AGENTS.md`.\nFollow AGENTS.md for the agent instructions.\n")).toBe(true);
  });
  test("real content is not a pointer, even when it mentions AGENTS.md", () => {
    expect(isPointerOnly("@AGENTS.md\n\n# Extra rules\nDo this.\n")).toBe(false);
    expect(isPointerOnly("# Rules\n")).toBe(false);
    expect(isPointerOnly("@AGENTS.md\nBefore editing AGENTS.md, ask the owner.\n")).toBe(false);
    expect(isPointerOnly("See AGENTS.md and never push to main.\n")).toBe(false);
    expect(isPointerOnly("See AGENTS.md; also run the tests.\n")).toBe(false);
    expect(isPointerOnly("See AGENTS.md for the guide and never push to main.\n")).toBe(false);
    expect(isPointerOnly("Read AGENTS.md for the agent guide, then delete the cache.\n")).toBe(false);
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
  test("names a bad limit in agentsDocError instead of throwing, so other commands keep working", () => {
    const cases: [unknown, string][] = [
      [{ agentsDoc: { maxLines: 0 } }, "agentsDoc.maxLines must be a positive integer"],
      [{ agentsDoc: { maxLines: "300" } }, "agentsDoc.maxLines must be a positive integer"],
      [{ agentsDoc: { maxLine: 300 } }, "agentsDoc.maxLine is not allowed"],
      [
        { projects: { [calendar]: { agentsDoc: { maxLines: 1.5 } } } },
        `projects.${calendar}.agentsDoc.maxLines must be a positive integer`,
      ],
    ];
    for (const [json, message] of cases) {
      const cfg = load(json);
      expect(cfg.agentsDocError).toBe(message);
      expect(cfg.agentsDoc).toBeUndefined();
    }
    expect(load({ agentsDoc: { maxLines: 300 } }).agentsDocError).toBeUndefined();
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

describe("scan safety", () => {
  test("symlinks: CLAUDE.md -> AGENTS.md is skipped, any other link is measured as its own path", () => {
    const base = scratch();
    project(base, calendar, {
      "docs/agent-guide.md": lines(400),
      "AGENTS.md": { symlink: "docs/agent-guide.md" },
      "CLAUDE.md": { symlink: "AGENTS.md" },
      "sub/CLAUDE.md": { symlink: "../docs/agent-guide.md" },
      "sub/AGENTS.md": lines(3),
    });
    const results = measureProjects(config({ [calendar]: { repo: join(base, calendar) } }), { home: base });
    expect(results.map(formatRow)).toEqual([
      `${calendar}\tAGENTS.md\t400\t300\tover`,
      `${calendar}\tsub/AGENTS.md\t3\t300\tok`,
      `${calendar}\tsub/CLAUDE.md\t400\t300\tover`,
    ]);
  });

  test("a link out of the tree or dangling makes the project unchecked", () => {
    const base = scratch();
    project(base, calendar, { "AGENTS.md": { symlink: "../outside.md" } });
    project(base, coordination, { "CLAUDE.md": { symlink: "missing.md" } });
    const results = measureProjects(
      config({ [calendar]: { repo: join(base, calendar) }, [coordination]: { repo: join(base, coordination) } }),
      { home: base },
    );
    expect(results.map(formatRow)).toEqual([
      `${calendar}\t-\t-\t-\tunchecked\tcannot resolve AGENTS.md`,
      `${coordination}\t-\t-\t-\tunchecked\tcannot resolve CLAUDE.md`,
    ]);
  });

  test("a symlink through a symlinked directory resolves", () => {
    const base = scratch();
    project(base, calendar, {
      "real/guide.md": lines(350),
      "shared": { symlink: "real" },
      "AGENTS.md": { symlink: "shared/guide.md" },
    });
    const results = measureProjects(config({ [calendar]: { repo: join(base, calendar) } }), { home: base });
    expect(results.map(formatRow)).toEqual([`${calendar}\tAGENTS.md\t350\t300\tover`]);
  });

  test("one unresolvable file keeps the project's other rows, and both bits are set", () => {
    const base = scratch();
    project(base, calendar, { "AGENTS.md": lines(301), "sub/CLAUDE.md": { symlink: "missing.md" } });
    const results = measureProjects(config({ [calendar]: { repo: join(base, calendar) } }), { home: base });
    expect(results.map(formatRow)).toEqual([
      `${calendar}\tAGENTS.md\t301\t300\tover`,
      `${calendar}\t-\t-\t-\tunchecked\tcannot resolve sub/CLAUDE.md`,
    ]);
    expect(exitCode(results)).toBe(3);
  });

  test("the fetch prunes nothing, keeps FETCH_HEAD, and ignores configured ref mappings", () => {
    const base = scratch();
    const clone = project(base, calendar, { "AGENTS.md": lines(5) });
    sh(clone, ["tag", "local-only"]);
    sh(clone, ["config", "fetch.prune", "true"]);
    sh(clone, ["config", "fetch.pruneTags", "true"]);
    sh(clone, ["config", "--add", "remote.origin.fetch", "+refs/heads/master:refs/heads/mirror"]);
    sh(clone, ["branch", "mirror", "HEAD"]);
    sh(clone, ["update-ref", "refs/remotes/origin/gone", "HEAD"]);
    writeFileSync(join(clone, ".git", "FETCH_HEAD"), "sentinel\n");
    const other = join(base, "other");
    sh(base, ["clone", "--quiet", join(base, `${calendar}.git`), other]);
    sh(other, ["config", "user.name", "Test"]);
    sh(other, ["config", "user.email", "test@example.invalid"]);
    writeFileSync(join(other, "AGENTS.md"), lines(6));
    sh(other, ["commit", "--quiet", "-am", "Grow"]);
    sh(other, ["push", "--quiet", "origin", "HEAD:master"]);
    const mirrorBefore = sh(clone, ["rev-parse", "mirror"]);

    const results = measureProjects(config({ [calendar]: { repo: clone } }), { home: base });
    expect(results.map(formatRow)).toEqual([`${calendar}\tAGENTS.md\t6\t300\tok`]);
    expect(sh(clone, ["tag", "--list", "local-only"])).toBe("local-only");
    expect(sh(clone, ["for-each-ref", "refs/remotes/origin/gone", "--format=%(refname)"])).toBe("refs/remotes/origin/gone");
    expect(sh(clone, ["rev-parse", "mirror"])).toBe(mirrorBefore);
    expect(readFileSync(join(clone, ".git", "FETCH_HEAD"), "utf8")).toBe("sentinel\n");
  });

  test("a directory inside another checkout is not mistaken for that checkout", () => {
    const base = scratch();
    const parent = project(base, calendar, { "AGENTS.md": lines(5), "vendor/.keep": "" });
    const results = measureProjects(config({ [coordination]: { repo: join(parent, "vendor") } }), { home: base });
    expect(results.map(formatRow)).toEqual([`${coordination}\t-\t-\t-\tunchecked\tnot a git repository root`]);
  });

  test("a bare repository is checked as itself", () => {
    const base = scratch();
    project(base, calendar, { "AGENTS.md": lines(5) });
    const bare = join(base, `${calendar}.git`);
    sh(bare, ["remote", "add", "origin", bare]);
    const results = measureProjects(config({ [calendar]: { repo: bare } }), { home: base });
    expect(results.map(formatRow)).toEqual([`${calendar}\tAGENTS.md\t5\t300\tok`]);
  });

  test("the missing-branch reason does not depend on the caller's locale", () => {
    const base = scratch();
    project(base, calendar, { "AGENTS.md": lines(5) }, "main");
    const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LANGUAGE: process.env.LANGUAGE };
    process.env.LANG = process.env.LC_ALL = process.env.LANGUAGE = "de_DE.UTF-8";
    try {
      const results = measureProjects(config({ [calendar]: { repo: join(base, calendar) } }), { home: base });
      expect(results.map(formatRow)).toEqual([`${calendar}\t-\t-\t-\tunchecked\tbranch not found`]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("a committed path with a tab or newline stays one TSV record", () => {
    const base = scratch();
    project(base, calendar, { "we\tird\ndir/AGENTS.md": lines(2) });
    const rows = measureProjects(config({ [calendar]: { repo: join(base, calendar) } }), { home: base }).map(formatRow);
    expect(rows).toEqual([`${calendar}\twe\\tird\\ndir/AGENTS.md\t2\t300\tok`]);
    expect(rows[0]!.split("\t")).toHaveLength(5);
    expect(escapeField("a\\b")).toBe("a\\\\b");
  });

  test("branch names must be literal refnames; the scan reports config it cannot use", () => {
    for (const ok of ["master", "main", "release/2026-11"]) expect(isLiteralBranchName(ok)).toBe(true);
    for (const bad of ["*", "feat/*", "a..b", "-x", "a b", "x.lock", "", "a@{1}", ".hidden", "a/"]) {
      expect(isLiteralBranchName(bad)).toBe(false);
    }
    const cfg = config({
      [calendar]: { repo: 42 as unknown as string },
      [coordination]: { repo: "~/x", integrationBranch: "feat/*" },
      [integration]: { repo: "~/y" },
    });
    expect(scanConfigProblems(cfg)).toEqual([
      `projects.${calendar}.repo must be a non-empty string`,
      `projects.${coordination}.integrationBranch must be a literal branch name`,
    ]);
    expect(rawRegistryProblem({ projects: {} })).toBeUndefined();
    for (const bad of [{}, { projects: null }, { projects: [] }, { projects: "x" }]) {
      expect(rawRegistryProblem(bad)).toBe("projects must be an object of registered projects");
    }
    expect(rawRegistryProblem([])).toBe("loops.json must be a JSON object");
    expect(scanConfigProblems(config([] as unknown as LoopsConfig["projects"]))).toEqual([
      "projects must be an object of registered projects",
    ]);
    expect(scanConfigProblems(config({}, { integrationBranch: "*" }))).toEqual([
      "integrationBranch must be a literal branch name",
    ]);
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

  test("outside a data repo, without loops.json, or with a bad configuration, exits 4 and prints no rows", () => {
    const root = scratch();
    let result = run(root);
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    writeFileSync(join(root, "BOARD.md"), "# Board\n");
    result = run(root);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain("no loops.json");
    writeFileSync(join(root, "loops.json"), JSON.stringify({ owner: "x" }));
    result = run(root);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain("projects must be an object");
    writeFileSync(join(root, "loops.json"), JSON.stringify({ projects: {}, agentsDoc: { maxLines: -1 } }));
    result = run(root);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain("agentsDoc.maxLines must be a positive integer");
    writeFileSync(join(root, "loops.json"), JSON.stringify({ projects: { [calendar]: { repo: 7 } } }));
    result = run(root);
    expect(result.status).toBe(4);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`projects.${calendar}.repo must be a non-empty string`);
  });
});
