#!/usr/bin/env bun
// `bun run agents-length` - report-only length check of every registered project's agent
// instruction files (agents-length.ts). Run from the data repo root. Writes nothing except
// the remote-tracking ref each fetch advances.
//
// stdout: one TSV row per file (`project path lines limit over|ok`) and one per project it
// could not check (`project - - - unchecked reason`).
// Exit: 0 all checked and within limits; +1 a file is over its limit; +2 a project was
// unchecked (the bits combine, so 3 is both); 4 the check could not run at all (not a data
// repo, no loops.json, or an invalid configuration) and printed no rows.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { exitCode, formatRow, measureProjects, rawRegistryProblem, scanConfigProblems } from "./agents-length.ts";
import { loadConfig, type LoopsConfig } from "./config.ts";

const ROOT = process.cwd();

if (!existsSync(join(ROOT, "BOARD.md"))) {
  console.error(`not a loops data repo (no BOARD.md in ${ROOT}) - run from the data repo root`);
  process.exit(4);
}

// Without loops.json the shared loader returns an empty registry, which would report a
// scan of nothing as clean.
if (!existsSync(join(ROOT, "loops.json"))) {
  console.error(`no loops.json in ${ROOT} - the project registry is required`);
  process.exit(4);
}

let config: LoopsConfig;
try {
  const registry = rawRegistryProblem(JSON.parse(readFileSync(join(ROOT, "loops.json"), "utf8")));
  if (registry !== undefined) throw new Error(registry);
  config = loadConfig(ROOT);
} catch (error) {
  console.error(`invalid loops.json: ${(error as Error).message}`);
  process.exit(4);
}
if (config.agentsDocError !== undefined) {
  console.error(`invalid loops.json: ${config.agentsDocError}`);
  process.exit(4);
}
const problems = scanConfigProblems(config);
if (problems.length > 0) {
  for (const problem of problems) console.error(`invalid loops.json: ${problem}`);
  process.exit(4);
}

const results = measureProjects(config, { home: process.env.HOME ?? homedir() });
for (const result of results) console.log(formatRow(result));
process.exit(exitCode(results));
