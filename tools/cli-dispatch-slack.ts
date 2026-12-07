#!/usr/bin/env bun
// Central dispatch with a status report: runs a tick (cli-dispatch.ts), then sends the owner
// a Slack direct message saying what it did, as `loops.json → dispatch.slack` configures.
// Without that block it only runs the tick. Run from the data repo root:
//
//   bun <DCL>/tools/cli-dispatch-slack.ts tick --host <name> [--init]
//   bun <DCL>/tools/cli-dispatch-slack.ts test
//
// `tick` exits with the tick's own code, whatever Slack does; `test` sends one message and
// exits 1 when it could not.
import { homedir } from "node:os";
import { join } from "node:path";
import { RUN_LIMIT_MS, runTestMessage, runTickWithStatus, type StatusDeps } from "./dispatch-slack-run.ts";

const [command, ...args] = process.argv.slice(2);
if ((command !== "tick" && command !== "test") || (command === "test" && args.length > 0)) {
  console.error("usage: cli-dispatch-slack.ts tick --host <name> [--init]\n       cli-dispatch-slack.ts test");
  process.exit(2);
}
const deps: StatusDeps = {
  root: process.cwd(),
  home: process.env.HOME ?? homedir(),
  command: [process.execPath, join(import.meta.dirname, "cli-dispatch.ts"), "tick", ...args],
  timeoutMs: RUN_LIMIT_MS,
  killAfterMs: 10_000,
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
};
// Not process.exit: output still being written would be lost.
process.exitCode = command === "tick" ? await runTickWithStatus(deps) : await runTestMessage(deps);
