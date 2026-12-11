#!/usr/bin/env bun
// Posts one pipeline watch message, unless the channel already has it. The dispatch tick runs
// this as a child process (the tick itself is synchronous): the message text comes on stdin and
// must end with its marker line; the bot's own messages since --oldest are searched for that
// marker first, in --thread when given (a reply; --broadcast yes also shows it in the channel).
// Prints FOUND=<ts> or POSTED=<ts>. Exit 1 on any failure, without the token.
import { readFileSync } from "node:fs";
import { readSlackToken, SlackClient } from "./notify/slack.ts";

const USAGE = "usage: cli-pipeline-slack.ts --channel <C...> --token-file <path> --marker <text> --oldest <ts> [--thread <ts>] [--broadcast yes]  (message text on stdin)";

const values: Record<string, string> = {};
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 2) {
  const key = args[i];
  const value = args[i + 1];
  if (!key || !["--channel", "--token-file", "--marker", "--oldest", "--thread", "--broadcast"].includes(key) || value === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  values[key.slice(2)] = value;
}
if (values.broadcast !== undefined && (values.broadcast !== "yes" || values.thread === undefined)) {
  console.error(`--broadcast takes "yes" and needs --thread\n${USAGE}`);
  process.exit(2);
}
for (const key of ["channel", "token-file", "marker", "oldest"]) {
  if (!values[key]) {
    console.error(`--${key} is required\n${USAGE}`);
    process.exit(2);
  }
}

try {
  const text = readFileSync(0, "utf8");
  const marker = values.marker!;
  if (text.trimEnd().split("\n").at(-1)?.trim() !== marker) throw new Error("the message must end with its marker line");
  const token = readSlackToken(values["token-file"]!, process.env.HOME ?? "");
  const slack = new SlackClient({ token, channel: values.channel!, trusted: [] });
  const found = await slack.find(marker, values.oldest!, values.thread);
  if (found !== undefined) console.log(`FOUND=${found}`);
  else console.log(`POSTED=${await slack.post(text.trimEnd(), values.thread, values.broadcast === "yes")}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
