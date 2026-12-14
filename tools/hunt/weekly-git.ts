// A date is verified integration, null means no fix found, undefined means unknown.
import { spawnSync } from "node:child_process";

export type FixLookup = (issue?: number, head?: string) => string | null | undefined;

export function remoteFixes(repo: string | undefined, branch: string): FixLookup {
  const unknown = () => undefined;
  if (!repo) return unknown;
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8", timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const ref = "refs/remotes/origin/" + branch;
  if (git("check-ref-format", "refs/heads/" + branch).status !== 0 ||
      git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", "+refs/heads/" + branch + ":" + ref).status !== 0) return unknown;
  const tip = git("rev-parse", "--verify", ref);
  if (tip.status !== 0 || git("rev-parse", "--is-shallow-repository").stdout?.trim() !== "false") return unknown;
  const commit = tip.stdout.trim();
  return (issue, head) => {
    let sha: string | undefined;
    if (head) {
      if (!/^[a-f0-9]{7,40}$/.test(head)) return undefined;
      const check = git("merge-base", "--is-ancestor", head, commit);
      if (check.status === 0) sha = head;
      else if (check.status !== 1 && !issue) return undefined;
    }
    if (!sha && issue) {
      // Only a dedicated ticket trailer qualifies. Mentions, reverts and multiple
      // candidate commits need human interpretation.
      const log = git("log", "--format=%H %s", "--extended-regexp", "--grep=#" + issue + "([^0-9]|$)", commit);
      if (log.status !== 0) return undefined;
      const rows = log.stdout.trim().split("\n").filter(Boolean);
      if (rows.length) {
        if (rows.length !== 1 || !rows[0].endsWith("[#" + issue + "]") || /^(?:\w+ )?(?:revert|merge)\b/i.test(rows[0])) return undefined;
        sha = rows[0].split(" ")[0];
      }
    }
    if (!sha) return null;
    // On a non-linear integration branch, use the first merge containing the fix.
    const path = git("log", "--first-parent", "--ancestry-path", "--format=%H", sha + ".." + commit);
    if (path.status !== 0) return undefined;
    const next = path.stdout.trim().split("\n").at(-1);
    if (next) {
      const parent = git("rev-parse", next + "^1");
      if (parent.status !== 0) return undefined;
      if (!parent.stdout.trim().startsWith(sha)) sha = next;
    }
    const date = git("show", "-s", "--format=%cI", sha);
    if (date.status !== 0 || !Number.isFinite(Date.parse(date.stdout.trim()))) return undefined;
    return new Date(date.stdout.trim()).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
  };
}
