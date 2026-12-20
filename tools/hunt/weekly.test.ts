import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { TEST_IDENTITIES } from "../test-identities.ts";
import { fixtureRepo, run } from "./test-fixture.ts";
import { validateHuntConfig } from "./hunt-config.ts";
import { ledgerTemplate } from "./hunt-ledger.ts";
import { remoteFixes } from "./weekly-git.ts";
import { reportWeek, weeklyReports } from "./weekly.ts";

const { calendar, integration } = TEST_IDENTITIES.projects;
const monday = new Date("2026-12-14T08:00Z");
const channel = "C1234567";
function block(destination = channel, weekly: unknown = true) {
  return { lane: "codex", issues: { github: "Org/app" }, slack: { channel: destination, tokenFile: "~/bot", weekly } };
}
function config(second = channel) {
  return validateHuntConfig({ [calendar]: block(), [integration]: block(second) }, [calendar, integration]);
}

test("Berlin calendar including summer time and year rollover", () => {
  expect(reportWeek(new Date("2026-12-14T07:59Z"))).toBeUndefined();
  expect(reportWeek(monday)).toEqual({ start: "2026-12-07", end: "2026-12-13" });
  expect(reportWeek(new Date("2026-07-06T07:00Z"))?.start).toBe("2026-06-29");
  expect(reportWeek(new Date("2027-01-05T01:00Z"))?.start).toBe("2026-12-28");
  expect(() => validateHuntConfig({ [calendar]: block(channel, "yes") }, [calendar])).toThrow("weekly");
});

test("one combined report, confirming run dates, direct and separate fixes, older backlog and uncertain send", () => {
  const repo = fixtureRepo();
  try {
    const files: Record<string, string> = {};
    for (const [project, count] of [[calendar, 15], [integration, 7]] as const) {
      let ledger = ledgerTemplate(project);
      const run = (n: number) => "| 2026-12-07 | token-" + n + " | abc | src | logic | - | nothing | - |\n";
      ledger += "| 2026-12-05 | old | abc | src | logic | - | minor | - |\n";
      for (let i = 0; i < count; i++) ledger += run(i);
      ledger += run(0);
      for (let i = 0; i < (project === calendar ? 8 : 2); i++) {
        const id = "case-" + i;
        const slug = project + "-" + id;
        const filed = project === calendar && i < 4;
        const tracked = project === integration && i === 0;
        files["hunt/" + project + "/candidates/" + id + ".md"] = "Found in firing `" + (i >= 6 ? "old" : "token-" + i) + "`.";
        if (filed || tracked) files["items/" + slug + ".md"] = "---\ntitle: Missing calendar event\nproject: " + project +
          "\nstate: " + (tracked ? "merged\nlinks:\n  head-sha: abcdef12" : "idea") + "\n---\n";
        const row = filed ? "| 1 | " + id + " | P1 | [" + slug + "](../items/" + slug + ".md) | [#" + (10+i) + "](https://github.com/Org/app/issues/" + (10+i) + ") | 2026-12-06 | | | none | yes | auto | | | | |" :
          "| 2026-12-06 | src | logic | " + (i === 5 ? "https://private.invalid/log" : "Missing event") + " ([candidate](" + project + "/candidates/" + id + ".md)) | secret-test |";
        const heading = filed ? "## Minor findings" : "## Open questions";
        ledger = ledger.replace(heading, row + "\n" + heading);
      }
      files["hunt/" + project + ".md"] = ledger;
    }
    repo.commit(files);
    const sent: string[] = [];
    const attempts: string[] = [];
    const tick = () => weeklyReports({
      root: repo.dir, statePath: join(repo.dir, "state"), now: monday, hunts: config(),
      fixes: () => (issue, sha) => issue || sha === "abcdef12" ? "2026-12-11" : null,
      post: (_, msg) => {
        attempts.push(msg.marker);
        if (!sent.length) { sent.push(msg.text); throw Error("lost acknowledgement"); }
        expect(sent[0]).toEndWith(msg.marker);
      }, out: () => {},
    });
    tick(); tick(); tick();
    expect(attempts).toHaveLength(2);
    expect(sent[0]).toStartWith("🔵 FYI\n");
    expect(sent[0]).toContain("22 hunts · 8 bugs found · 5 fixed · 3 waiting");
    expect(sent[0]).toContain("Earlier findings (2)");
    expect(sent[0]).toContain("board mismatch");
    expect(sent[0]).toContain("https://github.com/Org/app/issues/10");
    expect(sent[0]).not.toMatch(/private.invalid|secret-test/);
    expect(sent[0]).toContain("Impact omitted");
  } finally { rmSync(repo.dir, { recursive: true }); }
});

