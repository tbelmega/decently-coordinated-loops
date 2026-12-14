// A date is verified integration, null means no fix found, undefined means unknown.
import { spawnSync } from "node:child_process";

export type FixLookup = (issue?: number, head?: string) => string | null | undefined;

export function remoteFixes(repo: string | undefined, branch: string): FixLookup {
  const unknown = () => undefined;
  if (!repo) return unknown;
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const ref = "refs/remotes/origin/" + branch;
  if (git("check-ref-format", "refs/heads/" + branch).status !== 0 ||
      git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", "+refs/heads/" + branch + ":" + ref).status !== 0) return unknown;
  const tip = git("rev-parse", "--verify", ref);
  if (tip.status !== 0 || git("rev-parse", "--is-shallow-repository").stdout?.trim() !== "false") return unknown;
  const commit = tip.stdout.trim();
  let mainline: string[] | undefined;
  let reverts: string[] | undefined;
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
    if (!reverts) {
      const history = git("log", "--format=%B", "--grep=This reverts commit", commit);
      if (history.status !== 0) return undefined;
      reverts = [...history.stdout.matchAll(/This reverts commit ([a-f0-9]{7,40})/g)].map(match => match[1]);
    }
    const reverted = (id: string) => reverts!.some(other => id.startsWith(other) || other.startsWith(id));
    if (reverted(sha)) return undefined;
    // Containment is monotone on the first-parent chain. A fix can be
    // arbitrarily far behind the tip of a merged side branch.
    if (!mainline) {
      const log = git("rev-list", "--first-parent", "--reverse", commit);
      if (log.status !== 0) return undefined;
      mainline = log.stdout.trim().split("\n");
    }
    let low = 0, high = mainline.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const check = git("merge-base", "--is-ancestor", sha, mainline[middle]);
      if (check.status === 0) high = middle;
      else if (check.status === 1) low = middle + 1;
      else return undefined;
    }
    sha = mainline[low];
    if (reverted(sha)) return undefined;
    const date = git("show", "-s", "--format=%cI", sha);
    if (date.status !== 0 || !Number.isFinite(Date.parse(date.stdout.trim()))) return undefined;
    return new Date(date.stdout.trim()).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
  };
}
