#!/usr/bin/env bun
// `bun cli-hunt.ts` - the mechanical half of the scheduled bug hunt (the loops-hunt skill):
// the area map, where a firing starts (changed code, else a weighted random draw over area x
// lens cells), and the record that updates coverage, weights and the backoff streak. The
// agent never chooses its own start; it works on what `next` returns. See hunt/hunt-cli.ts.
import { runHunt } from "./hunt/hunt-cli.ts";

try {
  runHunt(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