test("quiet, missing and disabled projects are distinct and destinations stay separate", () => {
  const repo = fixtureRepo();
  try {
    repo.commit({ ["hunt/" + calendar + ".md"]: ledgerTemplate(calendar) });
    const sent: string[] = [];
    const hunts = config("G7654321");
    const tick = () => weeklyReports({ root: repo.dir, statePath: join(repo.dir, "state"), now: monday, hunts,
      fixes: () => () => undefined, post: (_, msg) => { sent.push(msg.text); }, out: () => {} });
    delete hunts[calendar].slack!.weekly;
    tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("data unavailable");
    expect(sent[0]).not.toContain(calendar);
    hunts[calendar].slack!.weekly = true;
    tick();
    expect(sent[1]).toContain("0 hunts");
    expect(sent[1]).not.toContain(integration);
  } finally { rmSync(repo.dir, { recursive: true }); }
});

test("refresh origin, ignore local-only commits and ambiguous issue references", () => {
  const remote = fixtureRepo(), local = fixtureRepo();
  try {
    remote.commit({ a: "a" }, "Discuss #11");
    run(local.dir, ["remote", "add", "origin", remote.dir]);
    const head = local.commit({ a: "b" }, "Fix typo [#12]");
    const fix = remote.commit({ a: "c" }, "Restore missing event [#10]");
    const lookup = remoteFixes(local.dir, "master");
    expect(lookup(10)).toMatch(/^\d{4}-/);
    expect(lookup(undefined, fix)).toBe(lookup(10));
    expect(lookup(11)).toBeUndefined();
    expect(lookup(12)).toBeNull();
    expect(lookup(undefined, head)).toBeNull();
    expect(remoteFixes(local.dir, "absent")(10)).toBeUndefined();
    run(remote.dir, ["revert", "--no-edit", fix]);
    expect(remoteFixes(local.dir, "master")(10, fix)).toBeUndefined();
  } finally { for (const r of [local, remote]) rmSync(r.dir, { recursive: true }); }
});

test("confirmed on another run, duplicate rows, disputed and false positives, missing evidence", () => {
  const repo = fixtureRepo();
  try {
    const hunts = config();
    delete hunts[integration];
    const rows = ["none", "pending 2026-12-08 user", "confirmed 2026-12-09", "none"].map((dispute, i) =>
      "| 1 | case-" + (i % 3) + " | P1 | " + calendar + "-issue | #10 | 2026-12-01 | | | " + dispute + " | yes | auto | | | | |");
    const ledger = ledgerTemplate(calendar).replace("## Minor findings", rows.join("\n") + "\n## Minor findings")
      .replace("## Queued candidates", "| q | 2026-12-08 | - | candidate | | | |\n## Queued candidates") +
      "| 2026-12-01 | start | abc | src | logic | - | queued | - |\n" +
      "| 2026-12-08 | finish | abc | src | logic | - | queued | - |\n";
    repo.commit({
      ["hunt/" + calendar + ".md"]: ledger,
      ["hunt/" + calendar + "/candidates/case-0.md"]: "Found in firing start\n\n## Proven\nProof\n\n## Refuted\nConfirming firing: finish\n",
    });
    let text = "";
    weeklyReports({ root: repo.dir, statePath: join(repo.dir, "state"), now: monday, hunts,
      fixes: () => () => undefined, post: (_, msg) => { text = msg.text; }, out: () => {} });
    expect(text).toContain("1 hunt · 1 bug found · 0 fixed · 0 waiting · 1 unverified");
    expect(text).toContain("1 open question · 1 dispute");
  } finally { rmSync(repo.dir, { recursive: true }); }
});

