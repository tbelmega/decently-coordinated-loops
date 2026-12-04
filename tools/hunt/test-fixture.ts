// A throwaway git repository for the hunt tool tests.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

export function run(cwd: string, args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

export function fixtureRepo(): { dir: string; commit(files: Record<string, string | null>, message?: string): string } {
  const dir = mkdtempSync(join(tmpdir(), "loops-hunt-repo-"));
  run(dir, ["init", "-q", "-b", "master"]);
  run(dir, ["config", "user.email", "test@example.invalid"]);
  run(dir, ["config", "user.name", "Test"]);
  return {
    dir,
    commit(files, message = "change") {
      for (const [path, content] of Object.entries(files)) {
        if (content === null) {
          rmSync(join(dir, path));
          continue;
        }
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      run(dir, ["add", "-A"]);
      run(dir, ["commit", "-q", "-m", message]);
      return run(dir, ["rev-parse", "HEAD"]);
    },
  };
}
