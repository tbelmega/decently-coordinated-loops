// The activity journal of central dispatch: `dispatch-journal.jsonl` at the data repo root,
// one JSON object per line, append-only. Each event has an id (`<token>:<event>`, or
// `revive:<slug>:<ts>` for a revival) so a retried write skips what is already there and a
// reader counts an event once. Best effort, at most once: an event whose write fails stays
// missing. Pure: the run decides when the text is committed.
import type { RunResult } from "./dispatch-snooze.ts";
import { CANONICAL_STATES, parseIsoDateTime, SNOOZE_RESTORE_STATES } from "./types.ts";

export const JOURNAL_FILE = "dispatch-journal.jsonl";

export interface ClaimedEvent {
  id: string;
  event: "claimed";
  ts: string;
  token: string;
  /** The item's slug, or `hunt:<project>` for a hunt. */
  slug: string;
  project: string;
  kind: string;
  worker: string;
  lane: string;
  executor: string;
  /** The item's state before the claim; empty for a hunt. */
  state: string;
}

export interface RevivedEvent {
  id: string;
  event: "revived";
  ts: string;
  slug: string;
  from: "blocked";
  to: string;
}

export interface OutcomeEvent {
  id: string;
  event: "outcome";
  ts: string;
  token: string;
  slug: string;
  result: RunResult;
  /** The item's state before the claim; empty for a hunt. */
  stateBefore: string;
  /** The item's state when the run ended; empty for a hunt or an item no longer on the board. */
  stateAfter: string;
  snoozedUntil?: string;
}

export type JournalEvent = ClaimedEvent | RevivedEvent | OutcomeEvent;

export function claimedEvent(fields: Omit<ClaimedEvent, "id" | "event">): ClaimedEvent {
  return { id: `${fields.token}:claimed`, event: "claimed", ...fields };
}

export function revivedEvent(fields: { ts: string; slug: string; to: string }): RevivedEvent {
  return { id: `revive:${fields.slug}:${fields.ts}`, event: "revived", ts: fields.ts, slug: fields.slug, from: "blocked", to: fields.to };
}

export function outcomeEvent(fields: Omit<OutcomeEvent, "id" | "event">): OutcomeEvent {
  const { snoozedUntil, ...rest } = fields;
  const event: OutcomeEvent = { id: `${fields.token}:outcome`, event: "outcome", ...rest };
  if (snoozedUntil !== undefined) event.snoozedUntil = snoozedUntil;
  return event;
}

const RESULTS = new Set<string>(["advanced", "hold", "parked", "interrupted", "released", "completed"]);
const KINDS = new Set<string>(["verify", "merge", "build", "hunt"]);
const EXECUTORS = new Set<string>(["t3", "codex-cli", "claude-cli"]);
const TOKEN = /^d-[0-9a-f]{8}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

/** Why a parsed line is not a journal event, or null when it is one. Every field an event
 * kind carries is checked, so a damaged line is reported instead of counted, and never
 * takes an id a valid line needs. */
function eventProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "not a JSON object";
  const record = value as Record<string, unknown>;
  const strings = (...keys: string[]) => keys.find((key) => typeof record[key] !== "string");
  const common = strings("id", "event", "ts", "slug");
  if (common) return `${common} is missing or not a string`;
  if (!ISO_UTC.test(record.ts as string) || !parseIsoDateTime(record.ts as string, true)) return "ts is not an ISO UTC time";
  let absent: string | undefined;
  switch (record.event) {
    case "claimed":
      absent = strings("token", "project", "kind", "worker", "lane", "executor", "state");
      break;
    case "revived":
      absent = strings("from", "to");
      break;
    case "outcome":
      absent = strings("token", "result", "stateBefore", "stateAfter");
      break;
    default:
      return "event is not claimed, revived or outcome";
  }
  if (absent) return `${absent} is missing or not a string`;
  return valueProblem(record as unknown as JournalEvent);
}

/** A board state, or empty where the event has none (a hunt, an item off the board). */
function isState(value: string): boolean {
  return value === "" || CANONICAL_STATES.has(value);
}

/** Why a field of a complete event has a value dispatch never writes there, or null. */
function valueProblem(event: JournalEvent): string | null {
  const id = event.event === "revived" ? `revive:${event.slug}:${event.ts}` : `${event.token}:${event.event}`;
  if (event.id !== id) return "id does not match the event";
  if (event.event === "revived") {
    if (event.from !== "blocked") return 'from is not "blocked"';
    return (SNOOZE_RESTORE_STATES as readonly string[]).includes(event.to) ? null : "to is not a state dispatch restores";
  }
  if (!TOKEN.test(event.token)) return "token is not a claim token";
  if (event.event === "claimed") {
    if (!KINDS.has(event.kind)) return "kind is not a dispatch kind";
    if (!EXECUTORS.has(event.executor)) return "executor is not a dispatch executor";
    return isState(event.state) ? null : "state is not a board state";
  }
  if (!RESULTS.has(event.result)) return "result is not a known outcome";
  if (!isState(event.stateBefore)) return "stateBefore is not a board state";
  if (!isState(event.stateAfter)) return "stateAfter is not a board state";
  const until: unknown = event.snoozedUntil;
  if (until !== undefined && (typeof until !== "string" || !parseIsoDateTime(until, true))) return "snoozedUntil is not an ISO date-time";
  return null;
}

function isEvent(value: unknown): value is JournalEvent {
  return eventProblem(value) === null;
}

export interface ParsedJournal {
  /** Each id once, in file order. */
  events: JournalEvent[];
  /** Lines that are not an event, by 1-based line number. */
  malformed: { line: number; reason: string }[];
}

export function parseJournal(text: string): ParsedJournal {
  const events: JournalEvent[] = [];
  const malformed: ParsedJournal["malformed"] = [];
  const seen = new Set<string>();
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // A fixed message: the parser's own text would echo the line's content.
      malformed.push({ line: index + 1, reason: "not valid JSON" });
      return;
    }
    const problem = eventProblem(value);
    if (problem) {
      malformed.push({ line: index + 1, reason: problem });
      return;
    }
    if (!isEvent(value)) return;
    if (seen.has(value.id)) return;
    seen.add(value.id);
    events.push(value);
  });
  return { events, malformed };
}

/** The journal text with each event whose id is not yet in it appended. */
export function appendJournal(existing: string | null, events: readonly JournalEvent[]): { text: string; added: number } {
  let text = existing ?? "";
  if (text !== "" && !text.endsWith("\n")) text += "\n";
  const seen = new Set(parseJournal(text).events.map((event) => event.id));
  let added = 0;
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    text += `${JSON.stringify(event)}\n`;
    added++;
  }
  return { text, added };
}
