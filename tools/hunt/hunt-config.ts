// The optional `hunt` section of loops.json: per project, how the scheduled bug hunt runs
// (the loops-hunt skill, `cli-hunt.ts`, and the `hunt` kind of central dispatch). Pure - no
// IO. Validation fails closed on unknown keys and names the offending field, because a typo
// that silently fell back to a default would look exactly like a limit that was honored.

/** The ways of looking a firing can be given. Each is described in the loops-hunt skill. */
export const HUNT_LENSES = ["logic-and-state", "adversarial-input", "previous-release-state"] as const;
export type HuntLens = (typeof HUNT_LENSES)[number];

export interface HuntIssuesConfig {
  /** "Org/repo" the hunt files GitHub issues in. */
  github: string;
  labels: string[];
}

export interface HuntTrustedConfig {
  /** GitHub logins whose comments may direct the work on a finding. */
  github: string[];
  /** Slack user IDs whose replies may do the same. */
  slack: string[];
}

export interface HuntSlackConfig {
  /** Independent opt-in for the combined weekly channel report. */
  weekly?: boolean;
  decisionRecipients?: string[];
  /** Channel ID, not its name. */
  channel: string;
  /** File holding the bot token, on the host the hunt runs on. */
  tokenFile: string;
}

export interface HuntConfig {
  /** Gates only scheduled starts by central dispatch, never an attended run. */
  enabled: boolean;
  everyHours: number;
  /** Ceiling for the backoff interval after empty firings. */
  maxBackoffHours: number;
  /** The dispatch lane a scheduled hunt thread runs on. */
  lane: string;
  /** Published findings whose fix is not merged; at this count filing stops. */
  maxOpenFindings: number;
  maxProofsPerFiring: number;
  /** Size limit of one area, in lines of its own files. */
  areaMaxLines: number;
  lenses: HuntLens[];
  /** Globs of tracked files the map leaves out. */
  exclude: string[];
  issues: HuntIssuesConfig;
  trusted: HuntTrustedConfig;
  /** Absent means the hunt does not use Slack. */
  slack?: HuntSlackConfig;
}

export const HUNT_DEFAULTS = {
  enabled: false,
  everyHours: 5,
  maxBackoffHours: 168,
  maxOpenFindings: 5,
  maxProofsPerFiring: 3,
  areaMaxLines: 3000,
} as const;

const KEYS = [
  "enabled",
  "everyHours",
  "maxBackoffHours",
  "lane",
  "maxOpenFindings",
  "maxProofsPerFiring",
  "areaMaxLines",
  "lenses",
  "exclude",
  "issues",
  "trusted",
  "slack",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`${label}.${key} is not a recognized key (expected one of ${allowed.join(", ")})`);
  }
}

function positiveInteger(value: unknown, label: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`${label} must be an integer >= 1`);
  return value;
}

function stringList(value: unknown, label: string, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.trim() !== "")) {
    throw new Error(`${label} must be a list of non-empty strings`);
  }
  return [...value] as string[];
}

