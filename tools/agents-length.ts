// Length check for agent instruction files. Long `AGENTS.md` / `CLAUDE.md` files cost
// context in every session and bury the rules that matter, so this reports each registered
// project's files against a line limit (`loops.json → agentsDoc`).
//
// Invariants:
// 1. Content comes from the project's remote-tracking integration ref after a fetch, never
//    from the working tree: the committed file is the same on every host, and a
//    half-finished local edit must not raise a warning.
// 2. Every committed path named `AGENTS.md` or `CLAUDE.md` yields a row, except exactly two
//    aliases of `AGENTS.md`: a `CLAUDE.md` symlink that resolves to an `AGENTS.md`, and a
//    pointer-only `CLAUDE.md` (`isPointerOnly`). Any other symlink is resolved inside the
//    fetched tree (through symlinked directories too) and measured under its own path.
// 3. Whatever cannot be read or resolved makes the project `unchecked` with a reason, never
//    silently within the limit and never a row for some other repository: the configured
//    path must itself be the checkout (or bare repository) root.
// 4. Reasons are locale-independent: git runs under `LC_ALL=C`.
// 5. Rows are one TSV line each: path and reason fields are escaped, so a committed path
//    containing a tab or newline cannot shift columns or forge a record.
// 6. Side effects are limited to the one remote-tracking ref each fetch updates: no tags,
//    no pruning (of branches or tags, whatever the clone's config says), no FETCH_HEAD, no
//    configured ref mapping, no submodule recursion, no automatic maintenance, no prompts.
// 7. One file that cannot be resolved or read never hides the project's other rows: it adds
//    an `unchecked` row of its own beside them.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import { resolveAgentsDocLimit, type LoopsConfig } from "./config.ts";
import { expandHome } from "./registration.ts";

export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;

/** How many symlink hops are followed before the link is reported unresolvable. */
const MAX_SYMLINK_HOPS = 8;

export type AgentsDocResult =
  | { kind: "file"; project: string; path: string; lines: number; limit: number; over: boolean }
  | { kind: "unchecked"; project: string; reason: string };

export interface MeasureOptions {
  /** What `~` in a project's `repo` expands to. */
  home: string;
  /** Per-git-call timeout in milliseconds (the fetch is the only network call). */
  timeoutMs?: number;
}

/** Lines as `wc -l` counts them, plus a last line without a trailing newline. */
export function countLines(text: string): number {
  if (text === "") return 0;
  const newlines = text.split("\n").length - 1;
  return text.endsWith("\n") ? newlines : newlines + 1;
}

const IMPORT_LINE = /^@(\.\/)?AGENTS\.md$/;
/** "See AGENTS.md.", "Read [AGENTS.md](AGENTS.md) for the agent guide to this repo." The
 * only clause allowed after the reference is a fixed phrase naming the guide, so a sentence
 * that carries any instruction of its own does not match and the file is measured. */
const REFERENCE_LINE = new RegExp(
  "^(see|read|follow) (`?AGENTS\\.md`?|\\[`?AGENTS\\.md`?\\]\\((\\./)?AGENTS\\.md\\))" +
    "( for (the )?(agent|agents'?|project) (guide|instructions)( (to|for|in|of) this (repo|repository|project))?)?\\.?$",
  "i",
);

/** True when a `CLAUDE.md` only points at `AGENTS.md`: every non-blank line is an
 * `@AGENTS.md` import or a bare reference sentence. Such a file adds no instructions of
 * its own, so it is not measured. Anything else, however short, is measured. */
export function isPointerOnly(text: string): boolean {
  const content = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (content.length === 0) return false;
  return content.every((line) => IMPORT_LINE.test(line) || REFERENCE_LINE.test(line));
}

/** A branch name usable as a literal refspec: no wildcard or other refname metacharacter. */
export function isLiteralBranchName(name: unknown): name is string {
  if (typeof name !== "string" || name === "") return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  return !name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"));
}

/** The raw `loops.json` must declare its registry: the shared loader turns a missing,
 * null or mistyped `projects` field into an empty registry, which would scan nothing and
 * report it clean. An explicitly empty object is a valid (empty) registry. */
