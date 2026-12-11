// The `pipeline` section of loops.json: per project, the command that reports its CI
// pipelines in the status contract (pipeline-contract.ts), and what central dispatch does
// with a red run. Validation only; the watch itself is pipeline-watch.ts.

export interface PipelineSlackConfig {
  /** The channel's ID, never its name. */
  channel: string;
  /** Absolute or `~/` path of the bot token file (mode 600). */
  tokenFile: string;
}

export interface PipelineConfig {
  enabled: boolean;
  /** Shell text run on the control host through its login shell; prints the status contract. */
  statusCommand: string;
  /** Shell text with `{pipeline}`, `{sha}`, `{run}` and `{item}` placeholders, each replaced by a
   * shell-quoted value; run once after a fix item is filed, to mark the run as taken. */
  claimCommand?: string;
  everyMinutes: number;
  timeoutSeconds: number;
  slack?: PipelineSlackConfig;
}

export const PIPELINE_DEFAULTS = { enabled: true, everyMinutes: 10, timeoutSeconds: 30 } as const;

const KEYS = ["enabled", "statusCommand", "claimCommand", "everyMinutes", "timeoutSeconds", "slack"] as const;
const PLACEHOLDERS = ["pipeline", "sha", "run", "item"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label}: unknown key "${key}"`);
  }
}

function positiveInteger(value: unknown, label: string, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${label} must be an integer from 1 to ${max}`);
  }
  return value;
}

function command(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string`);
  if (value.includes("\n")) throw new Error(`${label} must be one line`);
  return value;
}

function validateBlock(raw: unknown, label: string): PipelineConfig {
  if (!isRecord(raw)) throw new Error(`${label} must be an object`);
  rejectUnknownKeys(raw, KEYS, label);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") throw new Error(`${label}.enabled must be a boolean`);

  const config: PipelineConfig = {
    enabled: raw.enabled ?? PIPELINE_DEFAULTS.enabled,
    statusCommand: command(raw.statusCommand, `${label}.statusCommand`),
    everyMinutes: positiveInteger(raw.everyMinutes, `${label}.everyMinutes`, PIPELINE_DEFAULTS.everyMinutes, 1440),
    timeoutSeconds: positiveInteger(raw.timeoutSeconds, `${label}.timeoutSeconds`, PIPELINE_DEFAULTS.timeoutSeconds, 600),
  };

  if (raw.claimCommand !== undefined) {
    const claim = command(raw.claimCommand, `${label}.claimCommand`);
    for (const match of claim.matchAll(/\{([^}]*)\}/g)) {
      if (!(PLACEHOLDERS as readonly string[]).includes(match[1]!)) {
        throw new Error(`${label}.claimCommand: unknown placeholder {${match[1]}} (allowed: ${PLACEHOLDERS.map((p) => `{${p}}`).join(", ")})`);
      }
    }
    config.claimCommand = claim;
  }

  if (raw.slack !== undefined) {
    if (!isRecord(raw.slack)) throw new Error(`${label}.slack must be an object`);
    rejectUnknownKeys(raw.slack, ["channel", "tokenFile"], `${label}.slack`);
    const { channel, tokenFile } = raw.slack;
    if (typeof channel !== "string" || !/^[CG][A-Z0-9]{6,}$/.test(channel)) {
      throw new Error(`${label}.slack.channel must be a Slack channel ID (C... or G...), not its name`);
    }
    if (typeof tokenFile !== "string" || !/^(~\/|\/)./.test(tokenFile)) {
      throw new Error(`${label}.slack.tokenFile must be an absolute or ~/ path`);
    }
    config.slack = { channel, tokenFile };
  }
  return config;
}

/** Validates the raw `pipeline` value against the registered project names and fills
 * defaults. Throws a message naming the offending field. */
export function validatePipelineConfig(raw: unknown, projects: readonly string[]): Record<string, PipelineConfig> {
  if (!isRecord(raw)) throw new Error("pipeline must be an object keyed by project name");
  const result: Record<string, PipelineConfig> = {};
  for (const [project, block] of Object.entries(raw)) {
    if (!projects.includes(project)) throw new Error(`pipeline.${project}: "${project}" is not a project under projects`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(project)) {
      throw new Error(`pipeline.${project}: a watched project's name must be lowercase letters, digits and hyphens (it names files under pipeline/)`);
    }
    result[project] = validateBlock(block, `pipeline.${project}`);
  }
  return result;
}
