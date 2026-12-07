import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimedEvent } from "./dispatch-journal.ts";

const CLI = join(import.meta.dir, "cli-dispatch-report.ts");

function dataRepo(journal?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "dcl-report-"));
  writeFileSync(join(dir, "BOARD.md"), "# Board\n");
  if (journal !== undefined) writeFileSync(join(dir, "dispatch-journal.jsonl"), journal);
  return dir;
}

function run(args: string[], cwd: string) {
  const result = spawnSync("bun", [CLI, ...args], { cwd, encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

const recent = new Date(Date.now() - 3_600_000).toISOString();
const claim = claimedEvent({ ts: recent, token: "d-00000001", slug: "a", project: "household-app", kind: "verify", worker: "worker-a", lane: "claude", executor: "t3", state: "merged" });

describe("cli-dispatch-report", () => {
  test("prints the text report for the data repo it runs in", () => {
    const result = run(["--since", "24h"], dataRepo(`${JSON.stringify(claim)}\n`));
    expect(result.code).toBe(0);
    expect(result.out).toContain("DISPATCHES PER ITEM (1)\n  a: 1 dispatch");
  });

  test("prints JSON for another data repo with --data-repo", () => {
    const repo = dataRepo(`${JSON.stringify(claim)}\n`);
    const result = run(["--since", "2d", "--json", "--data-repo", repo], tmpdir());
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).dispatches).toEqual([{ slug: "a", count: 1, repeated: false }]);
  });

  test("an absent journal is an empty report with a note", () => {
    const result = run(["--since", "24h"], dataRepo());
    expect(result.code).toBe(0);
    expect(result.err).toContain("no dispatch-journal.jsonl yet");
    expect(result.out).toContain("ADVANCED (0)");
  });

  test("refuses a journal that is a symlink, without reading its target", () => {
    const outside = join(mkdtempSync(join(tmpdir(), "dcl-outside-")), "secret");
    writeFileSync(outside, "secret-token-123\n");
    const repo = dataRepo();
    symlinkSync(outside, join(repo, "dispatch-journal.jsonl"));
    const result = run(["--since", "24h"], repo);
    expect(result.code).toBe(2);
    expect(result.err).toContain("not a regular file");
    expect(result.out + result.err).not.toContain("secret-token-123");
  });

  test("usage errors exit 2", () => {
    expect(run([], dataRepo()).code).toBe(2);
    expect(run(["--since", "3w"], dataRepo()).code).toBe(2);
    expect(run(["--since", "24h", "--until", "48h"], dataRepo()).code).toBe(2);
    expect(run(["--since", "24h"], tmpdir()).code).toBe(2);
  });
});