export function rawRegistryProblem(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "loops.json must be a JSON object";
  const projects = (raw as { projects?: unknown }).projects;
  if (typeof projects !== "object" || projects === null || Array.isArray(projects)) {
    return "projects must be an object of registered projects";
  }
  return undefined;
}

/** What the scan needs from `loops.json` that the shared loader does not validate. An
 * empty list means it can run; anything else is a configuration error, not a finding. */
export function scanConfigProblems(config: LoopsConfig): string[] {
  const problems: string[] = [];
  if (typeof config.projects !== "object" || config.projects === null || Array.isArray(config.projects)) {
    return ["projects must be an object of registered projects"];
  }
  if (!isLiteralBranchName(config.integrationBranch)) problems.push("integrationBranch must be a literal branch name");
  for (const [name, project] of Object.entries(config.projects)) {
    if (typeof project !== "object" || project === null) {
      problems.push(`projects.${name} must be an object`);
      continue;
    }
    if (project.repo !== undefined && (typeof project.repo !== "string" || project.repo.trim() === "")) {
      problems.push(`projects.${name}.repo must be a non-empty string`);
    }
    if (project.integrationBranch !== undefined && !isLiteralBranchName(project.integrationBranch)) {
      problems.push(`projects.${name}.integrationBranch must be a literal branch name`);
    }
  }
  return problems;
}

interface Git {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function git(repo: string, args: string[], timeoutMs: number): Git {
  const result = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "C" },
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** The configured path is a repository root: a working tree's top level, a linked
 * worktree's, or a bare repository itself. A plain directory inside some other checkout is
 * not, even though git would happily discover the ancestor from it. */
function isRepositoryRoot(repo: string, timeoutMs: number): boolean {
  const bare = git(repo, ["rev-parse", "--is-bare-repository"], timeoutMs);
  if (!bare.ok) return false;
  if (bare.stdout.trim() === "true") {
    const gitDir = git(repo, ["rev-parse", "--absolute-git-dir"], timeoutMs);
    return gitDir.ok && samePath(gitDir.stdout.trim(), repo);
  }
  const top = git(repo, ["rev-parse", "--show-toplevel"], timeoutMs);
  return top.ok && samePath(top.stdout.trim(), repo);
}

interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  path: string;
}

function parseTree(stdout: string): Map<string, TreeEntry> {
  const entries = new Map<string, TreeEntry>();
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    const [mode, type, sha] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    entries.set(path, { mode: mode!, type: type!, sha: sha!, path });
  }
  return entries;
}

