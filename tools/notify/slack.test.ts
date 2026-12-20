import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSlackToken, SlackClient, type SlackFetch } from "./slack.ts";

const TOKEN = "xoxb-1-secret";
const CHANNEL = "C0123456";

interface Call {
  method: string;
  params: Record<string, string>;
  init: RequestInit;
}

/** A client whose Slack answers with `answers` in order, recording each call. */
function client(answers: (unknown | Response | Error)[], trusted: string[] = []) {
  const calls: Call[] = [];
  const fetcher: SlackFetch = async (url, init) => {
    calls.push({ method: url.replace("https://slack.com/api/", ""), params: Object.fromEntries(new URLSearchParams(String(init.body))), init });
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`unexpected call to ${url}`);
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer));
  };
  return { slack: new SlackClient({ token: TOKEN, channel: CHANNEL, trusted }, fetcher), calls };
}

const me = { ok: true, user_id: "UBOT0001" };

describe("post", () => {
  test("posts to the channel without unfurling and returns the timestamp", async () => {
    const { slack, calls } = client([{ ok: true, ts: "1700000000.000100" }]);
    expect(await slack.post("Hello")).toBe("1700000000.000100");
    expect(calls[0]!.method).toBe("chat.postMessage");
    expect(calls[0]!.params).toEqual({ channel: CHANNEL, text: "Hello", unfurl_links: "false", unfurl_media: "false" });
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.init.redirect).toBe("error");
  });

  test("decision mentions are unique, validated and counted with escaped text", async () => {
    const { slack, calls } = client(Array(2).fill({ ok: true, ts: "1700000000.000100" }));
    await slack.post("Ask", undefined, false, []);
    await slack.post("Ask", undefined, false, ["U0000002", "U0000002"]);
    expect(calls.map(c => c.params.text)).toEqual(["🟡 Decision needed\nAsk", "🟡 Decision needed <@U0000002>\nAsk"]);
    await expect(slack.post("Ask", undefined, false, [TOKEN])).rejects.toThrow(/^Invalid Slack user ID$/);
    await expect(slack.post("&".repeat(799), undefined, false, [])).rejects.toThrow("message limit");
    expect(calls).toHaveLength(2);
  });

  test("replies in a thread", async () => {
    const { slack, calls } = client([{ ok: true, ts: "1700000001.000100" }]);
    await slack.post("Fixed", "1700000000.000100");
    expect(calls[0]!.params.thread_ts).toBe("1700000000.000100");
  });

  test("a thread reply can also be shown in the channel", async () => {
    const { slack, calls } = client([{ ok: true, ts: "1700000001.000100" }, { ok: true, ts: "1700000001.000200" }]);
    await slack.post("Handed off", "1700000000.000100", true);
    expect(calls[0]!.params.reply_broadcast).toBe("true");
    await slack.post("Plain", "1700000000.000100");
    expect(calls[1]!.params.reply_broadcast).toBeUndefined();
  });

  test("broadcast needs a thread", async () => {
    const { slack } = client([{ ok: true, ts: "1700000001.000100" }]);
    await expect(slack.post("x", undefined, true)).rejects.toThrow("thread");
  });

  test("escapes control characters, so text cannot ping or disguise a link", async () => {
    const { slack, calls } = client([{ ok: true, ts: "1700000000.000100" }]);
    await slack.post("<!channel> <@U1> a & b <https://x.test|y>");
    expect(calls[0]!.params.text).toBe("&lt;!channel&gt; &lt;@U1&gt; a &amp; b &lt;https://x.test|y&gt;");
  });

  test.each(["", "  \n", "x".repeat(4001)])("refuses empty or oversized text without calling Slack", async (text) => {
    const { slack, calls } = client([]);
    await expect(slack.post(text)).rejects.toThrow("1 to 4000 characters");
    expect(calls).toEqual([]);
  });
});

describe("delete", () => {
  test("deletes a channel message by timestamp", async () => {
    const { slack, calls } = client([{ ok: true }]);
    await slack.delete("1700000000.000100");
    expect(calls[0]!.method).toBe("chat.delete");
    expect(calls[0]!.params).toEqual({ channel: CHANNEL, ts: "1700000000.000100" });
  });

  test("refuses a non-timestamp without calling Slack", async () => {
    const { slack, calls } = client([]);
    await expect(slack.delete("not-a-ts")).rejects.toThrow("not a Slack timestamp");
    expect(calls).toEqual([]);
  });
});

