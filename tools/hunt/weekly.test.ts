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
    expect(sent[0]).toContain("22 hunts · 8 bugs found · 5 fixed · 3 waiting");
    expect(sent[0]).toContain("Earlier findings (2)");
    expect(sent[0]).toContain("board mismatch");
    expect(sent[0]).toContain("https://github.com/Org/app/issues/10");
    expect(sent[0]).not.toMatch(/private.invalid|secret-test/);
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
