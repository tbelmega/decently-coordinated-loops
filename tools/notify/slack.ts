// The Slack Web API calls the bug hunt needs: post a message or a thread reply, read a
// thread, and find the bot's own message again. Plain `fetch`, no SDK, and no file upload.
// The token never reaches an error message.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { expandHome } from "../registration.ts";

export type SlackFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface SlackOptions {
  token: string;
  /** The channel's ID, not its name. */
  channel: string;
  /** User IDs whose replies are marked trusted. */
  trusted: readonly string[];
}

export interface SlackReply {
  ts: string;
  /** Empty when Slack names no user. */
  user: string;
  trusted: boolean;
  text: string;
}

interface Message {
  ts: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
}

interface Answer {
  ok: boolean;
  error?: string;
  ts?: string;
  user_id?: string;
  messages?: Message[];
  response_metadata?: { next_cursor?: string };
}

export const attention = {
  info: "🔵 FYI",
  resolved: "🟢 Resolved",
  decision: "🟡 Decision needed",
  action: "🔴 Action needed",
} as const;

const MAX_TEXT = 4000;
const TIMEOUT_MS = 30_000;
const TIMESTAMP = /^\d{10}\.\d{6}$/;

/** Slack reads `<...>` as mentions and links; escaped, text can neither ping nor disguise a link. */
function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unescapeText(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function requireTimestamp(ts: string): string {
  if (!TIMESTAMP.test(ts)) throw new Error(`"${ts}" is not a Slack timestamp`);
  return ts;
}

/** Reads a bot token from a file only its owner can access. */
export function readSlackToken(file: string, home: string): string {
  const path = expandHome(file, home);
  let fd: number;
  try {
    // Nonblocking, so opening a FIFO cannot hang.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(`cannot read the Slack token file ${path} (${(error as NodeJS.ErrnoException).code})`);
  }
  let token: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`the Slack token file ${path} is not a regular file`);
    if ((stat.mode & 0o077) !== 0) throw new Error(`the Slack token file ${path} must have mode 600`);
    token = readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
  if (!/^xoxb-[A-Za-z0-9-]+$/.test(token)) throw new Error(`${path} does not hold a Slack bot token (xoxb-...)`);
  return token;
}

export class SlackClient {
  constructor(
    private readonly options: SlackOptions,
    private readonly fetcher: SlackFetch = fetch,
  ) {}

  /** Posts to the channel, or into `thread` (with `broadcast`, also shown in the channel), and
   * returns the message's timestamp. Passing a recipient list marks a decision request,
   * including an empty list when the question needs no direct mentions. */
  async post(text: string, thread?: string, broadcast = false, decisionRecipients?: readonly string[]): Promise<string> {
    if (text.trim() === "" || text.length > MAX_TEXT) throw new Error(`a Slack message must have 1 to ${MAX_TEXT} characters`);
    if (broadcast && thread === undefined) throw new Error("only a thread reply can be broadcast");
    // Only IDs from project configuration may produce Slack markup.
    let body = escapeText(text);
    if (decisionRecipients !== undefined) {
      const mentions = [...new Set(decisionRecipients)].map(id => {
        if (!/^[UW][A-Z0-9]{6,}$/.test(id)) throw new Error("Invalid Slack user ID");
        return `<@${id}>`;
      });
      body = [attention.decision, ...mentions].join(" ") + "\n" + body;
      if (body.length > MAX_TEXT) throw new Error("Slack decision message exceeds the message limit");
    }
    const answer = await this.call("chat.postMessage", {
      channel: this.options.channel,
      text: body,
      unfurl_links: "false",
      unfurl_media: "false",
      ...(thread === undefined ? {} : { thread_ts: requireTimestamp(thread) }),
      ...(broadcast ? { reply_broadcast: "true" } : {}),
    });
    if (answer.ts === undefined) throw new Error("Slack chat.postMessage: no message timestamp in the answer");
    return answer.ts;
  }

