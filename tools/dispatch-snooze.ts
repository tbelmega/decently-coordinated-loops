// Snoozing in central dispatch: an item whose dispatched run ends in a hold or a park waits
// `dispatch.snoozeDays` before dispatch takes it up again, and an expired blocked item is
// revived to the state it was parked from. Pure.
import type { ClaimFieldValues } from "./claim.ts";
import { parseIsoDateTime, SNOOZE_RESTORE_STATES, type ItemFile } from "./types.ts";

const DAY_MS = 86_400_000;

/** How a dispatched run ended, as cleanup sees it. `completed` is a hunt that ended normally. */
export type RunResult = "advanced" | "hold" | "parked" | "interrupted" | "released" | "completed";

/** The end of a snooze that starts now. */
export function snoozeEnd(now: Date, snoozeDays: number): string {
  return new Date(now.getTime() + snoozeDays * DAY_MS).toISOString();
}

function snoozedUntil(item: ItemFile, now: Date): string | null {
  if (item.snoozedUntil === undefined) return null;
  const until = parseIsoDateTime(item.snoozedUntil, true);
  return until && until.getTime() > now.getTime() ? `snoozed until ${item.snoozedUntil}` : null;
}

/** Why the item must not be dispatched now, as its frontmatter reads: an error (a malformed
 * snooze field is one), `snoozed-from` on an item that is not blocked, or a snooze that has
 * not ended. Null when none applies. The one check planning, the claim write, the start and
 * the delivery of the work all make. */
export function snoozeProblem(item: ItemFile, now: Date): string | null {
  if (item.frontmatterErrors?.length) return `frontmatter error: ${item.frontmatterErrors[0]}`;
  if (item.snoozedFrom !== undefined && item.state !== "blocked") return `snoozed-from belongs only on a blocked item (state is ${item.state})`;
  return snoozedUntil(item, now);
}

export type Revival = { action: "wait"; reason: string } | { action: "revive"; to: string };

/** Whether a blocked item is revived now and to which state: only one that records the state
 * it was parked from, once its snooze ended or its deadline was deleted. */
export function revivalOf(item: ItemFile, now: Date): Revival {
  const waiting = snoozeProblem(item, now);
  if (waiting) return { action: "wait", reason: waiting };
  if (item.snoozedFrom === undefined) return { action: "wait", reason: "blocked (no snoozed-from: waits for the owner)" };
  return { action: "revive", to: item.snoozedFrom };
}

export function revivalNextStep(state: string): string {
  return `Revived after snooze; resume from ${state}`;
}

export function revivalLog(date: string, state: string): string {
  return `${date}: Revived from blocked to ${state} by central dispatch after snooze.`;
}

export interface CleanupInput {
  result: RunResult;
  /** The item's state before the claim. */
  stateBefore: string;
  /** The snooze fields right after the claim; absent keys count as absent fields. */
  claimed: ClaimFieldValues;
  current: ItemFile;
  now: Date;
  snoozeDays: number;
}

/** The snooze fields cleanup writes for a finished run, or null for no write. A field the
 * owner changed during the run wins: then neither is touched. */
export function cleanupSnooze(input: CleanupInput): ClaimFieldValues | null {
  const { current, claimed } = input;
  if ((current.snoozedUntil ?? null) !== (claimed.snoozedUntil ?? null) || (current.snoozedFrom ?? null) !== (claimed.snoozedFrom ?? null)) return null;
  const until = snoozeEnd(input.now, input.snoozeDays);
  switch (input.result) {
    case "hold":
      return { snoozedUntil: until };
    case "parked":
      return { snoozedUntil: until, snoozedFrom: (SNOOZE_RESTORE_STATES as readonly string[]).includes(input.stateBefore) ? input.stateBefore : null };
    case "advanced":
      return current.snoozedUntil === undefined && current.snoozedFrom === undefined ? null : { snoozedUntil: null, snoozedFrom: null };
    default:
      return null;
  }
}
