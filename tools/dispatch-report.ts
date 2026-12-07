// What central dispatch did in a time window, read from its activity journal
// (dispatch-journal.ts). Pure: cli-dispatch-report.ts reads the file and prints.
import { parseJournal, type ClaimedEvent, type OutcomeEvent, type RevivedEvent } from "./dispatch-journal.ts";
import { parseIsoDateTime } from "./types.ts";

/** An item dispatched this often in one window is marked: it keeps coming back. */
export const REPEAT_THRESHOLD = 3;

const RELATIVE = /^([1-9]\d*)([hd])$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A window bound: `24h` or `10d` back from now, or a date at 00:00 UTC. */
export function parseWindowBound(text: string, now: Date): Date {
  const relative = RELATIVE.exec(text);
  if (relative) {
    const bound = new Date(now.getTime() - Number(relative[1]) * (relative[2] === "h" ? 3_600_000 : 86_400_000));
    if (!Number.isNaN(bound.getTime())) return bound;
  }
  const date = DATE.test(text) ? parseIsoDateTime(text) : null;
  if (date) return date;
  throw new Error(`"${text}" is not a window bound: use 24h, 10d or YYYY-MM-DD`);
}

export interface DispatchReport {
  since: string;
  until: string;
  advanced: { slug: string; from: string; to: string; ts: string }[];
  holds: { slug: string; until?: string; ts: string }[];
  parks: { slug: string; from: string; until?: string; ts: string }[];
  revivals: { slug: string; to: string; ts: string }[];
  interrupted: { slug: string; ts: string }[];
  released: { slug: string; ts: string }[];
  huntsCompleted: { slug: string; ts: string }[];
  /** Claims per item, most first. */
  dispatches: { slug: string; count: number; repeated: boolean }[];
  /** Claims per worker, most first. */
  workers: { worker: string; count: number }[];
  malformed: { line: number; reason: string }[];
}

function counted(keys: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** The report of the events with `since <= ts < until`. */
export function buildReport(text: string, since: Date, until: Date): DispatchReport {
  const parsed = parseJournal(text);
  const inWindow = parsed.events.filter((event) => {
    const ts = Date.parse(event.ts);
    return !Number.isNaN(ts) && ts >= since.getTime() && ts < until.getTime();
  });
  const outcomes = inWindow.filter((event): event is OutcomeEvent => event.event === "outcome");
  const claims = inWindow.filter((event): event is ClaimedEvent => event.event === "claimed");
  const revivals = inWindow.filter((event): event is RevivedEvent => event.event === "revived");
  const of = (result: OutcomeEvent["result"]) => outcomes.filter((event) => event.result === result);
  return {
    since: since.toISOString(),
    until: until.toISOString(),
    advanced: of("advanced").map((e) => ({ slug: e.slug, from: e.stateBefore, to: e.stateAfter, ts: e.ts })),
    holds: of("hold").map((e) => ({ slug: e.slug, ...(e.snoozedUntil ? { until: e.snoozedUntil } : {}), ts: e.ts })),
    parks: of("parked").map((e) => ({ slug: e.slug, from: e.stateBefore, ...(e.snoozedUntil ? { until: e.snoozedUntil } : {}), ts: e.ts })),
    revivals: revivals.map((e) => ({ slug: e.slug, to: e.to, ts: e.ts })),
    interrupted: of("interrupted").map((e) => ({ slug: e.slug, ts: e.ts })),
    released: of("released").map((e) => ({ slug: e.slug, ts: e.ts })),
    huntsCompleted: of("completed").map((e) => ({ slug: e.slug, ts: e.ts })),
    dispatches: counted(claims.map((e) => e.slug)).map(([slug, count]) => ({ slug, count, repeated: count >= REPEAT_THRESHOLD })),
    workers: counted(claims.map((e) => e.worker)).map(([worker, count]) => ({ worker, count })),
    malformed: parsed.malformed,
  };
}

/** Journal text with line breaks and other control characters escaped, so a hand-edited
 * line cannot change how the report reads. */
function clean(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function section(title: string, rows: string[]): string[] {
  return [`${title} (${rows.length})`, ...(rows.length ? rows.map((row) => `  ${clean(row)}`) : ["  none"])];
}

const until = (value?: string) => (value ? ` (snoozed until ${value})` : "");

export function renderReport(report: DispatchReport): string {
  let out = [`WINDOW ${report.since} .. ${report.until}`];
  const add = (title: string, rows: string[]) => {
    out = out.concat(section(title, rows));
  };
  add("ADVANCED", report.advanced.map((e) => `${e.slug}: ${e.from || "-"} -> ${e.to || "left the board"}`));
  add("HOLDS", report.holds.map((e) => `${e.slug}${until(e.until)}`));
  add("PARKS", report.parks.map((e) => `${e.slug}: from ${e.from || "-"}${until(e.until)}`));
  add("REVIVALS", report.revivals.map((e) => `${e.slug}: blocked -> ${e.to}`));
  add("INTERRUPTED", report.interrupted.map((e) => e.slug));
  add("RELEASED", report.released.map((e) => e.slug));
  add("HUNTS COMPLETED", report.huntsCompleted.map((e) => e.slug));
  add(
    "DISPATCHES PER ITEM",
    report.dispatches.map((e) => `${e.slug}: ${e.count} dispatch${e.count === 1 ? "" : "es"}${e.repeated ? " (repeated)" : ""}`),
  );
  add("DISPATCHES PER WORKER", report.workers.map((e) => `${e.worker}: ${e.count}`));
  if (report.malformed.length) add("MALFORMED", report.malformed.map((m) => `line ${m.line}: ${m.reason}`));
  return `${out.join("\n")}\n`;
}