describe("errors", () => {
  test("names the method and Slack's error code", async () => {
    const { slack } = client([{ ok: false, error: "not_in_channel" }]);
    await expect(slack.post("x")).rejects.toThrow("Slack chat.postMessage: not_in_channel");
  });

  test("names the wait when rate limited", async () => {
    const { slack } = client([new Response("", { status: 429, headers: { "retry-after": "30" } })]);
    await expect(slack.post("x")).rejects.toThrow("Slack chat.postMessage: ratelimited, retry after 30 seconds");
  });

  test("reports a non-JSON answer by its HTTP status", async () => {
    const { slack } = client([new Response("<html>", { status: 503 })]);
    await expect(slack.post("x")).rejects.toThrow("Slack chat.postMessage: HTTP 503");
  });

  test("never repeats the token, even when the transport error does", async () => {
    const { slack } = client([new Error(`bad header Bearer ${TOKEN}`)]);
    const error = await slack.post("x").catch((e: Error) => e);
    expect((error as Error).message).toContain("Slack chat.postMessage");
    expect((error as Error).message).not.toContain("secret");
  });

  test("never repeats the token when Slack's answer does", async () => {
    const { slack } = client([{ ok: false, error: `bad ${TOKEN}` }]);
    const error = await slack.post("x").catch((e: Error) => e);
    expect((error as Error).message).toBe("Slack chat.postMessage: bad <token>");
  });

  test("a post answered without a timestamp is an error", async () => {
    const { slack } = client([{ ok: true }]);
    await expect(slack.post("x")).rejects.toThrow("no message timestamp");
  });
});

describe("read", () => {
  const thread = "1700000000.000100";

  test("returns newer replies in order with trust by user id, skipping the parent and the bot's own", async () => {
    const { slack, calls } = client(
      [
        me,
        {
          ok: true,
          messages: [
            { ts: thread, user: "UBOT0001", text: "parent" },
            { ts: "1700000003.000000", user: "U0000002", text: "third" },
          ],
          has_more: true,
          response_metadata: { next_cursor: "more" },
        },
        {
          ok: true,
          messages: [
            { ts: thread, user: "UBOT0001", text: "parent" },
            { ts: "1700000002.000000", user: "U0000001", text: "a &lt;b&gt; &amp; c", username: "U0000002" },
            { ts: "1700000004.000000", user: "UBOT0001", text: "own" },
            { ts: "1700000001.000000", user: "U0000001", text: "already read" },
          ],
        },
      ],
      ["U0000001"],
    );
    expect(await slack.read(thread, "1700000001.000000")).toEqual([
      { ts: "1700000002.000000", user: "U0000001", trusted: true, text: "a <b> & c" },
      { ts: "1700000003.000000", user: "U0000002", trusted: false, text: "third" },
    ]);
    expect(calls[1]!.method).toBe("conversations.replies");
    expect(calls[1]!.params).toMatchObject({ channel: CHANNEL, ts: thread, oldest: "1700000001.000000" });
    expect(calls[2]!.params.cursor).toBe("more");
  });

  test("a message an app posted in a trusted user's name, or without a user, is not trusted", async () => {
    const { slack } = client(
      [
        me,
        {
          ok: true,
          messages: [
            { ts: "1700000002.000000", user: "U0000001", bot_id: "B1", text: "app" },
            { ts: "1700000003.000000", text: "nobody" },
          ],
        },
      ],
      ["U0000001"],
    );
    expect((await slack.read(thread)).map((reply) => [reply.user, reply.trusted])).toEqual([
      ["U0000001", false],
      ["", false],
    ]);
  });

  test("refuses a thread reference that is not a Slack timestamp", async () => {
    const { slack } = client([]);
    await expect(slack.read("posting 2026-12-06")).rejects.toThrow("not a Slack timestamp");
  });
});

