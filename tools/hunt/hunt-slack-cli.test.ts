import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlackFetch } from "../notify/slack.ts";
import { runHuntSlack } from "./hunt-slack-cli.ts";

function setup(answers: unknown[], slack: boolean = true) {
  const dataRepo = mkdtempSync(join(tmpdir(), "loops-hunt-slack-"));
  const tokenFile = join(dataRepo, "token");
  writeFileSync(tokenFile, "xoxb-1-secret", { mode: 0o600 });
  writeFileSync(
    join(dataRepo, "loops.json"),
    JSON.stringify({
      trackers: { board: { kind: "github-projects", workspace: "Org/app", team: "1", statusMap: { "in-progress": "In progress" } } },
      projects: { app: { repo: dataRepo, tracker: "board" } },
      hunt: {
        app: {
          lane: "hunt",
          issues: { github: "Org/app" },
          trusted: { slack: ["U0000001"] },
          ...(slack ? { slack: { channel: "C0123456", tokenFile } } : {}),
        },
      },
    }),
  );
  const out: string[] = [];
  const bodies: URLSearchParams[] = [];
  const fetcher: SlackFetch = async (_url, init) => {
    bodies.push(new URLSearchParams(String(init.body)));
    if (answers.length === 0) throw new Error("unexpected call");
    return new Response(JSON.stringify(answers.shift()));
  };
  const run = async (...args: string[]) => {
    await runHuntSlack([...args, "--project", "app", "--data-repo", dataRepo], { out: (line) => out.push(line), home: "/nonexistent", fetcher });
    return out.join("\n");
  };
  const text = (content: string) => {
    const path = join(dataRepo, "text.md");
    writeFileSync(path, content);
    return path;
  };
  return { run, text, bodies };
}

const me = { ok: true, user_id: "UBOT0001" };

describe("cli-hunt-slack", () => {
  test("post sends the file's text with the marker as its last line and prints the timestamp", async () => {
    const { run, text, bodies } = setup([{ ok: true, ts: "1700000000.000100" }]);
    expect(await run("post", "--text-file", text("Hello\n\n"), "--marker", "hunt-status: t1")).toBe("1700000000.000100");
    expect(bodies[0]!.get("text")).toBe("Hello\n\nhunt-status: t1");
  });

  test("post refuses a marker that could not be found again", async () => {
    const { run, text } = setup([]);
    await expect(run("post", "--text-file", text("x"), "--marker", "a\nb")).rejects.toThrow("--marker");
  });

  test("post refuses a thread that is not a timestamp instead of posting to the channel", async () => {
    const { run, text, bodies } = setup([]);
    await expect(run("post", "--text-file", text("x"), "--marker", "hunt-fix: a", "--thread", "posting")).rejects.toThrow("not a Slack timestamp");
    await expect(run("post", "--text-file", text("x"), "--marker", "hunt-fix: a", "--thread", "")).rejects.toThrow("not a Slack timestamp");
    expect(bodies).toEqual([]);
  });

  test("read prints replies as JSON with trust from the configuration", async () => {
    const { run } = setup([me, { ok: true, messages: [{ ts: "1700000002.000000", user: "U0000001", text: "bug" }] }]);
    expect(JSON.parse(await run("read", "--thread", "1700000000.000100"))).toEqual([
      { ts: "1700000002.000000", user: "U0000001", trusted: true, text: "bug" },
    ]);
  });

  test("find prints the timestamp or none, searching from the given day on", async () => {
    const { run, bodies } = setup([me, { ok: true, messages: [] }]);
    expect(await run("find", "--marker", "hunt-status: t1", "--since", "2026-12-06")).toBe("none");
    // One day earlier than --since, so a post just before midnight in another zone is found.
    expect(bodies[1]!.get("oldest")).toBe(String(Date.UTC(2026, 11, 5) / 1000));
  });

  test("find refuses a malformed day", async () => {
    const { run } = setup([]);
    await expect(run("find", "--marker", "hunt-status: t1", "--since", "yesterday")).rejects.toThrow("--since");
    await expect(run("find", "--marker", "hunt-status: t1", "--since", "2026-02-30")).rejects.toThrow("--since");
  });

  test("every command refuses a project without a slack block", async () => {
    const { run } = setup([], false);
    await expect(run("check")).rejects.toThrow("hunt.app has no slack block");
  });

  test("rejects unknown commands and flags", async () => {
    const { run } = setup([]);
    await expect(run("upload")).rejects.toThrow("usage:");
    await expect(run("check", "--force", "x")).rejects.toThrow("usage:");
  });
});
