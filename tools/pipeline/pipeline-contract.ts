// The status contract a project's `pipeline.<project>.statusCommand` prints on stdout. Version 1:
//
//   { "version": 1, "pipelines": [ { "name", "runId", "branch", "state", "sha",
//     "failedPhase"?, "summary"?, "logUrl"?, "claimedBy"? } ] }
//
// Everything in it is data from outside the board. Nothing here is ever run as a command, and
// every field that ends up in a file name or a board item has a strict grammar.

export const PIPELINE_STATES = ["green", "red", "running", "unknown"] as const;
export type PipelineState = (typeof PIPELINE_STATES)[number];

export interface PipelineRun {
  /** The pipeline's name: `[a-z0-9-]{1,40}`. */
  name: string;
  /** The run's identifier, unique within the pipeline: `[A-Za-z0-9._-]{1,80}`. */
  runId: string;
  branch: string;
  state: PipelineState;
  /** The run's commit: 40 lowercase hex characters. */
  sha: string;
  /** Red runs: the phase that failed, `[a-z0-9-]{1,40}`. */
  failedPhase?: string;
  /** Red runs (required): one line describing the failure. */
  summary?: string;
  /** Red runs (required): an http(s) URL of the failing run's log. */
  logUrl?: string;
  /** Who has said they are fixing the run, if anyone. */
  claimedBy?: string;
}

export interface PipelineStatus {
  version: 1;
  pipelines: PipelineRun[];
}

const NAME = /^[a-z0-9-]{1,40}$/;
const RUN_ID = /^[A-Za-z0-9._-]{1,80}$/;
const SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const RUN_KEYS = ["name", "runId", "branch", "state", "sha", "failedPhase", "summary", "logUrl", "claimedBy"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneLine(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max || /[\r\n]/.test(value)) {
    throw new Error(`${label} must be one non-empty line of at most ${max} characters`);
  }
  return value.trim();
}

function parseRun(raw: unknown, label: string): PipelineRun {
  if (!isRecord(raw)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!RUN_KEYS.includes(key)) throw new Error(`${label}: unknown key "${key}"`);
  }
  const { name, runId, branch, state, sha } = raw;
  if (typeof name !== "string" || !NAME.test(name)) throw new Error(`${label}.name must match [a-z0-9-]{1,40}`);
  if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error(`${label}.runId must match [A-Za-z0-9._-]{1,80}`);
  if (typeof branch !== "string" || !BRANCH.test(branch)) throw new Error(`${label}.branch must be a branch name`);
  if (typeof state !== "string" || !(PIPELINE_STATES as readonly string[]).includes(state)) {
    throw new Error(`${label}.state must be one of ${PIPELINE_STATES.join(", ")}`);
  }
  if (typeof sha !== "string" || !SHA.test(sha)) throw new Error(`${label}.sha must be 40 lowercase hex characters`);
  const run: PipelineRun = { name, runId, branch, state: state as PipelineState, sha };
  if (state === "red") {
    if (typeof raw.failedPhase !== "string" || !NAME.test(raw.failedPhase)) {
      throw new Error(`${label}.failedPhase is required for a red run and must match [a-z0-9-]{1,40}`);
    }
    run.failedPhase = raw.failedPhase;
  } else if (raw.failedPhase !== undefined) {
    throw new Error(`${label}.failedPhase belongs to red runs only`);
  }
  if (state === "red") {
    // The fixing agent needs both to classify the failure.
    if (raw.summary === undefined) throw new Error(`${label}.summary is required for a red run`);
    if (raw.logUrl === undefined) throw new Error(`${label}.logUrl is required for a red run`);
  }
  if (raw.summary !== undefined) run.summary = oneLine(raw.summary, `${label}.summary`, 300);
  if (raw.logUrl !== undefined) {
    const url = oneLine(raw.logUrl, `${label}.logUrl`, 500);
    if (!/^https?:\/\/\S+$/.test(url)) throw new Error(`${label}.logUrl must be an http(s) URL without spaces`);
    run.logUrl = url;
  }
  if (raw.claimedBy !== undefined) run.claimedBy = oneLine(raw.claimedBy, `${label}.claimedBy`, 200);
  return run;
}

/** Parses the status command's stdout. Throws a message naming the offending field. */
export function parsePipelineStatus(text: string): PipelineStatus {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("the status output is not JSON");
  }
  if (!isRecord(raw)) throw new Error("the status output must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (key !== "version" && key !== "pipelines") throw new Error(`the status output has an unknown key "${key}"`);
  }
  if (raw.version !== 1) throw new Error(`status contract version ${JSON.stringify(raw.version)} is not supported (expected 1)`);
  if (!Array.isArray(raw.pipelines)) throw new Error("pipelines must be an array");
  const pipelines = raw.pipelines.map((run, index) => parseRun(run, `pipelines[${index}]`));
  const names = new Set<string>();
  for (const run of pipelines) {
    if (names.has(run.name)) throw new Error(`pipeline "${run.name}" is listed twice`);
    names.add(run.name);
  }
  return { version: 1, pipelines };
}