describe("find", () => {
  const marker = "hunt-publication: app-x";
  const own = (ts: string, text: string) => ({ ts, user: "UBOT0001", text });

  test("finds the bot's own channel message whose last line is the marker", async () => {
    const { slack, calls } = client([
      me,
      {
        ok: true,
        messages: [
          { ts: "1700000005.000000", user: "U0000001", text: `quote\n${marker}` },
          own("1700000004.000000", `${marker}-longer`),
          own("1700000003.000000", `${marker}\nnot last`),
          own("1700000002.000000", `A bug\n${marker}`),
        ],
      },
    ]);
    expect(await slack.find(marker, "1699990000")).toBe("1700000002.000000");
    expect(calls[1]!.method).toBe("conversations.history");
    expect(calls[1]!.params.oldest).toBe("1699990000");
  });

  test("searches a thread when given one, and answers undefined without a match", async () => {
    const { slack, calls } = client([me, { ok: true, messages: [] }]);
    expect(await slack.find(marker, "0", "1700000000.000100")).toBeUndefined();
    expect(calls[1]!.method).toBe("conversations.replies");
  });

  test("an answer without a message list is an error, never an absent match", async () => {
    for (const answer of [{ ok: true }, { ok: true, messages: [{ user: "UBOT0001", text: marker }] }]) {
      const { slack } = client([me, answer]);
      await expect(slack.find(marker, "0")).rejects.toThrow("no valid message list");
    }
  });

  test("the oldest match wins over an accidental duplicate", async () => {
    const { slack } = client([me, { ok: true, messages: [own("1700000009.000000", marker), own("1700000002.000000", marker)] }]);
    expect(await slack.find(marker, "0")).toBe("1700000002.000000");
  });
});

describe("check", () => {
  test("confirms the login and that the channel and a thread can be read", async () => {
    const latest = { ts: "1700000000.000100", user: "U0000001", text: "hi" };
    const { slack, calls } = client([me, { ok: true, messages: [latest] }, { ok: true, messages: [latest] }]);
    expect(await slack.check()).toBe("UBOT0001");
    expect(calls.map((call) => call.method)).toEqual(["auth.test", "conversations.history", "conversations.replies"]);
    expect(calls[2]!.params.ts).toBe(latest.ts);
  });

  test("fails when the token may not read threads", async () => {
    const { slack } = client([me, { ok: true, messages: [{ ts: "1700000000.000100" }] }, { ok: false, error: "not_allowed_token_type" }]);
    await expect(slack.check()).rejects.toThrow("Slack conversations.replies: not_allowed_token_type");
  });

  test("tries the newest ordinary message, not a join notice", async () => {
    const latest = { ts: "1700000000.000100" };
    const { slack, calls } = client([
      me,
      { ok: true, messages: [{ ts: "1700000009.000000", subtype: "channel_join" }, latest] },
      { ok: true, messages: [latest] },
    ]);
    await slack.check();
    expect(calls[2]!.params.ts).toBe(latest.ts);
  });

  test("fails on an empty channel, where a thread read cannot be tried", async () => {
    const { slack } = client([me, { ok: true, messages: [] }]);
    await expect(slack.check()).rejects.toThrow("no message yet");
  });
});

describe("readSlackToken", () => {
  function file(content: string, mode = 0o600) {
    const path = join(mkdtempSync(join(tmpdir(), "loops-slack-")), "token");
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
  }

  test("reads a bot token", () => {
    expect(readSlackToken(file(`${TOKEN}\n`), "/nonexistent")).toBe(TOKEN);
  });

  test("refuses a file others can read", () => {
    expect(() => readSlackToken(file(TOKEN, 0o640), "/nonexistent")).toThrow("mode 600");
  });

  test("refuses anything but a bot token, without printing it", () => {
    const read = () => readSlackToken(file("xoxp-user-secret"), "/nonexistent");
    expect(read).toThrow("does not hold a Slack bot token");
    expect(read).not.toThrow("secret");
  });

  test("refuses a path that is not a regular file", () => {
    const dir = mkdtempSync(join(tmpdir(), "loops-slack-"));
    expect(() => readSlackToken(dir, "/nonexistent")).toThrow("not a regular file");
  });

  test("names a missing file", () => {
    expect(() => readSlackToken("~/none", "/nonexistent")).toThrow("/nonexistent/none");
  });
});
