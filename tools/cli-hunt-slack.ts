#!/usr/bin/env bun
// `bun cli-hunt-slack.ts` - posts and reads the bug hunt's Slack messages (the loops-hunt
// skill) in the channel `hunt.<project>.slack` names. See hunt/hunt-slack-cli.ts.
import { runHuntSlack } from "./hunt/hunt-slack-cli.ts";

try {
  await runHuntSlack(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
