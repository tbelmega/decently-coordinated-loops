// The commands of `cli-hunt.ts`. Reads the project checkout's git objects (never its working
// tree) and writes only `hunt/<project>.md` and `hunt/<project>.json` in the data repo;
// committing them is the caller's step.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { randomInt } from "node:crypto";
import { loadConfig } from "../config.ts";
import { expandHome } from "../registration.ts";
import { HUNT_LENSES, type HuntConfig, type HuntLens } from "./hunt-config.ts";
import { addPoints, applyRecord, areaFactor, nextStart, SEVERITY_POINTS, type Credit, type GitView, type HuntStart, type Severity } from "./hunt-draw.ts";
import { appendFiringRow, ledgerTemplate, updateSummary, type FiringRow } from "./hunt-ledger.ts";
import { buildAreas, changesOf, commitsAfter, excluded, pathsTouchedSince, readFiles, resolveRef } from "./hunt-map.ts";
import {
  emptyHuntState,
  FIRING_STALE_HOURS,
  huntFiringFile,
  huntLedgerFile,
  readFiringMarker,
  readHuntFile,
  readHuntState,
  RECORDED_TOKENS_KEPT,
  withHuntLock,
  writeHuntFile,
  writeHuntState,
  type HuntState,
} from "./hunt-state.ts";

export const USAGE = `usage: bun cli-hunt.ts <command> --project <name> --data-repo <dir> [--ref <ref>] [options]
  init                       write an empty ledger and state file, mark at the integration head
  begin --token <token>      take the project's firing marker (commit and push it before
                             reading code), or confirm this firing still holds it; refused
                             while another firing holds it, however old
  map [--files]              print the area map with each area's lines, examinations and factor
                             (--files: also each area's files)
  next --token <token> [--seed <n>] [--out <file>]
                             print this firing's start as JSON (--out: write it to <file>
                             instead); writes nothing in the data repo
  record [--start-file <file>] --outcome <text> --token <token> --filed <n>
         [--lens <lens>] [--credits-file <file>] [--refs <text>]
                             update the state file, append the ledger's firing row and
                             release the firing marker; the credits file is a JSON list of
                             {"candidate", "start", "lens", "severity"} for candidates that
                             stood this firing
  uncredit --candidate <id>  take a confirmed false positive's points back, once
--ref defaults to origin/<integration branch> as the checkout already has it; the tool never
fetches, so fetch first (syncing the slot does) when the newest commits matter.`;

export interface CliIO {
  out: (line: string) => void;
  now: () => Date;
  home: string;
}

export const defaultIO: CliIO = {
  out: (line) => console.log(line),
  now: () => new Date(),
  home: process.env.HOME ?? homedir(),
};

interface Args {
  command: string;
  options: Map<string, string[]>;
}

function parse(argv: string[]): Args {
  const [command, ...rest] = argv;
  if (command === undefined || command.startsWith("--")) throw new Error(USAGE);
  const options = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i]!;
    const value = rest[i + 1];
    if (flag === "--files") {
      options.set("files", ["true"]);
      continue;
    }
    if (!flag.startsWith("--") || value === undefined) throw new Error(`unexpected argument ${flag}\n${USAGE}`);
    options.set(flag.slice(2), [...(options.get(flag.slice(2)) ?? []), value]);
    i += 1;
  }
  return { command, options };
}

function one(args: Args, name: string): string | undefined {
  const values = args.options.get(name);
  if (values !== undefined && values.length > 1) throw new Error(`--${name} given more than once`);
  return values?.[0];
}

function required(args: Args, name: string): string {
  const value = one(args, name);
  if (value === undefined || value.trim() === "") throw new Error(`--${name} is required\n${USAGE}`);
  return value;
}

const CANDIDATE_ID = /^[a-z0-9][a-z0-9-]*$/;

interface CandidateCredit extends Credit {
  candidate: string;
}

/** The credits a firing earned, from a JSON file: repository-derived area keys never pass
 * through a command line. */
function readCredits(file: string): CandidateCredit[] {
  const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(raw)) throw new Error("--credits-file must hold a JSON list");
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    const label = `--credits-file entry ${index}`;
    if (typeof entry !== "object" || entry === null) throw new Error(`${label} must be an object`);
    const { candidate, start, lens, severity } = entry as Record<string, unknown>;
    if (typeof candidate !== "string" || !CANDIDATE_ID.test(candidate)) throw new Error(`${label}: candidate must be a candidate id`);
    if (seen.has(candidate)) throw new Error(`${label}: candidate ${candidate} is listed twice`);
    seen.add(candidate);
    if (typeof start !== "string" || start === "") throw new Error(`${label}: start must be an area key or "changed"`);
    if (typeof lens !== "string" || !HUNT_LENSES.includes(lens as HuntLens)) throw new Error(`${label}: lens must be one of ${HUNT_LENSES.join(", ")}`);
    if (severity !== "P0" && severity !== "P1" && severity !== "P2") throw new Error(`${label}: severity must be P0, P1 or P2`);
    return { candidate, start, lens, severity };
  });
}

