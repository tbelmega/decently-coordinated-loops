import { describe, expect, test } from "bun:test";
import { TEST_IDENTITIES } from "../test-identities.ts";
import { validatePipelineConfig } from "./pipeline-config.ts";

const PROJECT = TEST_IDENTITIES.projects.household;
const ok = { statusCommand: "relay status --json" };

describe("validatePipelineConfig", () => {
  test("fills defaults", () => {
    expect(validatePipelineConfig({ [PROJECT]: ok }, [PROJECT])[PROJECT]).toEqual({
      enabled: true,
      statusCommand: "relay status --json",
      everyMinutes: 10,
      timeoutSeconds: 30,
    });
  });

  test("keeps the optional fields", () => {
    const block = { ...ok, enabled: false, claimCommand: "relay claim {pipeline} {sha} --run {run} --item {item}", everyMinutes: 5, timeoutSeconds: 60, slack: { channel: "C0123456", tokenFile: "~/.secrets/bot" } };
    expect(validatePipelineConfig({ [PROJECT]: block }, [PROJECT])[PROJECT]).toEqual(block);
  });

  test.each([
    [{ [PROJECT]: { ...ok, extra: 1 } }, 'unknown key "extra"'],
    [{ [PROJECT]: {} }, "statusCommand must be a non-empty string"],
    [{ [PROJECT]: { statusCommand: "a\nb" } }, "statusCommand must be one line"],
    [{ [PROJECT]: { ...ok, claimCommand: "claim {branch}" } }, "unknown placeholder {branch}"],
    [{ [PROJECT]: { ...ok, everyMinutes: 0 } }, "everyMinutes must be an integer"],
    [{ [PROJECT]: { ...ok, slack: { channel: "#pipelines", tokenFile: "~/t" } } }, "channel ID"],
    [{ [PROJECT]: { ...ok, slack: { channel: "C0123456", tokenFile: "t" } } }, "absolute or ~/ path"],
    [{ unknown: ok }, "is not a project under projects"],
    [[], "keyed by project name"],
  ])("refuses %j", (raw, message) => {
    expect(() => validatePipelineConfig(raw, [PROJECT])).toThrow(message);
  });
});
