// The human-readable hunt ledger, `hunt/<project>.md`. The hunt tool writes its firing rows
// and the 30-day summary line; the skill writes the findings, questions and queue tables.
// Pure text transforms.

const SUMMARY_PREFIX = "Last 30 days:";
/** The Findings table's `Dispute` column, counted from 0. */
const DISPUTE_COLUMN = 8;

export function ledgerTemplate(project: string): string {
  return `# Hunt ledger: ${project}

Brake: off
${SUMMARY_PREFIX} 0 firings, 0 filed, 0 minor, 0 refuted, 0 false positives

## Findings
| # | Candidate | Severity | Item | Issue | Published | Merged | Fix comment | Dispute | Issue open | Class | Comments read to | Slack ts | Slack fix | Replies read to |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

## Minor findings (P2, not filed)
| Date | Start | Lens | Summary | Test |
| --- | --- | --- | --- | --- |

## Open questions
| Id | Asked | Outbox entry | Candidate | Slack ts | Replies read to | Reminded |
| --- | --- | --- | --- | --- | --- | --- |

## Queued candidates
| Id | Since | Source | Severity | Status | Summary | Record |
| --- | --- | --- | --- | --- | --- | --- |

## Firings
| Date | Token | Commit | Start | Lens | Seed | Outcome | Refs |
| --- | --- | --- | --- | --- | --- | --- | --- |
`;
}

export interface FiringRow {
  date: string;
  token: string;
  commit: string;
  start: string;
  lens: string;
  seed: string;
  outcome: string;
  refs: string;
}

function cell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\n/g, " ").trim() || "-";
}

export function sectionRows(text: string, heading: string): string[][] {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start < 0) return [];
  const rows: string[][] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (!line.startsWith("|") || /^\|\s*-/.test(line)) continue;
    rows.push(line.slice(1, line.endsWith("|") ? -1 : undefined).split(/(?<!\\)\|/).map((part) => part.trim()));
  }
  return rows.slice(1);
}

/** Appends a row to the Firings table, which is the ledger's last section. */
export function appendFiringRow(text: string, row: FiringRow): string {
  if (!text.includes("## Firings")) throw new Error("the ledger has no Firings table");
  const line = `| ${[row.date, row.token, row.commit, row.start, row.lens, row.seed, row.outcome, row.refs].map(cell).join(" | ")} |`;
  return `${text.replace(/\n*$/, "")}\n${line}\n`;
}

function count(outcome: string, word: string): number {
  return outcome.split(",").filter((part) => part.trim().split(" ")[0] === word).length;
}

/** Rewrites the summary line from the firing rows and confirmed disputes of the last 30 days. */
export function updateSummary(text: string, today: string): string {
  const cutoff = new Date(`${today}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - 30);
  const recent = (date: string) => /^\d{4}-\d{2}-\d{2}/.test(date) && new Date(`${date.slice(0, 10)}T00:00:00Z`) > cutoff;
  const firings = sectionRows(text, "## Firings").filter((row) => recent(row[0] ?? ""));
  const outcomes = firings.map((row) => row[6] ?? "");
  const falsePositives = sectionRows(text, "## Findings").filter((row) => {
    const match = /^confirmed (\d{4}-\d{2}-\d{2})/.exec(row[DISPUTE_COLUMN] ?? "");
    return match !== null && recent(match[1]!);
  }).length;
  const sum = (word: string) => outcomes.reduce((total, outcome) => total + count(outcome, word), 0);
  const line = `${SUMMARY_PREFIX} ${firings.length} firings, ${sum("filed")} filed, ${sum("minor")} minor, ${sum("refuted")} refuted, ${falsePositives} false positives`;
  const lines = text.split("\n");
  const index = lines.findIndex((l) => l.startsWith(SUMMARY_PREFIX));
  if (index >= 0) lines[index] = line;
  else {
    const brake = lines.findIndex((l) => l.startsWith("Brake:"));
    lines.splice(brake >= 0 ? brake + 1 : 1, 0, line);
  }
  return lines.join("\n");
}
