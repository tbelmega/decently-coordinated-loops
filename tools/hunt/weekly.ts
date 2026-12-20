import { attention } from "../notify/slack.ts";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseItemFileText } from "../parse.ts";
import type { HuntConfig, HuntSlackConfig } from "./hunt-config.ts";
import { sectionRows } from "./hunt-ledger.ts";
import type { FixLookup } from "./weekly-git.ts";

interface Week { start: string; end: string }

// Shift calendar dates rather than instants across daylight saving changes.
export function reportWeek(now: Date): Week | undefined {
  const berlin = { timeZone: "Europe/Berlin" };
  const date = new Date(now.toLocaleDateString("sv-SE", berlin) + "T00:00:00Z");
  const offset = (date.getUTCDay() + 6) % 7;
  if (!offset && Number(now.toLocaleTimeString("en-GB", { ...berlin, hour: "2-digit" })) < 9) return;
  const day = (days: number) => new Date(date.getTime() - (offset + days) * 86400000).toISOString().slice(0, 10);
  return { start: day(7), end: day(1) };
}

interface Finding {
  id: string;
  severity: string;
  slug: string;
  summary?: string;
  issue?: number;
  merged?: string;
  run?: string;
}

function read(root: string, ...parts: string[]): string {
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) throw Error("unexpected symlink");
  }
  return readFileSync(path, "utf8");
}

function boardItem(root: string, slug: string, project: string) {
  if (!slug.startsWith(project + "-") || !/^[a-z0-9-]+$/.test(slug)) throw Error("invalid item");
  for (const dir of ["items", "for-delivery", "archive"]) {
    if (!existsSync(join(root, dir, slug + ".md"))) continue;
    const item = parseItemFileText(dir + "/" + slug + ".md", read(root, dir, slug + ".md"));
    if (item.project !== project) throw Error("wrong project");
    return item;
  }
}