function validateBlock(raw: unknown, label: string): HuntConfig {
  if (!isRecord(raw)) throw new Error(`${label} must be an object`);
  rejectUnknownKeys(raw, KEYS, label);

  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") throw new Error(`${label}.enabled must be a boolean`);
  if (typeof raw.lane !== "string" || !/^[a-z0-9]+$/.test(raw.lane)) {
    throw new Error(`${label}.lane must name a dispatch lane (lowercase letters and digits)`);
  }

  if (!isRecord(raw.issues)) throw new Error(`${label}.issues is required: an object with github and labels`);
  rejectUnknownKeys(raw.issues, ["github", "labels"], `${label}.issues`);
  if (typeof raw.issues.github !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw.issues.github)) {
    throw new Error(`${label}.issues.github must be "Org/repo"`);
  }
  const issues: HuntIssuesConfig = {
    github: raw.issues.github,
    labels: stringList(raw.issues.labels, `${label}.issues.labels`, []),
  };

  let trusted: HuntTrustedConfig = { github: [], slack: [] };
  if (raw.trusted !== undefined) {
    if (!isRecord(raw.trusted)) throw new Error(`${label}.trusted must be an object`);
    rejectUnknownKeys(raw.trusted, ["github", "slack"], `${label}.trusted`);
    trusted = {
      github: stringList(raw.trusted.github, `${label}.trusted.github`, []),
      slack: stringList(raw.trusted.slack, `${label}.trusted.slack`, []),
    };
    for (const [index, user] of trusted.slack.entries()) {
      // Without the value: it could be a token pasted into the wrong field.
      if (!/^[UW][A-Z0-9]{6,}$/.test(user)) throw new Error(`${label}.trusted.slack[${index}] is not a Slack user ID (U... or W...)`);
    }
  }

  let slack: HuntSlackConfig | undefined;
  if (raw.slack !== undefined) {
    if (!isRecord(raw.slack)) throw new Error(`${label}.slack must be an object`);
    rejectUnknownKeys(raw.slack, ["channel", "tokenFile", "weekly", "decisionRecipients"], `${label}.slack`);
    const { channel, tokenFile, weekly } = raw.slack;
    if (weekly !== undefined && typeof weekly !== "boolean") throw new Error(`${label}.slack.weekly must be a boolean`);
    if (typeof channel !== "string" || !/^[CG][A-Z0-9]{6,}$/.test(channel)) {
      throw new Error(`${label}.slack.channel must be a Slack channel ID (C... or G...), not its name`);
    }
    if (typeof tokenFile !== "string" || !/^(~\/|\/)./.test(tokenFile)) {
      throw new Error(`${label}.slack.tokenFile must be an absolute or ~/ path`);
    }
    slack = { channel, tokenFile, ...(weekly === undefined ? {} : { weekly }) };
    if (raw.slack.decisionRecipients !== undefined) {
      slack.decisionRecipients = stringList(raw.slack.decisionRecipients, `${label}.slack.decisionRecipients`, []);
      for (const [index, id] of slack.decisionRecipients.entries()) {
        if (!/^[UW][A-Z0-9]{6,}$/.test(id)) throw new Error(`${label}.slack.decisionRecipients[${index}] is not a Slack user ID`);
      }
    }
  }

  const lenses = stringList(raw.lenses, `${label}.lenses`, [...HUNT_LENSES]);
  if (lenses.length === 0) throw new Error(`${label}.lenses must name at least one lens`);
  for (const lens of lenses) {
    if (!HUNT_LENSES.includes(lens as HuntLens)) throw new Error(`${label}.lenses: "${lens}" is not one of ${HUNT_LENSES.join(", ")}`);
  }

  const exclude = stringList(raw.exclude, `${label}.exclude`, []);
  for (const pattern of exclude) {
    if (pattern.startsWith("/") || pattern.split("/").includes("..")) {
      throw new Error(`${label}.exclude: "${pattern}" must be a repository-relative glob`);
    }
  }

  const everyHours = positiveInteger(raw.everyHours, `${label}.everyHours`, HUNT_DEFAULTS.everyHours);
  const maxBackoffHours = positiveInteger(raw.maxBackoffHours, `${label}.maxBackoffHours`, HUNT_DEFAULTS.maxBackoffHours);
  if (maxBackoffHours < everyHours) throw new Error(`${label}.maxBackoffHours must be >= everyHours`);

  return {
    enabled: raw.enabled ?? HUNT_DEFAULTS.enabled,
    everyHours,
    maxBackoffHours,
    lane: raw.lane,
    maxOpenFindings: positiveInteger(raw.maxOpenFindings, `${label}.maxOpenFindings`, HUNT_DEFAULTS.maxOpenFindings),
    maxProofsPerFiring: positiveInteger(raw.maxProofsPerFiring, `${label}.maxProofsPerFiring`, HUNT_DEFAULTS.maxProofsPerFiring),
    areaMaxLines: positiveInteger(raw.areaMaxLines, `${label}.areaMaxLines`, HUNT_DEFAULTS.areaMaxLines),
    lenses: [...new Set(lenses)] as HuntLens[],
    exclude,
    issues,
    trusted,
    ...(slack === undefined ? {} : { slack }),
  };
}

/** Validates the raw `hunt` value against the registered project names and fills defaults.
 * Throws a message naming the offending field. */
export function validateHuntConfig(raw: unknown, projects: readonly string[]): Record<string, HuntConfig> {
  if (!isRecord(raw)) throw new Error("hunt must be an object keyed by project name");
  const result: Record<string, HuntConfig> = {};
  for (const [project, block] of Object.entries(raw)) {
    if (!projects.includes(project)) throw new Error(`hunt.${project}: "${project}" is not a project under projects`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(project)) {
      throw new Error(`hunt.${project}: a hunted project's name must be lowercase letters, digits and hyphens (it names files under hunt/)`);
    }
    result[project] = validateBlock(block, `hunt.${project}`);
  }
  return result;
}