interface Context {
  project: string;
  dataRepo: string;
  hunt: HuntConfig;
  repo: string;
  ref: string;
}

function context(args: Args, io: CliIO): Context {
  const project = required(args, "project");
  const dataRepo = resolve(expandHome(required(args, "data-repo"), io.home));
  const config = loadConfig(dataRepo);
  if (config.huntError !== undefined) throw new Error(`loops.json hunt section refused: ${config.huntError}`);
  const hunt = config.hunt?.[project];
  if (hunt === undefined) throw new Error(`loops.json has no hunt.${project} block`);
  const entry = config.projects[project];
  if (entry?.repo === undefined) throw new Error(`projects.${project}.repo is not set`);
  const repo = resolve(expandHome(entry.repo, io.home));
  const ref = one(args, "ref") ?? `origin/${entry.integrationBranch ?? config.integrationBranch}`;
  return { project, dataRepo, hunt, repo, ref };
}

function gitView(repo: string, head: string): GitView {
  return {
    head,
    commitsAfter: (from) => commitsAfter(repo, from, head),
    changesOf: (commit) => changesOf(repo, commit),
    pathsTouchedSince: (from) => pathsTouchedSince(repo, from, head),
  };
}

function mapAt(ctx: Context) {
  const head = resolveRef(ctx.repo, ctx.ref);
  const files = readFiles(ctx.repo, head, ctx.hunt.exclude);
  return { head, files, areas: buildAreas(files, ctx.hunt.areaMaxLines) };
}

function stateOf(ctx: Context): HuntState {
  const state = readHuntState(ctx.dataRepo, ctx.project);
  if (state === null) throw new Error(`hunt/${ctx.project}.json does not exist: run init first (loops-hunt setup)`);
  return state;
}

/** The start `next` wrote. Read from a file, never from a command argument: it holds
 * repository paths, which must not pass through a shell. */
function readStart(file: string): HuntStart {
  const start = JSON.parse(readFileSync(file, "utf8")) as HuntStart;
  if (
    !["changed", "cell", "none"].includes(start.start) ||
    typeof start.head !== "string" ||
    typeof start.newMark !== "string" ||
    typeof start.baseMark !== "string" ||
    typeof start.baseRevision !== "number"
  ) {
    throw new Error("--start-file must hold the JSON that `next --out` wrote");
  }
  return start;
}

function hasFiringRow(ledger: string, token: string): boolean {
  return ledger.split("\n").some((line) => line.startsWith("| ") && line.split("|")[2]?.trim() === token);
}

/** Completes the ledger from the state's last record when a record was cut off between its
 * state write and its ledger write. */
function completeLedger(ctx: Context, state: HuntState, today: string): string {
  const ledgerFile = huntLedgerFile(ctx.project);
  const ledger = readHuntFile(ctx.dataRepo, ledgerFile);
  if (ledger === null) throw new Error(`hunt/${ctx.project}.md does not exist: run init first`);
  if (state.lastRow === undefined || hasFiringRow(ledger, state.lastRow.token)) return ledger;
  const completed = updateSummary(appendFiringRow(ledger, state.lastRow), today);
  writeHuntFile(ctx.dataRepo, ledgerFile, completed);
  return completed;
}

function describeStart(start: HuntStart): string {
  if (start.start === "changed") return `changed code ${start.from.slice(0, 8)}..${start.to.slice(0, 8)}, ${start.files.length} files, ${start.removed.length} removed`;
  if (start.start === "cell") return `area ${start.area}, lens ${start.lens}, ${start.files.length} files, ${start.lines} lines`;
  return "nothing to examine";
}

function startLabel(start: HuntStart): string {
  if (start.start === "changed") return `changed ${start.from.slice(0, 8)}..${start.to.slice(0, 8)}`;
  if (start.start === "cell") return start.area;
  return "none";
}

/** Removes the firing marker if `token` holds it. */
function releaseMarker(ctx: Context, token: string): void {
  if (readFiringMarker(ctx.dataRepo, ctx.project)?.token === token) rmSync(join(ctx.dataRepo, huntFiringFile(ctx.project)));
}