// The only free text allowed is a short impact sentence, never a candidate
// record, test column, arbitrary Markdown link or error from a subprocess.
function impact(value = ""): string {
  const text = value.split(/\s+\(\[?candidate\b/i)[0].replace(/\s*\(agent-found\)$/, "").trim();
  if (!text || /[\r\n<>@/\\`\[\]{}]|\b(?:token|password|secret|authorization|bearer|stack trace|repro(?:duce)?|steps)\b|[a-z0-9_-]{32}|\w+\.\w{2,}/i.test(text))
    return "Impact omitted";
  return text.length > 190 ? text.slice(0, 187) + "..." : text;
}

/**
 * Count each completed run and each confirmed candidate once within a project.
 * A publication supersedes its queue entry, a dispute suppresses both, and only
 * a recorded confirmation takes priority over a resumed filing. Fall back to
 * a completed publication, then a recorded legacy run. Published findings
 * without a date stay visible outside totals. An unfinished row never erases
 * other rows. Keep undated findings outside totals, old findings separate,
 * and uncertain fixes visible. Only impact text and configured issue URLs
 * cross the Slack boundary, never evidence or diagnostics.
 */
function projectReport(root: string, project: string, hunt: HuntConfig, week: Week, lookup: () => FixLookup) {
  const ledger = read(root, "hunt", project + ".md");
  let incomplete = 0;
  function rows(heading: string, width: number) {
    if (!ledger.includes(heading + "\n|")) throw Error("missing table");
    const table = sectionRows(ledger, heading);
    incomplete += table.filter(row => row.length < width).length;
    return table.filter(row => row.length >= width);
  }
  const runs = new Map<string, string>();
  const filed = new Map<string, string>();
  for (const [date, token, , , , , outcome] of rows("## Firings", 8)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !token || (runs.has(token) && runs.get(token) !== date)) { incomplete++; continue; }
    runs.set(token, date);
    for (const match of outcome.matchAll(/\bfiled ([a-z0-9-]+)/g)) filed.set(match[1], token);
  }
  const findings = new Map<string, Finding>();
  for (const [id, , , severity, status, summary] of rows("## Queued candidates", 7)) {
    if (status !== "stands") continue;
    if (!/^[a-z0-9-]+$/.test(id) || !/^P[012]$/.test(severity)) { incomplete++; continue; }
    findings.set(id, { id, severity, slug: project + "-" + id, summary });
  }
  for (const [, , , summary, proof] of rows("## Minor findings (P2, not filed)", 5)) {
    const id = /\/candidates\/([a-z0-9-]+)\.md/.exec(summary + " " + proof)?.[1] ?? /candidate `([a-z0-9-]+)`/.exec(summary)?.[1];
    if (!id) { incomplete++; continue; }
    findings.set(id, { id, severity: "P2", slug: project + "-" + id, summary });
  }
  const disputes = new Set<string>();
  const excluded = new Set<string>();
  for (const [, id, severity, link, ticket, , merged, , dispute] of rows("## Findings", 9)) {
    if (!/^[a-z0-9-]+$/.test(id) || !/^P[012]$/.test(severity)) { incomplete++; continue; }
    if (/^(pending|confirmed)\b/.test(dispute)) {
      if (dispute.startsWith("pending")) disputes.add(id);
      excluded.add(id);
      findings.delete(id);
      continue;
    }
    if (excluded.has(id)) continue;
    const slug = /(?:^|\[)([a-z0-9-]+)(?:\]|$)/.exec(link)?.[1] ?? "";
    const issue = Number(/^(?:\[)?#(\d+)(?:\]|$)/.exec(ticket)?.[1]);
    findings.set(id, { id, severity, slug, issue: issue || undefined, merged, run: filed.get(slug) });
  }
  const result = {
    runs: [...runs.values()].filter(date => date >= week.start && date <= week.end).length,
    questions: rows("## Open questions", 7).length, disputes: disputes.size,
    fixed: [] as string[], waiting: [] as string[], unverified: [] as string[], earlier: [] as string[], undated: [] as string[],
  };
  let fixes: FixLookup | undefined;
  for (const f of findings.values()) {
    let date = f.run ? runs.get(f.run) : undefined;
    const path = ["hunt", project, "candidates", f.id + ".md"];
    if (existsSync(join(root, ...path))) {
      try {
        const record = read(root, ...path);
        const confirmed = /^Confirming firing: `?([\w.-]+)`? *$/m.exec(record)?.[1];
        // A run can stop before recording its token. A later completed run
        // can still publish that finding, even with no readable candidate.
        date = (confirmed ? runs.get(confirmed) : undefined) ?? date;
        if (!date) {
          const found = record.split("\n## Proven")[0];
          date = [...found.matchAll(/\bfiring\s*:?\s*`?([\w.-]+)/gi)]
            .map(match => runs.get(match[1].replace(/\.$/, ""))).find(Boolean);
        }
      } catch {
        // Retain the independently recorded filing date.
      }
    }
    if (!date && !f.issue) { incomplete++; continue; }
    if (date && date > week.end) continue;
    let item;
    let unreadable = false;
    try {
      item = boardItem(root, f.slug, project);
    } catch {
      unreadable = true;
    }
    const onBoard = item && ["merged", "tested", "delivered", "accepted"].includes(item.state);
    fixes ??= lookup();
    const fix = fixes(f.issue, item?.links.headSha);
    const uncertain = unreadable || fix === undefined || onBoard || f.merged || (!f.summary && !f.issue);
    const status = fix ? "fixed" : uncertain ? "unverified" : "waiting";
    const issue = f.issue ? "https://github.com/" + hunt.issues.github + "/issues/" + f.issue : "unticketed";
    const mismatch = item && !!fix !== onBoard && fix !== undefined ? " (board mismatch)" : "";
    const line = project + " · " + f.severity + " · " + impact(f.summary ?? item?.title) + " · " + issue + (fix ? " · " + fix : "") + mismatch;
    if (!date) result.undated.push(status + " · " + line);
    else if (date >= week.start) result[status].push(line);
    else if (!fix || (fix >= week.start && fix <= week.end)) result.earlier.push(status + " · " + line);
  }
  return { ...result, incomplete };
}

