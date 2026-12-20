import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimedEvent, outcomeEvent } from "./dispatch-journal.ts";
import { runTestMessage, runTickWithStatus, type StatusDeps } from "./dispatch-slack-run.ts";

const made: string[] = [];
afterAll(() => made.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function temp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), name));
  made.push(dir);
  return dir;
}

function git(root: string, ...args: string[]): void {
  const result = spawnSync("git", ["-C", root, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

const COMMIT = "git add . && git -c user.name=a -c user.email=a@example.com commit -qm x && git push -q";

function setup(script: string, slack: unknown = {}, answer: () => Promise<Response> = async () => new Response(JSON.stringify({ ok: true, ts: "1700000000.000100" }))) {
  const root = temp("dcl-dispatch-slack-");
  const tokenFile = join(root, ".git-token");
  writeFileSync(tokenFile, "xoxb-1-secret", { mode: 0o600 });
  const block = slack === null ? {} : { slack: { user: "U0000001", tokenFile, ...(slack as object) } };
  writeFileSync(join(root, "loops.json"), JSON.stringify({ dispatch: block }));
  mkdirSync(join(root, "items"));
  writeFileSync(join(root, "items/a.md"), "---\ntitle: Item A\nproject: app\nstate: merged\nnext-actor: agent\n---\n");
  git(root, "init", "-q");
  git(root, "add", "loops.json", "items");
  git(root, "commit", "-qm", "Board");
  const origin = temp("dcl-origin-");
  git(origin, "init", "-q", "--bare");
  git(root, "remote", "add", "origin", origin);
  git(root, "push", "-q", "-u", "origin", "HEAD");
  const sent: URLSearchParams[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const deps: StatusDeps = {
    root,
    home: "/nonexistent",
    command: ["bash", "-c", script],
    timeoutMs: 10_000,
    killAfterMs: 500,
    out: (text) => void out.push(text),
    err: (text) => void err.push(text),
    fetcher: async (_url, init) => {
      sent.push(new URLSearchParams(String(init.body)));
      return answer();
    },
  };
  return { root, deps, sent, out: () => out.join(""), err: () => err.join("") };
}

describe("runTickWithStatus", () => {
  test("passes the tick's output through, sends the status and returns its exit code", async () => {
    const run = setup("echo DISPATCHED=3 STARTED_THIS_TICK=0");
    expect(await runTickWithStatus(run.deps)).toBe(0);
    expect(run.out()).toContain("DISPATCHED=3 STARTED_THIS_TICK=0\n");
    expect(run.sent[0]!.get("channel")).toBe("U0000001");
    expect(run.sent[0]!.get("text")).toContain("Nothing changed, 3 jobs running.");
  });

  test("reads the journal and titles as the tick committed them", async () => {
    const run = setup('"$BUN" tick.js && git add dispatch-journal.jsonl && git -c user.name=a -c user.email=a@example.com commit -qm x && git push -q && echo STARTED a worker=worker-a thread=t lane=claude');
    const event = claimedEvent({ ts: "TIME", token: "d-00000001", slug: "a", project: "app", kind: "verify", worker: "worker-a", lane: "claude", executor: "t3", state: "merged" });
    const line = JSON.stringify(`${JSON.stringify(event)}\n`);
    writeFileSync(join(run.root, "tick.js"), `require("fs").writeFileSync("dispatch-journal.jsonl", ${line}.replace("TIME", new Date().toISOString()));`);
    run.deps.command = ["env", `BUN=${process.execPath}`, ...run.deps.command];
    expect(await runTickWithStatus(run.deps)).toBe(0);
    expect(run.sent[0]!.get("text")).toContain("• Item A (verify on worker-a)");
  });

  test.each(["link", "file"])("a committed journal and item %s: only a regular file is read", async (how) => {
    const run = setup("true");
    const outside = temp("dcl-outside-");
    // Any instant of the run: one line per millisecond of the seconds it may start in.
    const base = Date.now();
    const lines = Array.from({ length: 5000 }, (_, n) =>
      JSON.stringify(outcomeEvent({ ts: new Date(base + n).toISOString(), token: `d-${n.toString(16).padStart(8, "0")}`, slug: "b", result: "advanced", stateBefore: "merged", stateAfter: "tested" })),
    );
    const put = (path: string, text: string) => {
      if (how === "file") return writeFileSync(join(run.root, path), text);
      const target = join(outside, path.replaceAll("/", "-"));
      writeFileSync(target, text);
      symlinkSync(target, join(run.root, path));
    };
    put("dispatch-journal.jsonl", `${lines.join("\n")}\n`);
    put("items/b.md", "---\ntitle: Private title\nproject: app\nstate: merged\nnext-actor: agent\n---\n");
    git(run.root, "add", "dispatch-journal.jsonl", "items");
    git(run.root, "commit", "-qm", "Add");
    git(run.root, "push", "-q");
    await runTickWithStatus(run.deps);
    expect(run.sent[0]!.get("text")!.includes("Private title")).toBe(how === "file");
  });

  test("a symlinked item's title is not read", async () => {
    const run = setup(`echo 'UNREACHABLE b worker=w: gone'`);
    const target = join(temp("dcl-outside-"), "b.md");
    writeFileSync(target, "---\ntitle: Private title\n---\n");
    symlinkSync(target, join(run.root, "items/b.md"));
    git(run.root, "add", "items");
    git(run.root, "commit", "-qm", "Link");
    git(run.root, "push", "-q");
    await runTickWithStatus(run.deps);
    expect(run.sent[0]!.get("text")).toContain("• b: worker=w: gone");
  });

  test("credentials reach neither the log nor the message, however the output is split", async () => {
    const run = setup("printf 'ERROR=push to https://me:sec'; sleep 0.1; echo 'ret@example.com/x?token=hidden failed'; printf 'error: xoxb-' >&2; sleep 0.1; echo '9-hidden' >&2; printf 'WARN https://u:secret@h/ no newline'; exit 1");
    await runTickWithStatus(run.deps);
    for (const sink of [run.out(), run.err(), run.sent[0]!.get("text")!]) expect(sink).not.toMatch(/sec|secret|hidden/);
    expect(run.out()).toContain("ERROR=push to https://*** failed\n");
    expect(run.err()).toContain("error: ***\n");
    expect(run.sent[0]!.get("text")).toContain("push to https://*** failed");
  });

  test("an unpublished edit of the checkout cannot redirect the report", async () => {
    const run = setup("true");
    const config = JSON.stringify({ dispatch: { slack: { user: "U9999999", tokenFile: join(run.root, ".git-token") } } });
    writeFileSync(join(run.root, "loops.json"), config);
    await runTickWithStatus(run.deps);
    await runTestMessage(run.deps);
    expect(run.sent.map((body) => body.get("channel"))).toEqual(["U0000001", "U0000001"]);
  });

  test("nor can an unpublished commit", async () => {
    const run = setup("true");
    writeFileSync(join(run.root, "loops.json"), JSON.stringify({ dispatch: { slack: { user: "U9999999", tokenFile: join(run.root, ".git-token") } } }));
    git(run.root, "commit", "-qam", "Local");
    await runTickWithStatus(run.deps);
    expect(run.sent[0]!.get("channel")).toBe("U0000001");
  });

  test.each(["branch --unset-upstream", "checkout -q --detach"])("without a published board (%s) nothing is sent, and the tick still runs", async (how) => {
    const run = setup("echo ran; exit 3");
    git(run.root, ...how.split(" "));
    expect(await runTickWithStatus(run.deps)).toBe(3);
    expect(await runTestMessage(run.deps)).toBe(1);
    expect(run.out()).toContain("ran\n");
    expect(run.err()).toContain("WARN slack: loops.json: ");
    expect(run.sent).toEqual([]);
  });

  test("an overlong line is dropped whole", async () => {
    const run = setup(`head -c 99990 /dev/zero | tr '\\0' x; printf ' https://me:sec'; sleep 0.1; printf 'ret@h/x'; sleep 0.1; printf '\\nnext\\n'; exit 1`);
    await runTickWithStatus(run.deps);
    expect(run.out()).toBe("[a line too long to show]\nnext\n");
  });

  test("a cancelled tick leaves no process behind", async () => {
    const run = setup(`(trap '' TERM; sleep 3; touch survived) & trap 'exit 5' TERM; sleep 0.3; kill -TERM ${process.pid}; wait`);
    run.deps.killAfterMs = 60_000;
    expect(await runTickWithStatus(run.deps)).toBe(5);
    await Bun.sleep(2500);
    expect(existsSync(join(run.root, "survived"))).toBe(false);
  });

  test("a pause the tick published shows in the heading, also when it failed", async () => {
    const run = setup(`echo '{"paused": true, "pausedProjects": [], "note": ""}' > dispatch-control.json; ${COMMIT}; exit 1`);
    expect(await runTickWithStatus(run.deps)).toBe(1);
    expect(run.sent[0]!.get("text")).toContain("(paused)*");
  });

  test.each([1, 2, 7])("keeps exit code %i and reports the failure", async (code) => {
    const run = setup(`echo ERROR=broken; exit ${code}`);
    expect(await runTickWithStatus(run.deps)).toBe(code);
    expect(run.sent[0]!.get("text")).toContain(`*Run failed* (exit code ${code})`);
  });

  test("reports an error the tick printed to stderr", async () => {
    const run = setup("echo 'error: boom' >&2; exit 1");
    expect(await runTickWithStatus(run.deps)).toBe(1);
    expect(run.sent[0]!.get("text")).toContain("• error: boom");
  });

  test("a Slack failure only warns, without the token", async () => {
    const refused = setup("true", {}, async () => new Response(JSON.stringify({ ok: false, error: "messages_tab_disabled" })));
    expect(await runTickWithStatus(refused.deps)).toBe(0);
    expect(refused.err()).toContain("WARN slack: Slack chat.postMessage: messages_tab_disabled\n");
    const thrown = setup("exit 3", {}, async () => {
      throw new Error("xoxb-1-secret unreachable");
    });
    expect(await runTickWithStatus(thrown.deps)).toBe(3);
    expect(thrown.err()).toContain("WARN slack");
    expect(thrown.err()).not.toContain("xoxb-1-secret");
  });

  test("stops a tick that runs too long, with its children, and reports it", async () => {
    const run = setup("trap '' TERM; (trap '' TERM; sleep 1.5; touch survived) & wait; sleep 30");
    const started = Date.now();
    expect(await runTickWithStatus({ ...run.deps, timeoutMs: 300, killAfterMs: 200 })).toBe(1);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(run.sent[0]!.get("text")).toContain("*Run failed* (stopped after");
    await Bun.sleep(1800);
    expect(existsSync(join(run.root, "survived"))).toBe(false);
  });

  test("a process the tick leaves behind with its output open does not hold up the report", async () => {
    const run = setup("sleep 8 & exit 0");
    const started = Date.now();
    expect(await runTickWithStatus(run.deps)).toBe(0);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(run.sent).toHaveLength(1);
  });

  test("without a slack block it only runs the tick", async () => {
    const run = setup("exit 4", null);
    expect(await runTickWithStatus(run.deps)).toBe(4);
    expect(run.sent).toEqual([]);
    expect(run.out()).toBe("");
  });

  test("a bad slack block is reported and the tick still runs", async () => {
    const run = setup("echo ran", { user: "C0000001" });
    expect(await runTickWithStatus(run.deps)).toBe(0);
    expect(run.out()).toContain("ran\n");
    expect(run.err()).toContain("WARN slack: dispatch.slack.user");
    expect(run.sent).toEqual([]);
  });

  test("uses the configuration the tick pulled, and the earlier one if that is unreadable", async () => {
    const removed = setup(`echo '{}' > loops.json; ${COMMIT}`);
    await runTickWithStatus(removed.deps);
    expect(removed.sent).toEqual([]);
    const invalid = setup(`sed -i.bak s/U0000001/C0000001/ loops.json; ${COMMIT}`);
    await runTickWithStatus(invalid.deps);
    expect(invalid.sent).toEqual([]);
    expect(invalid.err()).toContain("WARN slack: dispatch.slack.user");
    const broken = setup(`echo '{' > loops.json; ${COMMIT}; echo ERROR=loops.json; exit 1`);
    expect(await runTickWithStatus(broken.deps)).toBe(1);
    expect(broken.sent).toHaveLength(1);
  });

  test("a tick that cannot be started is a failed run", async () => {
    const run = setup("true");
    expect(await runTickWithStatus({ ...run.deps, command: ["/nonexistent/tick"] })).toBe(1);
    expect(run.sent[0]!.get("text")).toContain("*Run failed*");
  });
});

describe("runTestMessage", () => {
  test("sends one message and fails loudly when Slack refuses it", async () => {
    const good = setup("true");
    expect(await runTestMessage(good.deps)).toBe(0);
    expect(good.sent).toHaveLength(1);
    expect(good.sent[0]!.get("text")).toStartWith("🔵 FYI\n");
    const bad = setup("true", {}, async () => new Response(JSON.stringify({ ok: false, error: "nope" })));
    expect(await runTestMessage(bad.deps)).toBe(1);
    expect(await runTestMessage(setup("true", null).deps)).toBe(1);
  });
});
