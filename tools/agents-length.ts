// Length check for agent instruction files. Long `AGENTS.md` / `CLAUDE.md` files cost
// context in every session and bury the rules that matter, so this reports each registered
// project's files against a line limit (`loops.json → agentsDoc`).
//
// Each file is read from the project's remote-tracking integration ref after a fetch, never
// from the working tree: the committed file is the same on every host, and a half-finished
// local edit must not raise a warning. A project that cannot be read is reported as
// `unchecked` with its reason, never silently treated as within the limit.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { resolveAgentsDocLimit, type LoopsConfig } from "./config.ts";
import { expandHome } from "./registration.ts";

export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;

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

/** How many non-blank lines a pointer-only `CLAUDE.md` may have: an `@AGENTS.md` import
 * and a sentence for readers whose harness does not follow imports. */
const POINTER_MAX_LINES = 3;

/** True when a `CLAUDE.md` only points at `AGENTS.md`: a few non-blank lines, each an
 * `@AGENTS.md` import or a line naming `AGENTS.md`. Such a file adds no instructions of its
 * own, so it is not measured. */
export function isPointerOnly(text: string): boolean {
  const content = text.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (content.length === 0 || content.length > POINTER_MAX_LINES) return false;
  return content.every((line) => line.includes("AGENTS.md"));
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
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function measureProject(config: LoopsConfig, project: string, options: MeasureOptions): AgentsDocResult[] {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const entry = config.projects[project];
  const unchecked = (reason: string): AgentsDocResult[] => [{ kind: "unchecked", project, reason }];
  if (!entry?.repo) return unchecked("no repo configured");
  const repo = expandHome(entry.repo, options.home);
  if (!existsSync(repo)) return unchecked("missing clone");
  if (!git(repo, ["rev-parse", "--git-dir"], timeoutMs).ok) return unchecked("not a git repository");

  const branch = entry.integrationBranch ?? config.integrationBranch;
  const ref = `refs/remotes/origin/${branch}`;
  const fetch = git(repo, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:${ref}`], timeoutMs);
  if (!fetch.ok) {
    return unchecked(/couldn't find remote ref/i.test(fetch.stderr) ? "branch not found" : "fetch failed");
  }

  const tree = git(repo, ["ls-tree", "-r", "-z", "--full-tree", ref], timeoutMs);
  if (!tree.ok) return unchecked("tree unreadable");
  const limit = resolveAgentsDocLimit(config, project);
  const results: AgentsDocResult[] = [];
  const entries = tree.stdout
    .split("\0")
    .filter((record) => record !== "")
    .map((record) => {
      const tab = record.indexOf("\t");
      const [mode, type, sha] = record.slice(0, tab).split(" ");
      return { mode: mode!, type: type!, sha: sha!, path: record.slice(tab + 1) };
    })
    .filter((item) => item.type === "blob" && (INSTRUCTION_FILE_NAMES as readonly string[]).includes(posix.basename(item.path)))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const item of entries) {
    // A symlink's blob is its target path, not instructions; the file it points at is
    // measured where it lives in the tree.
    if (item.mode === "120000") continue;
    const blob = git(repo, ["cat-file", "blob", item.sha], timeoutMs);
    if (!blob.ok) return unchecked(`cannot read ${item.path}`);
    if (posix.basename(item.path) === "CLAUDE.md" && isPointerOnly(blob.stdout)) continue;
    const lines = countLines(blob.stdout);
    results.push({ kind: "file", project, path: item.path, lines, limit, over: lines > limit });
  }
  return results;
}

/** Every registered project's instruction files, in `loops.json` order. */
export function measureProjects(config: LoopsConfig, options: MeasureOptions): AgentsDocResult[] {
  return Object.keys(config.projects).flatMap((project) => measureProject(config, project, options));
}

/** One TSV row: `project path lines limit over|ok`, or `project - - - unchecked reason`. */
export function formatRow(result: AgentsDocResult): string {
  if (result.kind === "unchecked") return [result.project, "-", "-", "-", "unchecked", result.reason].join("\t");
  return [result.project, result.path, result.lines, result.limit, result.over ? "over" : "ok"].join("\t");
}

/** Two independent bits: +1 a file is over its limit, +2 a project was not checked. */
export function exitCode(results: AgentsDocResult[]): number {
  const over = results.some((result) => result.kind === "file" && result.over) ? 1 : 0;
  const unchecked = results.some((result) => result.kind === "unchecked") ? 2 : 0;
  return over + unchecked;
}