export type WeeklyPost = (slack: HuntSlackConfig, message: {
  text: string; marker: string; oldest: string; broadcast: false;
}) => void;

interface Options {
  root: string;
  statePath: string;
  now: Date;
  hunts: Record<string, HuntConfig>;
  fixes(project: string): FixLookup;
  post: WeeklyPost;
  out(line: string): void;
}

function render(options: Options, projects: string[], week: Week, marker: string): string {
  const breakdown: string[] = [];
  const reports: ReturnType<typeof projectReport>[] = [];
  const count = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s");
  for (const project of projects) {
    try {
      const result = projectReport(options.root, project, options.hunts[project], week, () => options.fixes(project));
      reports.push(result);
      if (result.incomplete) breakdown.push(project + " · " + count(result.incomplete, "incomplete record") + " excluded");
      const bugs = result.fixed.length + result.waiting.length + result.unverified.length;
      breakdown.push(project + " · " + count(result.runs, "hunt") + " · " + count(bugs, "bug"));
    } catch {
      breakdown.push(project + " · data unavailable");
      options.out("WARN weekly hunt: " + project + " data unavailable");
    }
  }
  const total = (key: "runs" | "questions" | "disputes") => reports.reduce((sum, r) => sum + r[key], 0);
  const fixed = reports.flatMap(r => r.fixed), waiting = reports.flatMap(r => r.waiting);
  const unknown = reports.flatMap(r => r.unverified), earlier = reports.flatMap(r => r.earlier);
  const title = week.start + " to " + week.end + (reports.length < projects.length || reports.some(r => r.incomplete) ? " (incomplete)" : "");
  const headline = [attention.info + " " + title];
  if (reports.length) {
    headline.push(count(total("runs"), "hunt"), count(fixed.length + waiting.length + unknown.length, "bug") + " found",
      fixed.length + " fixed", waiting.length + " waiting");
    if (unknown.length) headline.push(unknown.length + " unverified");
    breakdown.push(count(total("questions"), "open question") + " · " + count(total("disputes"), "dispute"));
  }
  const section = (name: string, lines: string[]) => lines.length ? ["", name + " (" + lines.length + ")", ...lines.map(line => "• " + line)] : [];
  const lines = [headline.join(" · "), ...breakdown, ...section("Fixed", fixed), ...section("Waiting for a fix", waiting),
    ...section("Unverified", unknown), ...section("Earlier findings", earlier),
    ...section("Undated findings", reports.flatMap(r => r.undated))];
  const footer = "\n\n" + marker;
  let text = "";
  for (const line of lines) {
    if (text.length + line.length + footer.length > 3940) {
      text += "More entries omitted due to the Slack message limit.";
      break;
    }
    text += line + "\n";
  }
  return text.trimEnd() + footer;
}

/** Called under the dispatch lock. Cache only acknowledged sends. The Slack
 * lookup by marker also covers lost replies and replacement dispatch clones. */
export function weeklyReports(options: Options): void {
  const week = reportWeek(options.now);
  if (!week) return;
  const groups = new Map<string, string[]>();
  for (const [project, { slack }] of Object.entries(options.hunts)) {
    if (!slack?.weekly) continue;
    const projects = groups.get(slack.channel) ?? [];
    projects.push(project);
    groups.set(slack.channel, projects);
  }
  for (const [channel, projects] of groups) {
    const receipt = options.statePath + ".weekly-" + channel;
    const marker = "hunt-weekly: " + channel + "-" + week.start;
    try {
      if (existsSync(receipt) && readFileSync(receipt, "utf8") === marker) continue;
      const text = render(options, projects, week, marker);
      const oldest = Date.parse(week.start) / 1000 + ".000000";
      options.post(options.hunts[projects[0]].slack!, { text, marker, oldest, broadcast: false });
      writeFileSync(receipt, marker, { mode: 0o600 });
      options.out("WEEKLY=" + marker);
    } catch {
      options.out("WARN weekly hunt: delivery unconfirmed for " + marker);
    }
  }
}