function measureProject(config: LoopsConfig, project: string, options: MeasureOptions): AgentsDocResult[] {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const entry = config.projects[project];
  const unchecked = (reason: string): AgentsDocResult[] => [{ kind: "unchecked", project, reason }];
  if (!entry?.repo) return unchecked("no repo configured");
  const repo = expandHome(entry.repo, options.home);
  if (!existsSync(repo)) return unchecked("missing clone");
  if (!isRepositoryRoot(repo, timeoutMs)) return unchecked("not a git repository root");

  const branch = entry.integrationBranch ?? config.integrationBranch;
  const ref = `refs/remotes/origin/${branch}`;
  const fetch = git(
    repo,
    [
      "-c", "fetch.prune=false",
      "-c", "fetch.pruneTags=false",
      "-c", "remote.origin.prune=false",
      "-c", "remote.origin.pruneTags=false",
      "-c", "maintenance.auto=false",
      "-c", "gc.auto=0",
      "fetch", "--quiet", "--no-tags", "--no-prune", "--no-write-fetch-head", "--refmap=",
      "--no-recurse-submodules", "--no-auto-maintenance", "--no-auto-gc",
      "origin", `+refs/heads/${branch}:${ref}`,
    ],
    timeoutMs,
  );
  if (!fetch.ok) {
    return unchecked(/couldn't find remote ref/i.test(fetch.stderr) ? "branch not found" : "fetch failed");
  }

  const tree = git(repo, ["ls-tree", "-r", "-z", "--full-tree", ref], timeoutMs);
  if (!tree.ok) return unchecked("tree unreadable");
  const entries = parseTree(tree.stdout);
  const read = (sha: string): string | undefined => {
    const blob = git(repo, ["cat-file", "blob", sha], timeoutMs);
    return blob.ok ? blob.stdout : undefined;
  };

  /** Resolves `path` inside the tree to a regular blob, following symlinks in the last
   * component and in any directory component. Returns every path visited (the start first,
   * the blob last); undefined when a link leaves the tree, dangles, or loops. */
  const resolve = (start: string): { paths: string[]; blob: TreeEntry } | undefined => {
    const paths = [start];
    let path = start;
    const follow = (link: TreeEntry, rest: string[]): string | undefined => {
      const target = read(link.sha);
      if (target === undefined || target.startsWith("/")) return undefined;
      const joined = posix.normalize(posix.join(posix.dirname(link.path), target, ...rest));
      return joined === ".." || joined.startsWith("../") ? undefined : joined;
    };
    for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
      const parts = path.split("/");
      let redirected: string | undefined;
      for (let i = 1; i < parts.length; i += 1) {
        const prefix = entries.get(parts.slice(0, i).join("/"));
        if (prefix?.mode === "120000") {
          redirected = follow(prefix, parts.slice(i));
          if (redirected === undefined) return undefined;
          break;
        }
      }
      if (redirected === undefined) {
        const entry = entries.get(path);
        if (!entry || entry.type !== "blob") return undefined;
        if (entry.mode !== "120000") return { paths, blob: entry };
        redirected = follow(entry, []);
        if (redirected === undefined) return undefined;
      }
      path = redirected;
      paths.push(path);
    }
    return undefined;
  };

  const limit = resolveAgentsDocLimit(config, project);
  const instructionPaths = [...entries.values()]
    .filter((item) => item.type === "blob" && (INSTRUCTION_FILE_NAMES as readonly string[]).includes(posix.basename(item.path)))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const results: AgentsDocResult[] = [];
  const failures: AgentsDocResult[] = [];
  for (const item of instructionPaths) {
    const isClaude = posix.basename(item.path) === "CLAUDE.md";
    const resolved = resolve(item.path);
    if (!resolved) {
      failures.push({ kind: "unchecked", project, reason: `cannot resolve ${item.path}` });
      continue;
    }
    // An alias: the link reaches an AGENTS.md, which gets its own row where it is committed.
    if (isClaude && resolved.paths.slice(1).some((hop) => posix.basename(hop) === "AGENTS.md")) continue;
    const text = read(resolved.blob.sha);
    if (text === undefined) {
      failures.push({ kind: "unchecked", project, reason: `cannot read ${item.path}` });
      continue;
    }
    if (isClaude && isPointerOnly(text)) continue;
    const lines = countLines(text);
    results.push({ kind: "file", project, path: item.path, lines, limit, over: lines > limit });
  }
  return [...results, ...failures];
}

/** Every registered project's instruction files, in `loops.json` order. Call only after
 * `scanConfigProblems` came back empty. */
export function measureProjects(config: LoopsConfig, options: MeasureOptions): AgentsDocResult[] {
  return Object.keys(config.projects).flatMap((project) => measureProject(config, project, options));
}

/** Backslash escapes for the characters that would break a TSV record. */
export function escapeField(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
}

/** One TSV row: `project path lines limit over|ok`, or `project - - - unchecked reason`. */
export function formatRow(result: AgentsDocResult): string {
  const project = escapeField(result.project);
  if (result.kind === "unchecked") return [project, "-", "-", "-", "unchecked", escapeField(result.reason)].join("\t");
  return [project, escapeField(result.path), result.lines, result.limit, result.over ? "over" : "ok"].join("\t");
}

/** Two independent bits: +1 a file is over its limit, +2 a project was not checked. */
export function exitCode(results: AgentsDocResult[]): number {
  const over = results.some((result) => result.kind === "file" && result.over) ? 1 : 0;
  const unchecked = results.some((result) => result.kind === "unchecked") ? 2 : 0;
  return over + unchecked;
}
