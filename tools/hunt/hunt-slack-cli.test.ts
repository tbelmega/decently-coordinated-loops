import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SlackFetch } from "../notify/slack.ts";
import { runHuntSlack } from "./hunt-slack-cli.ts";

function setup(answers: unknown[], slack: boolean = true, decisionRecipients?: string[]) {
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
          ...(slack ? { slack: { channel: "C0123456", tokenFile, decisionRecipients } } : {}),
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
    expect(bodies[0]!.get("text")).toBe("🔵 FYI\nHello\n\nhunt-status: t1");
  });

  test("only questions and reminders ping the configured recipients, never text supplied by the author", async () => {
    const { run, text, bodies } = setup(Array(4).fill({ ok: true, ts: "1700000000.000100" }), true, ["U0000002", "W0000003", "U0000002"]);
    for (const kind of ["question", "reminder", "publication", "fix"]) {
      await run("post", "--text-file", text("<@U0000001>"), "--marker", `hunt-${kind}: q`,
        ...(["reminder", "fix"].includes(kind) ? ["--thread", "1700000000.000100"] : []));
    }
    expect(bodies.map(b => b.get("text"))).toEqual([
      "🟡 Decision needed <@U0000002> <@W0000003>\n&lt;@U0000001&gt;\n\nhunt-question: q",
      "🟡 Decision needed <@U0000002> <@W0000003>\n&lt;@U0000001&gt;\n\nhunt-reminder: q",
      "🔵 FYI\n&lt;@U0000001&gt;\n\nhunt-publication: q",
      "🟢 Resolved\n&lt;@U0000001&gt;\n\nhunt-fix: q",
    ]);
  });

  test("questions and reminders without recipients keep the decision label", async () => {
    for (const recipients of [undefined, []]) {
      const { run, text, bodies } = setup(Array(2).fill({ ok: true, ts: "1700000000.000100" }), true, recipients);
      for (const kind of ["question", "reminder"]) {
        await run("post", "--text-file", text("Ask"), "--marker", `hunt-${kind}: q`, ...(kind === "reminder" ? ["--thread", "1700000000.000100"] : []));
        expect(bodies.at(-1)!.get("text")).toBe(`🟡 Decision needed\nAsk\n\nhunt-${kind}: q`);
      }
    }
  });

  test("refuses a malformed recipient before sending", async () => {
    const { run, text, bodies } = setup([], true, ["U0000002><!channel"]);
    await expect(run("post", "--text-file", text("x"), "--marker", "hunt-question: q")).rejects.toThrow("Slack user ID");
    expect(bodies).toEqual([]);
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

  test("day returns the existing daily thread timestamp without posting again", async () => {
    const { run, bodies } = setup([
      me,
      { ok: true, messages: [{ ts: "1700000000.000200", user: "UBOT0001", text: "Bug hunt log - 2026-12-06\n\nhunt-day: 2026-12-06" }] },
    ]);
    expect(await run("day", "--date", "2026-12-06")).toBe("1700000000.000200");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.get("oldest")).toBe(String(Date.UTC(2026, 11, 5) / 1000));
  });

  test("day posts a new daily thread when none exists for that date", async () => {
    const { run, bodies } = setup([
      me,
      { ok: true, messages: [] },
      { ok: true, ts: "1700000000.000300" },
      me,
      { ok: true, messages: [{ ts: "1700000000.000300", user: "UBOT0001", text: "Bug hunt log - 2026-12-06\n\nhunt-day: 2026-12-06" }] },
    ]);
    expect(await run("day", "--date", "2026-12-06")).toBe("1700000000.000300");
    expect(bodies).toHaveLength(5);
    expect(bodies[2]!.get("text")).toBe("🔵 FYI\nBug hunt log - 2026-12-06\n\nhunt-day: 2026-12-06");
    expect(bodies[2]!.get("thread_ts")).toBeNull();
  });

  test("concurrent day calls converge on the oldest parent and delete the duplicate", async () => {
    const dataRepo = mkdtempSync(join(tmpdir(), "loops-hunt-slack-"));
    const tokenFile = join(dataRepo, "token");
    writeFileSync(tokenFile, "xoxb-1-secret", { mode: 0o600 });
    writeFileSync(
      join(dataRepo, "loops.json"),
      JSON.stringify({
        trackers: { board: { kind: "github-projects", workspace: "Org/app", team: "1", statusMap: { "in-progress": "In progress" } } },
        projects: { app: { repo: dataRepo, tracker: "board" } },
        hunt: { app: { lane: "hunt", issues: { github: "Org/app" }, trusted: { slack: ["U0000001"] }, slack: { channel: "C0123456", tokenFile } } },
      }),
    );
    const messages: { ts: string; user: string; text: string }[] = [];
    const deleted: string[] = [];
    let initialReads = 0;
    let releaseInitialReads!: () => void;
    const bothRead = new Promise<void>((resolve) => {
      releaseInitialReads = resolve;
    });
    let nextSeq = 1;
    const fetcher: SlackFetch = async (url, init) => {
      const method = url.replace("https://slack.com/api/", "");
      const params = new URLSearchParams(String(init.body));
      if (method === "auth.test") return Response.json(me);
      if (method === "conversations.history") {
        if (messages.length === 0) {
          initialReads++;
          if (initialReads === 2) releaseInitialReads();
          await bothRead;
        }
        return Response.json({ ok: true, messages: [...messages] });
      }
      if (method === "chat.postMessage") {
        const ts = `1700000000.00000${nextSeq++}`;
        messages.push({ ts, user: "UBOT0001", text: params.get("text") ?? "" });
        return Response.json({ ok: true, ts });
      }
      if (method === "chat.delete") {
        const ts = params.get("ts") ?? "";
        deleted.push(ts);
        return Response.json({ ok: true });
      }
      throw new Error(`unexpected ${method}`);
    };
    const invoke = async () => {
      const lines: string[] = [];
      await runHuntSlack(["day", "--date", "2026-12-06", "--project", "app", "--data-repo", dataRepo], {
        out: (line) => lines.push(line),
        home: "/nonexistent",
        fetcher,
      });
      return lines.join("\n");
    };
    const [first, second] = await Promise.all([invoke(), invoke()]);
    expect(first).toBe("1700000000.000001");
    expect(second).toBe("1700000000.000001");
    expect(deleted).toEqual(["1700000000.000002"]);
  });

  test("day still returns the winning timestamp if deleting a losing duplicate fails", async () => {
    const { run } = setup([
      me,
      { ok: true, messages: [] },
      { ok: true, ts: "1700000000.000300" },
      me,
      {
        ok: true,
        messages: [
          { ts: "1700000000.000200", user: "UBOT0001", text: "Bug hunt log - 2026-12-06\n\nhunt-day: 2026-12-06" },
          { ts: "1700000000.000300", user: "UBOT0001", text: "Bug hunt log - 2026-12-06\n\nhunt-day: 2026-12-06" },
        ],
      },
      { ok: false, error: "message_not_found" },
    ]);
    expect(await run("day", "--date", "2026-12-06")).toBe("1700000000.000200");
  });

  test("day refuses a missing or malformed date", async () => {
    const { run } = setup([]);
    await expect(run("day")).rejects.toThrow("--date is required");
    await expect(run("day", "--date", "today")).rejects.toThrow("--date");
    await expect(run("day", "--date", "2026-02-30")).rejects.toThrow("--date");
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