/** Refuses unless `token` holds the project's firing marker. */
function requireMarker(ctx: Context, token: string): void {
  const marker = readFiringMarker(ctx.dataRepo, ctx.project);
  if (marker === null) throw new Error(`no firing holds hunt/${ctx.project}.firing.json: run \`begin --token ${token}\` and push it first`);
  if (marker.token !== token) throw new Error(`the firing ${marker.token} (since ${marker.started}) holds the marker, not ${token}`);
}

/** Runs one command. Throws on any error; the entry point prints it and exits 1. */
export function runHunt(argv: string[], io: CliIO = defaultIO): void {
  const args = parse(argv);
  switch (args.command) {
    case "init": {
      const ctx = context(args, io);
      const ledgerFile = huntLedgerFile(ctx.project);
      const state = readHuntState(ctx.dataRepo, ctx.project);
      const ledger = readHuntFile(ctx.dataRepo, ledgerFile);
      if (state !== null && ledger !== null) throw new Error(`hunt/${ctx.project}.json and .md already exist`);
      // A first init interrupted between its two writes is completed, never restarted over
      // existing history.
      if (ledger === null) writeHuntFile(ctx.dataRepo, ledgerFile, ledgerTemplate(ctx.project));
      const mark = state?.mark ?? resolveRef(ctx.repo, ctx.ref);
      if (state === null) writeHuntState(ctx.dataRepo, ctx.project, emptyHuntState(mark));
      io.out(`initialized hunt/${ctx.project}.json (mark ${mark}) and hunt/${ctx.project}.md`);
      return;
    }
    case "begin": {
      const ctx = context(args, io);
      const token = required(args, "token");
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(token)) throw new Error("--token must be letters, digits, dots, hyphens and underscores");
      withHuntLock(ctx.dataRepo, ctx.project, () => {
        stateOf(ctx);
        const now = io.now();
        const marker = readFiringMarker(ctx.dataRepo, ctx.project);
        if (marker !== null && marker.token !== token) {
          // Never taken over: a firing that is merely slow could still prove, publish or
          // write the ledger. Only the owner removes a marker, once that firing is known dead.
          const age = (now.getTime() - new Date(marker.started).getTime()) / 3_600_000;
          const stale = age > FIRING_STALE_HOURS ? ` It is older than ${FIRING_STALE_HOURS} hours: ask the owner to remove hunt/${ctx.project}.firing.json once that firing is known to have ended.` : "";
          throw new Error(`the firing ${marker.token} holds the marker since ${marker.started}.${stale}`);
        }
        if (marker !== null) {
          io.out(`firing ${token} still holds hunt/${ctx.project}.firing.json`);
          return;
        }
        writeHuntFile(ctx.dataRepo, huntFiringFile(ctx.project), `${JSON.stringify({ token, started: now.toISOString() })}\n`);
        io.out(`firing ${token} holds hunt/${ctx.project}.firing.json; commit and push it before reading code`);
      });
      return;
    }
    case "map": {
      const ctx = context(args, io);
      const state = readHuntState(ctx.dataRepo, ctx.project) ?? emptyHuntState("");
      const { head, areas } = mapAt(ctx);
      io.out(`# ${areas.length} areas at ${head} (limit ${ctx.hunt.areaMaxLines} lines, ${ctx.hunt.exclude.length} exclude globs)`);
      for (const area of areas) {
        const entry = state.areas[area.key];
        io.out(`${area.key}\t${area.lines} lines\t${area.files.length} files\t${entry?.examinations ?? 0} examinations\tfactor ${areaFactor(state, area.key).toFixed(2)}`);
        if (one(args, "files") !== undefined) for (const file of area.files) io.out(`  ${file}`);
      }
      return;
    }
    case "next": {
      const ctx = context(args, io);
      const state = stateOf(ctx);
      requireMarker(ctx, required(args, "token"));
      const { head, files, areas } = mapAt(ctx);
      const seedText = one(args, "seed");
      const seed = seedText === undefined ? randomInt(0, 2 ** 32 - 1) : Number(seedText);
      if (!Number.isInteger(seed) || seed < 0) throw new Error("--seed must be a non-negative integer");
      const start = nextStart({
        state,
        areas,
        lenses: ctx.hunt.lenses,
        fileLines: new Map(files.map((file) => [file.path, file.lines])),
        excluded: (path) => excluded(path, ctx.hunt.exclude),
        maxLines: ctx.hunt.areaMaxLines,
        git: gitView(ctx.repo, head),
        seed,
      });
      const out = one(args, "out");
      if (out === undefined) io.out(JSON.stringify(start));
      else {
        writeFileSync(out, `${JSON.stringify(start)}\n`);
        io.out(`wrote the start to ${out}: ${describeStart(start)}`);
      }
      return;
    }
    case "record": {
      const ctx = context(args, io);
      const token = required(args, "token");
      const startFile = one(args, "start-file");
      const filed = Number(required(args, "filed"));
      if (!Number.isInteger(filed) || filed < 0) throw new Error("--filed must be a non-negative integer");
      const creditsFile = one(args, "credits-file");
      const credits = creditsFile === undefined ? [] : readCredits(creditsFile);
      const now = io.now();
      const today = now.toISOString().slice(0, 10);
      withHuntLock(ctx.dataRepo, ctx.project, () => {
        const state = stateOf(ctx);
        completeLedger(ctx, state, today);
        if ((state.recorded ?? []).includes(token)) {
          releaseMarker(ctx, token);
          io.out(`already recorded: firing ${token}`);
          return;
        }
        requireMarker(ctx, token);
        // Without a start (a firing that never reached the hunt step) nothing moves: the mark
        // and any partial commit stay as they are.
        const start: HuntStart =
          startFile === undefined
            ? { start: "none", head: resolveRef(ctx.repo, ctx.ref), baseMark: state.mark, basePartial: state.partial ?? null, baseRevision: state.revision ?? 0, newMark: state.mark, partial: state.partial ?? null }
            : readStart(startFile);
        if (start.baseRevision !== (state.revision ?? 0) || start.baseMark !== state.mark || JSON.stringify(start.basePartial) !== JSON.stringify(state.partial ?? null)) {
          throw new Error("the start no longer matches the state (another firing recorded since `next`); run `next` again");
        }
        const lens = one(args, "lens") ?? (start.start === "cell" ? start.lens : undefined);
        // Draws use the configured lenses; changed code may be read in any catalogue lens.
        if (lens !== undefined && !HUNT_LENSES.includes(lens as HuntLens)) throw new Error(`--lens "${lens}" is not one of ${HUNT_LENSES.join(", ")}`);
        const { areas } = mapAt({ ...ctx, ref: start.head });
        const next = applyRecord(state, { at: now.toISOString(), start, lens, credits, filed, areas });
        next.recorded = [...(state.recorded ?? []), token].slice(-RECORDED_TOKENS_KEPT);
        for (const credit of credits) {
          if (next.findings !== undefined && Object.hasOwn(next.findings, credit.candidate)) throw new Error(`candidate ${credit.candidate} was already credited`);
          next.findings = { ...next.findings, [credit.candidate]: { start: credit.start, lens: credit.lens, severity: credit.severity } };
        }
        const row: FiringRow = {
          date: today,
          token,
          commit: start.head.slice(0, 12),
          start: startLabel(start),
          lens: lens ?? "-",
          seed: start.start === "cell" ? String(start.seed) : "-",
          outcome: required(args, "outcome"),
          refs: one(args, "refs") ?? "-",
        };
        next.lastRow = row;
        // State first, holding the whole update and the ledger row; the ledger then follows
        // from it, here or, after an interruption, in the next command that writes.
        writeHuntState(ctx.dataRepo, ctx.project, next);
        completeLedger(ctx, next, today);
        releaseMarker(ctx, token);
        io.out(`recorded: mark ${next.mark.slice(0, 12)}, empty streak ${next.emptyStreak}, ${credits.length} credits`);
      });
      return;
    }
    case "uncredit": {
      const ctx = context(args, io);
      const finding = required(args, "candidate");
      if (!CANDIDATE_ID.test(finding)) throw new Error(`--candidate: "${finding}" is not a candidate id`);
      withHuntLock(ctx.dataRepo, ctx.project, () => {
        const state = stateOf(ctx);
        completeLedger(ctx, state, io.now().toISOString().slice(0, 10));
        const credit = state.findings !== undefined && Object.hasOwn(state.findings, finding) ? state.findings[finding] : undefined;
        if (credit === undefined) {
          io.out(`no credit recorded for ${finding}; nothing to take back`);
          return;
        }
        if (credit.uncredited !== undefined) {
          io.out(`already taken back for ${finding} on ${credit.uncredited}`);
          return;
        }
        addPoints(state, credit, -1);
        credit.uncredited = io.now().toISOString().slice(0, 10);
        state.revision = (state.revision ?? 0) + 1;
        writeHuntState(ctx.dataRepo, ctx.project, state);
        io.out(`took back ${SEVERITY_POINTS[credit.severity]} points from ${credit.start}|${credit.lens} (${finding})`);
      });
      return;
    }
    default:
      throw new Error(`unknown command ${args.command}\n${USAGE}`);
  }
}