test("an unfinished firing does not hide completed findings or confirmed queue entries", () => {
  const repo = fixtureRepo();
  try {
    const hunts = config();
    delete hunts[integration];
    const ledger = ledgerTemplate(calendar)
      .replace("## Open questions", "| 2026-12-07 | src | logic | Short event ([candidate](x/candidates/short.md)) | test |\n" +
        "| 2026-12-14 | src | logic | Incomplete ([candidate](x/candidates/unrecorded.md)) | test |\n## Open questions")
      .replace("## Firings", ["new", "proven", "stands"].map(status =>
        "| case-" + status + " | 2026-12-07 | src | P1 | " + status + " | Cannot save " + status + " | record |").join("\n") +
        "\n| short | 2026-12-07 | src | P2 | stands | Duplicate | record |\n## Firings") +
      "| 2026-12-07 | completed | abc | src | logic | - | minor,queued | - |\n";
    const candidates = "hunt/" + calendar + "/candidates/";
    repo.commit({
      ["hunt/" + calendar + ".md"]: ledger,
      [candidates + "short.md"]: "Found in firing completed.",
      [candidates + "unrecorded.md"]: "Confirming firing: next",
      [candidates + "case-stands.md"]: "Confirming firing: completed",
    });
    let text = "";
    weeklyReports({ root: repo.dir, statePath: join(repo.dir, "state"), now: monday, hunts,
      fixes: () => () => null, post: (_, msg) => { text = msg.text; }, out: () => {} });
    expect(text).toContain("1 hunt · 2 bugs found · 0 fixed · 2 waiting");
    expect(text).toContain("Short event");
    expect(text).toContain("P1 · Cannot save stands · unticketed");
    expect(text).not.toMatch(/Incomplete|Duplicate|Cannot save (new|proven)/);
  } finally { rmSync(repo.dir, { recursive: true }); }
});

test("the first commit on a merged side branch takes the integration date", () => {
  const remote = fixtureRepo(), local = fixtureRepo();
  try {
    const base = remote.commit({ a: "start" });
    const tree = run(remote.dir, ["rev-parse", "HEAD^{tree}"]);
    const side = run(remote.dir, ["commit-tree", tree, "-p", base, "-m", "Restore event [#20]"]);
    const tip = run(remote.dir, ["commit-tree", tree, "-p", side, "-m", "Add coverage"]);
    const merge = spawnSync("git", ["commit-tree", tree, "-p", base, "-p", tip, "-m", "Integrate"], {
      cwd: remote.dir, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "2020-03-10T12:00:00Z" },
    }).stdout.trim();
    run(remote.dir, ["update-ref", "refs/heads/master", merge, base]);
    run(local.dir, ["remote", "add", "origin", remote.dir]);
    const lookup = remoteFixes(local.dir, "master");
    expect(lookup(undefined, side)).toBe("2020-03-10");
    expect(lookup(20)).toBe("2020-03-10");
  } finally { for (const r of [local, remote]) rmSync(r.dir, { recursive: true }); }
});

test("resumed publication uses a completed filing run only if confirmation was never recorded", () => {
  const repo = fixtureRepo();
  try {
    const hunts = config();
    delete hunts[integration];
    const files: Record<string, string> = {};
    const rows = ["stopped", "original", "undated"].map((token, i) => {
      const id = "event-" + i;
      files["hunt/" + calendar + "/candidates/" + id + ".md"] = "Confirming firing: " + token;
      return "| 1 | " + id + " | P1 | " + calendar + "-" + id + " | #" + (20 + i) + " | 2026-12-08 | | | none | yes | auto | | | | |";
    });
    files["hunt/" + calendar + ".md"] = ledgerTemplate(calendar).replace("## Minor findings", rows.join("\n") + "\n## Minor findings") +
      "| 2026-12-01 | original | abc | src | logic | - | queued | - |\n" +
      "| 2026-12-08 | resumed | abc | src | logic | - | filed " + calendar + "-event-0, filed " + calendar + "-event-1 | - |\n";
    repo.commit(files);
    const reports: string[] = [];
    for (const now of [monday, new Date("2026-12-21T08:00Z")]) {
      weeklyReports({ root: repo.dir, statePath: join(repo.dir, "state"), now, hunts,
        fixes: () => () => null, post: (_, msg) => { reports.push(msg.text); }, out: () => {} });
    }
    expect(reports[0]).toContain("1 hunt · 1 bug found · 0 fixed · 1 waiting");
    expect(reports[0]).toMatch(/Waiting for a fix \(1\)[^]*issues\/20[^]*Earlier findings \(1\)[^]*issues\/21/);
    expect(reports[1]).toContain("Earlier findings (2)");
    for (const text of reports) {
      expect(text).toContain("Undated findings (1)");
      expect(text).toContain("issues/22");
    }
  } finally { rmSync(repo.dir, { recursive: true }); }
});
