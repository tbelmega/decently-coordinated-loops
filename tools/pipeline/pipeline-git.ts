// Ancestry between two commits in a project's checkout on the control host, for the pipeline
// watch's drop rule. A commit the checkout lacks is fetched from `origin` once (remote-tracking
// refs only: the working tree, index and branches stay as they are). Anything unsettled is
// null, and the watch then drops nothing.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

function run(repo: string, args: string[], timeoutMs: number): number | null {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: timeoutMs });
  return result.error ? null : result.status;
}

/** Whether `ancestor` is contained in `descendant`; null when that cannot be told. */
export function gitContains(repo: string, ancestor: string, descendant: string): boolean | null {
  if (!existsSync(repo)) return null;
  const ask = () => run(repo, ["merge-base", "--is-ancestor", ancestor, descendant], 30_000);
  let status = ask();
  if (status !== 0 && status !== 1) {
    // Usually a commit pushed since the checkout last fetched.
    if (run(repo, ["fetch", "--quiet", "origin"], 120_000) !== 0) return null;
    status = ask();
  }
  return status === 0 ? true : status === 1 ? false : null;
}
