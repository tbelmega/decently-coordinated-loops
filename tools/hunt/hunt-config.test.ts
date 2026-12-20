import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { HUNT_DEFAULTS, HUNT_LENSES, validateHuntConfig } from "./hunt-config.ts";

const minimal = { lane: "codex", issues: { github: "Org/app" } };

function load(raw: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "loops-hunt-config-"));
  writeFileSync(join(dir, "loops.json"), JSON.stringify(raw));
  return loadConfig(dir);
}

describe("validateHuntConfig", () => {
  test("fills every default for a minimal block", () => {
    const hunt = validateHuntConfig({ app: minimal }, ["app"]);
    expect(hunt.app).toEqual({
      ...HUNT_DEFAULTS,
      lane: "codex",
      lenses: [...HUNT_LENSES],
      exclude: [],
      issues: { github: "Org/app", labels: [] },
      trusted: { github: [], slack: [] },
    });
  });

  test("keeps explicit values", () => {
    const hunt = validateHuntConfig(
      {
        app: {
          ...minimal,
          enabled: true,
          everyHours: 4,
          maxBackoffHours: 48,
          maxOpenFindings: 2,
          maxProofsPerFiring: 1,
          areaMaxLines: 500,
          lenses: ["adversarial-input"],
          exclude: ["**/*.lock", "vendor/**"],
          issues: { github: "Org/app", labels: ["bug"] },
          trusted: { github: ["someone"] },
        },
      },
      ["app"],
    );
    expect(hunt.app!.enabled).toBe(true);
    expect(hunt.app!.lenses).toEqual(["adversarial-input"]);
    expect(hunt.app!.exclude).toEqual(["**/*.lock", "vendor/**"]);
    expect(hunt.app!.trusted.github).toEqual(["someone"]);
  });

  test("decision routing is optional, independent of trust and rejects malformed lists without exposing values", () => {
    const load = (decisionRecipients: unknown) => validateHuntConfig({
      app: { ...minimal, slack: { channel: "C0123456", tokenFile: "~/bot", decisionRecipients } },
    }, ["app"]).app!;
    for (const ids of [[], ["U0000001", "W0000002"]]) {
      expect(load(ids).slack!.decisionRecipients).toEqual(ids);
      expect(load(ids).trusted.slack).toEqual([]);
    }
    for (const value of ["U0000001", [" "], ["xoxb-1-secret"]]) {
      expect(() => load(value)).toThrow("decisionRecipients");
      expect(() => load(value)).not.toThrow("xoxb-1-secret");
    }
  });

  test("accepts a Slack channel and trusted Slack users", () => {
    const slack = { channel: "C0123456", tokenFile: "~/.secrets/slack-app" };
    const hunt = validateHuntConfig({ app: { ...minimal, slack, trusted: { slack: ["U0123456"] } } }, ["app"]);
    expect(hunt.app!.slack).toEqual(slack);
    expect(hunt.app!.trusted).toEqual({ github: [], slack: ["U0123456"] });
  });

  test("never repeats a token pasted into the Slack user list", () => {
    const load = () => validateHuntConfig({ app: { ...minimal, trusted: { slack: ["U0123456", "xoxb-1-secret"] } } }, ["app"]);
    expect(load).toThrow("trusted.slack[1]");
    expect(load).not.toThrow("secret");
  });

  test.each([
    [{ other: minimal }, 'hunt.other: "other" is not a project under projects'],
    [{ app: { lane: "codex" } }, "hunt.app.issues is required"],
    [{ app: { ...minimal, issues: { github: "no-slash" } } }, 'hunt.app.issues.github must be "Org/repo"'],
    [{ app: { issues: minimal.issues } }, "hunt.app.lane must name a dispatch lane"],
    [{ app: { ...minimal, lenses: ["vibes"] } }, 'hunt.app.lenses: "vibes" is not one of'],
    [{ app: { ...minimal, lenses: [] } }, "hunt.app.lenses must name at least one lens"],
    [{ app: { ...minimal, everyHours: 0 } }, "hunt.app.everyHours must be an integer >= 1"],
    [{ app: { ...minimal, everyHours: 10, maxBackoffHours: 5 } }, "hunt.app.maxBackoffHours must be >= everyHours"],
    [{ app: { ...minimal, exclude: ["/abs/**"] } }, 'hunt.app.exclude: "/abs/**" must be a repository-relative glob'],
    [{ app: { ...minimal, maxOpenFinding: 3 } }, "hunt.app.maxOpenFinding is not a recognized key"],
    [{ app: { ...minimal, trusted: { email: ["x"] } } }, "hunt.app.trusted.email is not a recognized key"],
    [{ app: { ...minimal, trusted: { slack: ["someone"] } } }, "hunt.app.trusted.slack[0] is not a Slack user ID"],
    [{ app: { ...minimal, slack: "C0123456" } }, "hunt.app.slack must be an object"],
    [{ app: { ...minimal, slack: { channel: "#bugs", tokenFile: "~/.secrets/x" } } }, "hunt.app.slack.channel must be a Slack channel ID"],
    [{ app: { ...minimal, slack: { channel: "C0123456" } } }, "hunt.app.slack.tokenFile must be an absolute or ~/ path"],
    [{ app: { ...minimal, slack: { channel: "C0123456", tokenFile: "secrets/x" } } }, "hunt.app.slack.tokenFile must be an absolute or ~/ path"],
    [{ app: { ...minimal, slack: { channel: "C0123456", tokenFile: "~/x", token: "y" } } }, "hunt.app.slack.token is not a recognized key"],
  ])("rejects %j", (raw, message) => {
    expect(() => validateHuntConfig(raw, ["app"])).toThrow(message);
  });
});

describe("loadConfig hunt", () => {
  test("a config without hunt loads unchanged", () => {
    const config = load({ owner: "casey", projects: { app: { repo: "~/app" } } });
    expect(config.hunt).toBeUndefined();
    expect(config.huntError).toBeUndefined();
  });

  const tracker = { trackers: { board: { kind: "github-projects", workspace: "Org/app", team: "1", statusMap: { "in-progress": "In progress" } } } };

  test("a valid block is loaded", () => {
    const config = load({ ...tracker, projects: { app: { repo: "~/app", tracker: "board" } }, hunt: { app: minimal } });
    expect(config.huntError).toBeUndefined();
    expect(config.hunt?.app?.lane).toBe("codex");
  });

  test("the issues repository must be the project's GitHub tracker repository", () => {
    const none = load({ projects: { app: { repo: "~/app" } }, hunt: { app: minimal } });
    expect(none.huntError).toContain("needs a tracker");
    expect(none.hunt).toBeUndefined();
    const other = load({ ...tracker, projects: { app: { repo: "~/app", tracker: "board" } }, hunt: { app: { ...minimal, issues: { github: "Org/other" } } } });
    expect(other.huntError).toContain("must be the repository of the project's GitHub tracker");
  });

  test("a malformed block is refused without stopping the rest of the config", () => {
    const config = load({ owner: "casey", projects: { app: { repo: "~/app" } }, hunt: { app: { lane: "codex" } } });
    expect(config.hunt).toBeUndefined();
    expect(config.huntError).toContain("hunt.app.issues is required");
    expect(config.owner).toBe("casey");
  });
});
