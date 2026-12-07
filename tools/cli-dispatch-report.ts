#!/usr/bin/env bun
// What central dispatch did in a time window, from the data repo's activity journal
// (dispatch-journal.jsonl): advances, holds, parks, revivals, interrupted and released runs,
// completed hunts, dispatches per item (marking items dispatched 3 or more times) and per
// worker.
//
//   bun <DCL>/tools/cli-dispatch-report.ts --since <24h|10d|YYYY-MM-DD> [--until <...>] [--json] [--data-repo <path>]
//
// A relative bound counts back from now; a date is 00:00 UTC that day. --since is inclusive,
// --until exclusive (default now). The data repo defaults to the current directory. Exit 0
// on success (malformed journal lines are reported, never fatal), 2 on a usage error.
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { JOURNAL_FILE } from "./dispatch-journal.ts";
import { buildReport, parseWindowBound, renderReport } from "./dispatch-report.ts";

const USAGE = "usage: cli-dispatch-report.ts --since <24h|10d|YYYY-MM-DD> [--until <24h|10d|YYYY-MM-DD>] [--json] [--data-repo <path>]";

function fail(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

const values: Record<string, string> = {};
let json = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i]!;
  if (arg === "--json") json = true;
  else if (arg === "--since" || arg === "--until" || arg === "--data-repo") {
    const value = args[++i];
    if (value === undefined || value.trim() === "") fail(`${arg} needs a value`);
    values[arg.slice(2)] = value;
  } else fail(`unknown argument ${arg}`);
}
if (!values.since) fail("--since is required");

const root = resolve(values["data-repo"] ?? process.cwd());
if (!existsSync(join(root, "BOARD.md"))) fail(`not a loops data repo (no BOARD.md in ${root})`);

const now = new Date();
let since: Date;
let until: Date;
try {
  since = parseWindowBound(values.since, now);
  until = values.until ? parseWindowBound(values.until, now) : now;
} catch (error) {
  fail((error as Error).message);
}
if (since.getTime() >= until.getTime()) fail("--since must be before --until");

/** The journal's text, read only as a regular file inside the data repo: a symlink there
 * could make this command read, and print parts of, a file outside it. */
function readJournal(path: string): string | null {
  let linked;
  try {
    linked = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    fail(`${JOURNAL_FILE} could not be read: ${(error as Error).message}`);
  }
  if (!linked.isFile()) fail(`${JOURNAL_FILE} is not a regular file; refusing to read it`);
  let fd: number | undefined;
  try {
    // Non-blocking, so a FIFO swapped in after the check cannot hang the open.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) fail(`${JOURNAL_FILE} is not a regular file; refusing to read it`);
    return readFileSync(fd, "utf8");
  } catch (error) {
    return fail(`${JOURNAL_FILE} could not be read: ${(error as Error).message}`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const text = readJournal(join(root, JOURNAL_FILE));
const report = buildReport(text ?? "", since, until);
if (text === null) console.error(`NOTE=no ${JOURNAL_FILE} yet; central dispatch writes it from its first claim`);
process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : renderReport(report));
