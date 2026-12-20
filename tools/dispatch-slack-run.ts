import { attention } from "./notify/slack.ts";
// Runs a central dispatch tick and then tells the owner in a Slack direct message what it
// did. The tick is a child process, so a tick that crashes or hangs is reported too, and
// nothing about Slack can change how it runs or its exit code.
import { spawn, spawnSync } from "node:child_process";
import { JOURNAL_FILE, parseJournal } from "./dispatch-journal.ts";
import { buildStatus, cleanLine, parseDispatchSlack, redact, RUN_LIMIT_MINUTES, type DispatchSlackConfig, type StatusItem } from "./dispatch-slack.ts";
import { CONTROL_FILE } from "./dispatch-state.ts";
import { readSlackToken, SlackClient, type SlackFetch } from "./notify/slack.ts";
import { parseItemFileText } from "./parse.ts";

export interface StatusDeps {
  /** The data repo clone the tick runs in. */
  root: string;
  home: string;
  /** The tick's command line. */
  command: string[];
  timeoutMs: number;
  /** How long a tick that was told to stop gets before it is killed. */
  killAfterMs: number;
  out(text: string): void;
  err(text: string): void;
  fetcher?: SlackFetch;
}

export const RUN_LIMIT_MS = RUN_LIMIT_MINUTES * 60_000;

/** How long to wait for the rest of the output once the tick has ended: a process it left
 * behind can keep its output open. */
const DRAIN_MS = 1000;

/** Enough for any tick; a runaway one must not exhaust memory. */
const MAX_OUTPUT = 4_000_000;

/** A longer line is dropped, as its cut end could hide half a credential; one without an end must not exhaust memory. */
const MAX_LINE = 100_000;

/** Reads a file of one commit, so a symlink is never followed; null when it has none. */
type Board = (path: string) => string | null;

/** The board as last published, at one commit. What is only in the checkout does not count:
 * it must not decide who gets a report. */
function publishedBoard(root: string): Board {
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
    return result.status === 0 ? result.stdout : null;
  };
  const commit = git("rev-parse", "--verify", "-q", "@{upstream}^{commit}")?.trim();
  return (path) => (commit ? git("cat-file", "blob", `${commit}:${path}`) : null);
}

/** `unreadable`: loops.json itself cannot be read, so it does not say who gets reports. */
type Block = { slack?: DispatchSlackConfig; error?: string; unreadable?: boolean };

