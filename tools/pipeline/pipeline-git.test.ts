import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitContains } from "./pipeline-git.ts";

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function commit(repo: string, name: string): string {
  writeFileSync(join(repo, name), name);
  git(repo, ["add", name]);
  git(repo, ["commit", "-q", "-m", name]);
  return git(repo, ["rev-parse", "HEAD"]);
}

describe("gitContains", () => {
  test("fetches a commit the checkout does not have yet, and leaves the working tree alone", () => {
    const root = mkdtempSync(join(tmpdir(), "dcl-pipeline-git-"));
    const origin = join(root, "origin.git");
    git(root, ["init", "-q", "--bare", "-b", "main", origin]);
    const author = join(root, "author");
    git(root, ["clone", "-q", origin, author]);
    const red = commit(author, "a");
    git(author, ["push", "-q", "origin", "HEAD:main"]);
    const checkout = join(root, "checkout");
    git(root, ["clone", "-q", origin, checkout]);
    const green = commit(author, "b");
    git(author, ["push", "-q", "origin", "HEAD:main"]);

    expect(gitContains(checkout, red, green)).toBe(true);
    expect(gitContains(checkout, green, red)).toBe(false);
    expect(git(checkout, ["rev-parse", "HEAD"])).toBe(red);
    expect(gitContains(checkout, red, "f".repeat(40))).toBeNull();
    expect(gitContains(join(root, "missing"), red, green)).toBeNull();
  });
});
