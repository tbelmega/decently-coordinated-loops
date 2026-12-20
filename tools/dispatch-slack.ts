import { attention } from "./notify/slack.ts";
// The status message central dispatch sends its owner after a run: what the run's journal
// events and output say, in plain words. Pure: dispatch-slack-run.ts runs the tick and sends.
import type { ClaimedEvent, JournalEvent, OutcomeEvent } from "./dispatch-journal.ts";

export interface DispatchSlackConfig {
  /** The owner's Slack user ID. Never a channel: a report names every project's work. */
  user: string;
  tokenFile: string;
}

/** Validates `loops.json → dispatch.slack`; throws a message naming the offending key. */
export function parseDispatchSlack(raw: unknown): DispatchSlackConfig | undefined {
  if (raw === undefined) return undefined;
  const label = "dispatch.slack";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${label} must be an object`);
  const { user, tokenFile, ...rest } = raw as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) throw new Error(`${label}.${unknown} is not a recognized key (expected user, tokenFile)`);
  if (typeof user !== "string" || !/^[UW][A-Z0-9]{6,}$/.test(user)) throw new Error(`${label}.user must be a Slack user ID (U... or W...)`);
  if (typeof tokenFile !== "string" || !/^(~\/|\/)./.test(tokenFile)) throw new Error(`${label}.tokenFile must be an absolute or ~/ path`);
  return { user, tokenFile };
}

/** How long a run may take before it is stopped and reported. */
export const RUN_LIMIT_MINUTES = 25;

const MAX_LINE = 200;
const MAX_MESSAGE = 3500;

/** Text without the credentials that Git, SSH and HTTP diagnostics can carry. */
export function redact(text: string): string {
  return text
    // Only a URL with no place for a credential is kept.
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s@?#]*[@?#]\S*/gi, "$1***")
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 ***")
    .replace(/\b(?:xox[a-z]-|gh[a-z]_|github_pat_)[A-Za-z0-9_-]+/g, "***");
}

/** One line fit for a message: no credentials, no control characters, not too long. */
export function cleanLine(text: string): string {
  const clean = redact(text.replace(/[\u0000-\u001f\u007f]+/g, " ")).trim();
  return clean.length > MAX_LINE ? `${clean.slice(0, MAX_LINE - 3)}...` : clean;
}

export interface StatusItem {
  title: string;
  nextActor: string;
  awaiting?: string;
  snoozedUntil?: string;
}

export interface StatusInput {
  start: Date;
  end: Date;
  exitCode: number;
  /** The run was stopped at the time limit. */
  timedOut: boolean;
  /** Dispatch is paused now that the run has ended. */
  paused: boolean;
  /** What the tick printed, stdout and stderr. */
  output: string;
  /** The part of it that came from stderr. */
  stderr: string;
  /** The activity journal's events, of any time. */
  events: JournalEvent[];
  /** The board item, or null when there is none or it cannot be read. */
  item(slug: string): StatusItem | null;
  /** Defaults to the host's. */
  timeZone?: string;
}

const AWAITED: Record<string, string> = {
  unblock: "to unblock it",
  "review-merge": "your review and merge",
  deliver: "your delivery",
  accept: "your acceptance",
  approve: "your approval",
  decide: "your decision",
};

const SECTIONS = ["Needs you", "Moved forward", "Snoozed", "Revived", "Started", "Problems"] as const;
type Section = (typeof SECTIONS)[number];

/** Lines of the tick about one item: `<WORD> <slug> <what happened>`. */
const ITEM_PROBLEMS: [RegExp, string][] = [
  [/^START (\S+) ((?:failed|held|outcome unknown): .*)$/, "start "],
  [/^UNREACHABLE (\S+) (.*)$/, ""],
  [/^SEND (\S+) (failed: .*)$/, "sending its work "],
  [/^RESUME (\S+) (failed: .*)$/, "resuming it "],
  [/^REVIVE (\S+) (failed: .*)$/, "reviving it "],
  [/^MODE (\S+) (.*)$/, ""],
  [/^WARN (?:park|release|snooze) (\S+): (.*)$/, ""],
];

/** One label for the whole run, independent of event order and message truncation.
 * Failure, problems or any owner action outrank approval and decision requests.
 * Only routine updates are FYI. Keep each item in its first applicable section. */
export function buildStatus(input: StatusInput): string {
  const { output } = input;
  const lines = output.split(/\r?\n/);
  const failed = input.timedOut || input.exitCode !== 0;
  const sections = new Map<Section, string[]>(SECTIONS.map((name) => [name, []]));
  const add = (section: Section, text: string) => sections.get(section)!.push(text);

  const hunt = (slug: string) => (slug.startsWith("hunt:") ? slug.slice("hunt:".length) : null);
  const name = (slug: string): string => {
    const project = hunt(slug);
    return cleanLine(project !== null ? `Bug hunt: ${project}` : input.item(slug)?.title || slug);
  };
  const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: input.timeZone });

  // What the tick printed: confirmed starts, and problems of one item or of none.
  const started = new Map<string, string>();
  const itemProblems = new Map<string, string>();
  const problems: string[] = [];
  for (const line of lines) {
    const start = /^STARTED (\S+) worker=(\S+)/.exec(line);
    if (start) started.set(start[1]!, `on ${start[2]!}`);
    // A start of an earlier run whose answer was lost.
    const adopted = /^OBSERVE (\S+) adopt /.exec(line);
    if (adopted && !started.has(adopted[1]!)) started.set(adopted[1]!, "found running");
    const worker = /^WORKER (\S+) .* unreachable(?: \(|$)/.exec(line);
    if (worker) problems.push(cleanLine(`${worker[1]} is unreachable`));
    const own = ITEM_PROBLEMS.flatMap(([pattern, lead]) => {
      const match = pattern.exec(line);
      return match ? [{ slug: match[1]!, text: cleanLine(`${name(match[1]!)}: ${lead}${match[2]}`) }] : [];
    })[0];
    if (own && !itemProblems.has(own.slug)) itemProblems.set(own.slug, own.text);
    if (!own && line.startsWith("WARN ")) problems.push(cleanLine(line.slice("WARN ".length)));
  }

  // A run refused the lock did nothing: the events of that time are another run's.
  const refused = /^ERROR=another sync, tick or pause holds the data repo lock/m.test(output);
  const events = input.events.filter((event) => !refused && Date.parse(event.ts) >= input.start.getTime() && Date.parse(event.ts) <= input.end.getTime());
  const listed = new Set<string>();
  const list = (slug: string, section: Section, text: string) => {
    if (listed.has(slug)) return;
    listed.add(slug);
    add(section, text);
  };
  const outcomes = events.filter((event): event is OutcomeEvent => event.event === "outcome");

  let ownerAction = false;
  for (const event of outcomes) {
    const item = input.item(event.slug);
    if (item?.nextActor !== "owner") continue;
    if (item.awaiting !== "decide" && item.awaiting !== "approve") ownerAction = true;
    list(event.slug, "Needs you", `${name(event.slug)} (${AWAITED[item.awaiting ?? ""] ?? "your turn"})`);
  }
  for (const event of outcomes) {
    const project = hunt(event.slug);
    if (event.result === "completed") list(event.slug, "Moved forward", `Bug hunt finished: ${cleanLine(project ?? event.slug)}`);
    else if (event.result === "advanced") list(event.slug, "Moved forward", `${name(event.slug)} (${event.stateAfter ? `${event.stateBefore} → ${event.stateAfter}` : "left the board"})`);
  }
  for (const event of outcomes) {
    if (event.result !== "hold" && event.result !== "parked") continue;
    // Without one in the event, the owner set the deadline during the run.
    const until = event.snoozedUntil ?? input.item(event.slug)?.snoozedUntil;
    list(event.slug, "Snoozed", `${name(event.slug)} (${until ? `until ${day(until)}` : "no date"})`);
  }
  for (const event of events) {
    if (event.event === "revived") list(event.slug, "Revived", `${name(event.slug)} (now ${event.to})`);
  }
  const isClaim = (event: JournalEvent): event is ClaimedEvent => event.event === "claimed";
  // A claim only reserves an item; the tick prints a start once it is confirmed, which can be
  // a run later.
  for (const [slug, where] of started) {
    if (itemProblems.has(slug)) continue;
    const kind = hunt(slug) === null ? events.filter(isClaim).findLast((event) => event.slug === slug)?.kind : undefined;
    list(slug, "Started", `${name(slug)} (${cleanLine(kind ? `${kind} ${where}` : where)})`);
  }
  for (const [slug, text] of itemProblems) list(slug, "Problems", text);
  for (const event of outcomes) {
    if (event.result === "interrupted") list(event.slug, "Problems", `${name(event.slug)}: the run was interrupted`);
    else if (event.result === "released") list(event.slug, "Problems", `${name(event.slug)}: released without starting`);
  }

  for (const event of events.filter(isClaim)) list(event.slug, "Problems", `${name(event.slug)}: claimed, start not confirmed`);

  const errors = lines.flatMap((line) => {
    const match = /^ERROR=(.*)$/.exec(line) ?? /^((?:error|\w*Error): .*)$/.exec(line);
    return match ? [cleanLine(match[1]!)] : [];
  });
  if (failed && !input.timedOut && errors.length === 0) {
    const complaint = input.stderr.split(/\r?\n/).find((line) => line.trim() !== "" && !/^(usage:|WARN )/.test(line));
    if (complaint !== undefined) errors.push(cleanLine(complaint));
  }
  for (const problem of new Set(failed ? problems : [...errors, ...problems])) add("Problems", problem);

  const time = input.start.toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: input.timeZone }).replace(/ /g, " ");
  const paused = input.paused ? " (paused)" : "";
  const label = failed || ownerAction || sections.get("Problems")!.length ? attention.action
    : sections.get("Needs you")!.length ? attention.decision : attention.info;
  const result: string[] = [`${label}\n*Central Dispatch, ${time}${paused}*`];
  if (failed) {
    result.push(`*Run failed* (${input.timedOut ? `stopped after ${RUN_LIMIT_MINUTES} minutes` : `exit code ${input.exitCode}`})`);
    result.push(...errors.map((error) => `• ${error}`));
  } else if (SECTIONS.every((section) => section === "Problems" || sections.get(section)!.length === 0)) {
    const jobs = /^DISPATCHED=(\d+)/m.exec(output)?.[1];
    result.push(jobs === undefined ? "Nothing changed." : `Nothing changed, ${jobs} ${jobs === "1" ? "job" : "jobs"} running.`);
  }
  for (const section of SECTIONS) {
    const entries = sections.get(section)!;
    if (entries.length) result.push(`*${section}*`, ...entries.map((entry) => `• ${entry}`));
  }
  return cut(result);
}

/** The lines as one message, cut where it gets too long. */
function cut(lines: string[]): string {
  const whole = lines.join("\n");
  if (whole.length <= MAX_MESSAGE) return whole;
  const kept: string[] = [];
  let length = 0;
  // Leaves room for the closing count.
  for (const line of lines) {
    if (length + line.length + 1 > MAX_MESSAGE - 40) break;
    kept.push(line);
    length += line.length + 1;
  }
  const missing = lines.slice(kept.length).filter((line) => line.startsWith("• ")).length;
  return [...kept, `...and ${missing} more`].join("\n");
}
