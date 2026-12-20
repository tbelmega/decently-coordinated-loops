// The commands of `cli-hunt-slack.ts`: the bug hunt's Slack messages. Message text comes only
// from a file, so nothing quoted from a repository or a reply passes through a shell.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../config.ts";
import { attention, readSlackToken, SlackClient, type SlackFetch } from "../notify/slack.ts";
import { expandHome } from "../registration.ts";

export const USAGE = `usage: bun cli-hunt-slack.ts <command> --project <name> --data-repo <dir> [options]
  check                      confirm the bot token works and the bot can read the channel
  post --text-file <file> --marker <marker> [--thread <ts>]
                             post the file's text, ending with the marker line, to the channel
                             or as a thread reply; print the message's timestamp
  find --marker <marker> --since <yyyy-mm-dd> [--thread <ts>]
                             print the timestamp of the bot's own message ending with the
                             marker, or "none"
  day --date <yyyy-mm-dd>    find or start that day's status thread and print its timestamp
  read --thread <ts> [--after <ts>]
                             print the thread's replies, newer than <after>, as JSON`;

export interface SlackCliIO {
  out: (line: string) => void;
  home: string;
  fetcher?: SlackFetch;
}

const defaultIO: SlackCliIO = { out: (line) => console.log(line), home: process.env.HOME ?? homedir() };

const OPTIONS = {
  project: { type: "string" },
  "data-repo": { type: "string" },
  "text-file": { type: "string" },
  marker: { type: "string" },
  since: { type: "string" },
  date: { type: "string" },
  thread: { type: "string" },
  after: { type: "string" },
} as const;

function parse(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }).values;
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${USAGE}`);
  }
}

/** The start of the day before `day`, in seconds: wide enough for any time zone. */
function dayBefore(day: string, flag: string): string {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  // Date.parse rolls a day like 02-30 over instead of refusing it.
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== day) throw new Error(`--${flag} must be a day, yyyy-mm-dd`);
  return String(time / 1000 - 24 * 60 * 60);
}

export async function runHuntSlack(argv: string[], io: SlackCliIO = defaultIO): Promise<void> {
  const [command, ...rest] = argv;
  if (command === undefined || !["check", "post", "find", "day", "read"].includes(command)) throw new Error(USAGE);
  const options = parse(rest);
  const required = (name: keyof typeof OPTIONS): string => {
    const value = options[name];
    if (value === undefined || value.trim() === "") throw new Error(`--${name} is required\n${USAGE}`);
    return value;
  };
  const marker = (): string => {
    const value = required("marker");
    if (!/^hunt-[a-z]+: [A-Za-z0-9_.-]+$/.test(value)) throw new Error('--marker must look like "hunt-publication: <item>"');
    return value;
  };

  const project = required("project");
  const config = loadConfig(resolve(expandHome(required("data-repo"), io.home)));
  if (config.huntError !== undefined) throw new Error(config.huntError);
  const hunt = config.hunt !== undefined && Object.hasOwn(config.hunt, project) ? config.hunt[project] : undefined;
  if (hunt === undefined) throw new Error(`loops.json has no hunt.${project} block`);
  if (hunt.slack === undefined) throw new Error(`hunt.${project} has no slack block, so this hunt does not use Slack`);
  const { channel, tokenFile } = hunt.slack;
  const slack = new SlackClient({ token: readSlackToken(tokenFile, io.home), channel, trusted: hunt.trusted.slack }, io.fetcher);

  if (command === "check") {
    io.out(`bot ${await slack.check()} can read ${channel}`);
  } else if (command === "post") {
    const text = readFileSync(required("text-file"), "utf8").trim();
    if (text === "") throw new Error("--text-file is empty");
    const tag = marker();
    const body = `${text}\n\n${tag}`;
    if (/^hunt-(question|reminder): /.test(tag)) {
      io.out(await slack.post(body, options.thread, false, hunt.slack.decisionRecipients ?? []));
    } else {
      const label = tag.startsWith("hunt-fix: ") ? attention.resolved : attention.info;
      io.out(await slack.post(`${label}\n${body}`, options.thread));
    }
  } else if (command === "find") {
    io.out((await slack.find(marker(), dayBefore(required("since"), "since"), options.thread)) ?? "none");
  } else if (command === "day") {
    const day = required("date");
    const oldest = dayBefore(day, "date");
    const dayMarker = `hunt-day: ${day}`;
    const existing = await slack.find(dayMarker, oldest);
    if (existing !== undefined) {
      io.out(existing);
    } else {
      const posted = await slack.post(`${attention.info}\nBug hunt log - ${day}\n\n${dayMarker}`);
      const winner = (await slack.find(dayMarker, oldest)) ?? posted;
      if (winner !== posted) {
        // Another concurrent firing won the race; remove the duplicate parent best-effort.
        await slack.delete(posted).catch(() => undefined);
      }
      io.out(winner);
    }
  } else {
    io.out(JSON.stringify(await slack.read(required("thread"), options.after), null, 2));
  }
}