function slackBlock(board: Board): Block {
  let raw: { dispatch?: { slack?: unknown } } | null;
  try {
    const text = board("loops.json");
    if (text === null) throw new Error("not found on the upstream branch");
    raw = JSON.parse(text);
  } catch (error) {
    return { error: `loops.json: ${(error as Error).message}`, unreadable: true };
  }
  try {
    // Only this block is judged, so a mistake elsewhere in loops.json is still reported.
    return { slack: parseDispatchSlack(raw?.dispatch?.slack) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function isPaused(board: Board): boolean {
  try {
    return JSON.parse(board(CONTROL_FILE) ?? "{}")?.paused === true;
  } catch {
    return false;
  }
}

/** Passes on whole lines without credentials, which a chunk boundary could otherwise split. */
function lineFilter(pass: (line: string) => void): { take(chunk: string): void; end(): void } {
  let rest = "";
  let tooLong = false;
  const line = (text: string) => {
    pass(tooLong || text.length > MAX_LINE ? "[a line too long to show]\n" : `${redact(text)}\n`);
    tooLong = false;
  };
  return {
    take(chunk) {
      rest += chunk;
      const lines = rest.split("\n");
      rest = lines.pop()!;
      for (const text of lines) line(text);
      if (rest.length > MAX_LINE) {
        tooLong = true;
        rest = "";
      }
    },
    end() {
      if (rest !== "" || tooLong) line(rest);
      rest = "";
    },
  };
}

function boardItem(board: Board, slug: string): StatusItem | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) return null;
  for (const folder of ["items", "for-delivery", "archive"]) {
    const path = `${folder}/${slug}.md`;
    const text = board(path);
    if (text === null) continue;
    try {
      const { title, nextActor, awaiting, snoozedUntil } = parseItemFileText(path, text);
      return typeof title === "string" ? { title, nextActor, awaiting, snoozedUntil } : null;
    } catch {
      return null;
    }
  }
  return null;
}

interface Ended {
  code: number;
  timedOut: boolean;
  output: string;
  /** The part of it that came from stderr. */
  stderr: string;
}

/** Runs the tick in its own process group, so stopping it also stops what it started. */
function runTick(deps: StatusDeps): Promise<Ended> {
  return new Promise((done) => {
    let output = "";
    let errors = "";
    let timedOut = false;
    let stopped = false;
    let settled = false;
    const [program, ...args] = deps.command;
    const child = spawn(program!, args, { cwd: deps.root, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const signal = (name: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, name);
      } catch {
        // The group is gone already.
      }
    };
    const lines = (sink: (text: string) => void) =>
      lineFilter((line) => {
        if (output.length < MAX_OUTPUT) output += line;
        sink(line);
      });
    const stdout = lines(deps.out);
    const stderr = lines((line) => {
      if (errors.length < MAX_OUTPUT) errors += line;
      deps.err(line);
    });
    let kill: NodeJS.Timeout | undefined;
    const stop = () => {
      stopped = true;
      signal("SIGTERM");
      kill ??= setTimeout(() => signal("SIGKILL"), deps.killAfterMs);
    };
    const limit = setTimeout(() => {
      timedOut = true;
      stop();
    }, deps.timeoutMs);
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    const settle = (code: number) => {
      if (settled) return;
      settled = true;
      // What outlives a tick that was stopped goes with it.
      if (stopped) signal("SIGKILL");
      clearTimeout(limit);
      clearTimeout(kill);
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      child.stdout.destroy();
      child.stderr.destroy();
      stdout.end();
      stderr.end();
      done({ code: timedOut ? code || 1 : code, timedOut, output, stderr: errors });
    };
    child.stdout.setEncoding("utf8").on("data", stdout.take);
    child.stderr.setEncoding("utf8").on("data", stderr.take);
    child.on("error", (error) => {
      stdout.take(`ERROR=the run could not be started: ${error.message}\n`);
      settle(1);
    });
    child.on("close", (code) => settle(code ?? 1));
    child.on("exit", (code) => {
      clearTimeout(limit);
      setTimeout(() => settle(code ?? 1), DRAIN_MS);
    });
  });
}

function client(deps: StatusDeps, slack: DispatchSlackConfig): SlackClient {
  return new SlackClient({ token: readSlackToken(slack.tokenFile, deps.home), channel: slack.user, trusted: [] }, deps.fetcher);
}

function warn(deps: StatusDeps, message: string): void {
  deps.err(`WARN slack: ${cleanLine(message)}\n`);
}

/** Runs the tick, reports it, and returns the tick's exit code. */
export async function runTickWithStatus(deps: StatusDeps): Promise<number> {
  const before = slackBlock(publishedBoard(deps.root));
  const start = new Date();
  const run = await runTick(deps);
  const end = new Date();
  try {
    // The tick may have pulled a newer configuration.
    const board = publishedBoard(deps.root);
    const after = slackBlock(board);
    if (after.error !== undefined) warn(deps, after.error);
    const slack = after.unreadable ? before.slack : after.slack;
    if (slack === undefined) return run.code;
    const items = new Map<string, StatusItem | null>();
    const text = buildStatus({
      start,
      end,
      exitCode: run.code,
      timedOut: run.timedOut,
      paused: isPaused(board),
      output: run.output,
      stderr: run.stderr,
      events: parseJournal(board(JOURNAL_FILE) ?? "").events,
      item(slug) {
        if (!items.has(slug)) items.set(slug, boardItem(board, slug));
        return items.get(slug)!;
      },
    });
    await client(deps, slack).post(text);
  } catch (error) {
    warn(deps, (error as Error).message);
  }
  return run.code;
}

/** Sends one test message; returns an exit code. */
export async function runTestMessage(deps: StatusDeps): Promise<number> {
  const { slack, error } = slackBlock(publishedBoard(deps.root));
  if (slack === undefined) {
    warn(deps, error ?? "loops.json has no dispatch.slack block");
    return 1;
  }
  try {
    await client(deps, slack).post(attention.info + "\nTest from Central Dispatch: your status reports arrive here.");
    deps.out("sent\n");
    return 0;
  } catch (failure) {
    warn(deps, (failure as Error).message);
    return 1;
  }
}
