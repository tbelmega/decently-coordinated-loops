// Shared types for the board core (parse / validate / render / preflight).
// Pure domain logic only - no file IO here (see parse.ts for the IO boundary).

/** The states that are degrees of progress, least to most advanced (the loops-board
 * skill). An order rather than a set, so a reader can ask whether one state is further
 * along than another; `blocked` and `dropped` are deliberately absent, because neither
 * is a point on that line. */
export const BOARD_STATE_LADDER = [
  "idea",
  "spec-filed",
  "in-progress",
  "implemented",
  "merged",
  "tested",
  "delivered",
  "accepted",
] as const;

/** The one authoritative list of `state` values (the loops-board skill). */
export const CANONICAL_STATES = new Set<string>([...BOARD_STATE_LADDER, "blocked", "dropped"]);

/** The states a blocked item's `snoozed-from` may name: those dispatch takes up again. */
export const SNOOZE_RESTORE_STATES = ["idea", "spec-filed", "implemented", "merged"] as const;

const ISO_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** The time an ISO date (00:00 UTC) or date-time with a zone names, or null when the text is
 * not one or names an impossible day. With `requireTime`, a date alone is refused. */
export function parseIsoDateTime(text: string, requireTime = false): Date | null {
  const match = ISO_DATE_TIME.exec(text);
  if (requireTime && text.length === 10) return null;
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const time = Date.parse(text.length === 10 ? `${text}T00:00:00Z` : text);
  return Number.isNaN(time) ? null : new Date(time);
}

export interface Links {
  [key: string]: string | undefined;
  spec?: string;
  branch?: string;
  pr?: string;
  repo?: string;
  stackParent?: string;
  baseSha?: string;
  headSha?: string;
}

export interface ExecutionLocation {
  host?: string;
  worktree?: string;
}

/** What an item says about external tickets. */
export type ItemTickets = string[] | "local";

/** One item file under items/*.md, parsed. */
export interface ItemFile {
  /** Filename without extension, e.g. "atlas-search-index". Also the depends-on target id. */
  slug: string;
  /** Repo-relative path, e.g. "items/atlas-search-index.md". */
  path: string;
  title: string;
  project: string;
  state: string;
  /** Durable harness/account-or-slot lane responsible for advancing the item. */
  assignee: string;
  /** Present only when frontmatter carries both `assignee` and legacy `owner`. */
  legacyOwner?: string;
  /** Which key the assignment was read from, or undefined when the item carries neither.
   *  Identifies the schema generation an item was last written under: `owner` predates the
   *  assignee/execution split, so rules introduced with `execution` do not bind it. */
  assignmentKey?: "assignee" | "owner";
  /** Last-recorded location of live work; descriptive, not a liveness signal. */
  execution?: ExecutionLocation;
  /** YAML-boundary violations retained for the schema validator. */
  frontmatterErrors?: string[];
  /** "auto" | "supervised" | "-" (a few legacy items use "-") */
  autonomy: string;
  /** "owner" | "agent" */
  nextActor: string;
  /** Only set when nextActor === "owner": unblock | review-merge | deliver | accept | approve | decide */
  awaiting?: string;
  fit?: string;
  /** "waived" - the owner's explicit call that no spec is needed despite the item's
   *  size (loops-pickup → Spec gate). Absent for every other item. */
  spec?: string;
  dependsOn: string[];
  /** The external tickets this work-stream advances, unqualified because the item's
   *  project names the tracker - or `"local"`, the owner's decision that it stays on the
   *  board. Absent means undecided, which is what the check advisory nudges. */
  tickets?: ItemTickets;
  nextStep: string;
  /** YYYY-MM-DD */
  updated: string;
  links: Links;
  /** ISO date-time until which central dispatch leaves the item alone. */
  snoozedUntil?: string;
  /** On a blocked item: the state central dispatch restores when the snooze expires. */
  snoozedFrom?: string;
}