  /** Deletes one of the bot's own messages in the channel. */
  async delete(ts: string): Promise<void> {
    await this.call("chat.delete", { channel: this.options.channel, ts: requireTimestamp(ts) });
  }

  /** The replies in `thread` newer than `after`, oldest first, without the bot's own. */
  async read(thread: string, after?: string): Promise<SlackReply[]> {
    requireTimestamp(thread);
    const oldest = after === undefined ? undefined : requireTimestamp(after);
    const self = await this.self();
    const messages = await this.messages(thread, oldest);
    return messages
      .filter((message) => message.ts !== thread && message.user !== self && (oldest === undefined || message.ts > oldest))
      .map((message) => ({
        ts: message.ts,
        user: message.user ?? "",
        // An app can post with a user's ID; only what the person typed is theirs.
        trusted: message.bot_id === undefined && message.user !== undefined && this.options.trusted.includes(message.user),
        text: unescapeText(message.text ?? ""),
      }));
  }

  /** The bot's oldest own message whose last line is `marker`, in the channel or in `thread`. */
  async find(marker: string, oldest: string, thread?: string): Promise<string | undefined> {
    if (thread !== undefined) requireTimestamp(thread);
    const self = await this.self();
    const messages = await this.messages(thread, oldest);
    return messages.find((message) => message.user === self && unescapeText(message.text ?? "").split("\n").at(-1)?.trim() === marker)?.ts;
  }

  /** Confirms the token works and the channel and its threads can be read; returns the bot's user ID. */
  async check(): Promise<string> {
    const self = await this.self();
    const { channel } = this.options;
    const recent = (await this.call("conversations.history", { channel, limit: "50" })).messages ?? [];
    // A system message, such as a join notice, may not support a thread.
    const latest = recent.find((message) => message.subtype === undefined);
    if (latest === undefined) throw new Error("the channel has no message yet: post one, so reading a thread can be checked");
    await this.call("conversations.replies", { channel, ts: latest.ts, limit: "1" });
    return self;
  }

  private async self(): Promise<string> {
    const { user_id } = await this.call("auth.test", {});
    if (user_id === undefined) throw new Error("Slack auth.test: no user ID in the answer");
    return user_id;
  }

  /** Every message of the channel or thread since `oldest`, oldest first. */
  private async messages(thread: string | undefined, oldest: string | undefined): Promise<Message[]> {
    const found: Message[] = [];
    let cursor: string | undefined;
    do {
      const answer = await this.call(thread === undefined ? "conversations.history" : "conversations.replies", {
        channel: this.options.channel,
        limit: "200",
        ...(thread === undefined ? {} : { ts: thread }),
        ...(oldest === undefined ? {} : { oldest }),
        ...(cursor === undefined ? {} : { cursor }),
      });
      // Read as "no messages", a malformed answer would make a caller post again.
      if (!Array.isArray(answer.messages) || !answer.messages.every((message) => TIMESTAMP.test(message.ts))) {
        throw new Error("Slack: no valid message list in the answer");
      }
      found.push(...answer.messages);
      cursor = answer.response_metadata?.next_cursor || undefined;
    } while (cursor !== undefined);
    return found.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  }

  private async call(method: string, params: Record<string, string>): Promise<Answer> {
    try {
      return await this.request(method, params);
    } catch (error) {
      throw new Error(`Slack ${method}: ${(error as Error).message.replaceAll(this.options.token, "<token>")}`);
    }
  }

  private async request(method: string, params: Record<string, string>): Promise<Answer> {
    const response = await this.fetcher(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: new URLSearchParams(params).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 429) {
      throw new Error(`ratelimited, retry after ${response.headers.get("retry-after") ?? "some"} seconds`);
    }
    const answer = (await response.json().catch(() => undefined)) as Answer | undefined;
    if (answer === undefined || answer === null) throw new Error(`HTTP ${response.status}`);
    if (answer.ok !== true) throw new Error(`${answer.error ?? `HTTP ${response.status}`}`);
    return answer;
  }
}
