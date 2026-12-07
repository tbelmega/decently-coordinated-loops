import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseIsoDateTime, SNOOZE_RESTORE_STATES, type ItemFile, type ItemTickets, type Links } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Pure: parse one item file's raw text into an ItemFile. `path` is the repo-relative
 * path to record on the result (e.g. "items/foo.md"); `slug` is derived from it. */
/** A frontmatter value for an error message; YAML aliases can make a mapping cyclic. */
function shown(value: unknown): string {
  return typeof value === "object" && value !== null ? "a list or mapping" : JSON.stringify(value);
}

export function parseItemFileText(path: string, text: string): ItemFile {
  const match = text.match(/^---\n([\s\S]*?)\n---/);
  if (!match) {
    throw new Error(`no frontmatter block found in ${path}`);
  }
  const fm = parseYaml(match[1]) as Record<string, unknown>;

  const slug = path.replace(/^(items|archive|for-delivery)\//, "").replace(/\.md$/, "");
  const rawLinks = (fm.links ?? {}) as Record<string, unknown>;
  const links: Links = {};
  for (const [key, value] of Object.entries(rawLinks)) {
    if (typeof value === "string" && value.length > 0) links[key] = value;
  }
  // Rename the kebab-case frontmatter keys to their typed camelCase fields - but only
  // when present, so absent links don't become own-properties with `undefined` values.
  for (const [from, to] of [
    ["stack-parent", "stackParent"],
    ["base-sha", "baseSha"],
    ["head-sha", "headSha"],
  ] as const) {
    const value = links[from];
    if (value !== undefined) {
      links[to] = value;
      delete links[from];
    }
  }
  const dependsOn = Array.isArray(fm["depends-on"]) ? (fm["depends-on"] as string[]) : [];
  const hasAssignee = Object.hasOwn(fm, "assignee");
  const hasLegacyOwner = Object.hasOwn(fm, "owner");
  const frontmatterErrors: string[] = [];
  const assignmentKey = hasAssignee ? "assignee" : hasLegacyOwner ? "owner" : undefined;
  const rawAssignment = assignmentKey === undefined ? undefined : fm[assignmentKey];
  let assignee = "-";
  if (assignmentKey !== undefined) {
    if (typeof rawAssignment === "string") {
      assignee = rawAssignment;
    } else {
      frontmatterErrors.push(`${assignmentKey === "owner" ? "legacy owner" : "assignee"} must be a string`);
    }
  }
  if (hasAssignee && hasLegacyOwner && typeof fm.owner !== "string") {
    frontmatterErrors.push("legacy owner must be a string");
  }

  const rawTickets = fm.tickets;
  let tickets: ItemTickets | undefined;
  if (rawTickets !== undefined) {
    if (rawTickets === "local") {
      tickets = "local";
    } else if (Array.isArray(rawTickets) && rawTickets.every((id) => typeof id === "string" && id.trim() !== "")) {
      tickets = rawTickets as string[];
    } else {
      frontmatterErrors.push('tickets must be a list of ticket ids or the string "local"');
    }
  }

  const rawExecution = fm.execution;
  let execution: ItemFile["execution"];
  if (rawExecution !== undefined) {
    if (!isRecord(rawExecution)) {
      frontmatterErrors.push("execution must be a mapping");
    } else {
      const location: NonNullable<ItemFile["execution"]> = {};
      let knownChildPresent = false;
      for (const key of Object.keys(rawExecution)) {
        if (key !== "host" && key !== "worktree") {
          frontmatterErrors.push(`execution.${key} is not recognized (expected host or worktree)`);
        }
      }
      for (const key of ["host", "worktree"] as const) {
        if (!Object.hasOwn(rawExecution, key)) continue;
        knownChildPresent = true;
        const value = rawExecution[key];
        if (typeof value === "string") {
          location[key] = value;
        } else {
          frontmatterErrors.push(`execution.${key} must be a string`);
        }
      }
      if (!knownChildPresent || Object.keys(location).length > 0) execution = location;
    }
  }

  // A key that is present but empty is malformed, never taken for the field's absence: on a
  // blocked item an absent deadline means "revive now".
  let snoozedUntil: string | undefined;
  if (Object.hasOwn(fm, "snoozed-until")) {
    const raw = fm["snoozed-until"];
    if (typeof raw === "string" && parseIsoDateTime(raw, true)) snoozedUntil = raw;
    else frontmatterErrors.push(`snoozed-until must be an ISO date-time with a time and zone, such as 2026-12-11T09:00:00Z (found ${shown(raw)})`);
  }
  let snoozedFrom: string | undefined;
  if (Object.hasOwn(fm, "snoozed-from")) {
    const raw = fm["snoozed-from"];
    if (typeof raw === "string" && (SNOOZE_RESTORE_STATES as readonly string[]).includes(raw)) snoozedFrom = raw;
    else frontmatterErrors.push(`snoozed-from ${shown(raw)} is not one of ${SNOOZE_RESTORE_STATES.join(", ")}`);
  }

  const item: ItemFile = {
    slug,
    path,
    title: String(fm.title ?? ""),
    project: String(fm.project ?? ""),
    state: String(fm.state ?? ""),
    assignee,
    legacyOwner: hasAssignee && hasLegacyOwner ? (typeof fm.owner === "string" ? fm.owner : "") : undefined,
    assignmentKey,
    execution,
    frontmatterErrors: frontmatterErrors.length > 0 ? frontmatterErrors : undefined,
    autonomy: String(fm.autonomy ?? "-"),
    nextActor: String(fm["next-actor"] ?? ""),
    awaiting: fm.awaiting != null ? String(fm.awaiting) : undefined,
    fit: fm.fit != null ? String(fm.fit) : undefined,
    spec: fm.spec != null ? String(fm.spec) : undefined,
    dependsOn,
    tickets,
    nextStep: String(fm["next-step"] ?? ""),
    updated: String(fm.updated ?? ""),
    links,
  };
  if (snoozedUntil !== undefined) item.snoozedUntil = snoozedUntil;
  if (snoozedFrom !== undefined) item.snoozedFrom = snoozedFrom;
  return item;
}

function loadDir(dir: string, pathPrefix: string): ItemFile[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
  const items = files.map((f) => {
    const text = readFileSync(join(dir, f), "utf8");
    return parseItemFileText(`${pathPrefix}/${f}`, text);
  });
  items.sort((a, b) => a.slug.localeCompare(b.slug));
  return items;
}

/** IO boundary: read every items/*.md file from `itemsDir` and parse it. Sorted by
 * slug for deterministic output regardless of directory listing order. */
export function loadItemsDir(itemsDir: string): ItemFile[] {
  return loadDir(itemsDir, "items");
}

/** IO boundary: read every archive/*.md file from `archiveDir` and parse it. Same
 * shape as loadItemsDir - used so depends-on targets that have since been archived
 * still resolve. Missing directory (archive/ doesn't exist until the first item is
 * archived) is not an error - returns []. */
export function loadArchiveDir(archiveDir: string): ItemFile[] {
  if (!existsSync(archiveDir)) return [];
  return loadDir(archiveDir, "archive");
}

/** IO boundary: read every for-delivery/*.md file and parse it - the verified
 * (tested/delivered) work-streams that have left the active board. Loaded so they
 * feed depends-on resolution against merged/verified targets. Missing directory is
 * not an error - returns []. */
export function loadForDeliveryDir(forDeliveryDir: string): ItemFile[] {
  if (!existsSync(forDeliveryDir)) return [];
  return loadDir(forDeliveryDir, "for-delivery");
}
