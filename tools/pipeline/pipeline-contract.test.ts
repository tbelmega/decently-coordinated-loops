import { describe, expect, test } from "bun:test";
import { parsePipelineStatus } from "./pipeline-contract.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const red = { name: "web", runId: "run-42", branch: "main", state: "red", sha: SHA, failedPhase: "prepare", summary: "unit tests failed", logUrl: "http://ci.example:8787/runs/42/log" };
const text = (pipelines: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ version: 1, pipelines, ...extra });

describe("parsePipelineStatus", () => {
  test("parses a red and a green run", () => {
    const green = { name: "api", runId: "7", branch: "main", state: "green", sha: SHA };
    expect(parsePipelineStatus(text([red, green]))).toEqual({ version: 1, pipelines: [red as never, green as never] });
  });

  test("keeps claimedBy as data", () => {
    expect(parsePipelineStatus(text([{ ...red, claimedBy: "someone; rm -rf /" }])).pipelines[0]!.claimedBy).toBe("someone; rm -rf /");
  });

  test.each([
    ["not json", "not JSON"],
    [JSON.stringify({ version: 2, pipelines: [] }), "version 2 is not supported"],
    [text([], { extra: true }), 'unknown key "extra"'],
    [text([{ ...red, sha: "abc" }]), "sha must be 40 lowercase hex"],
    [text([{ ...red, state: "failed" }]), "state must be one of"],
    [text([{ ...red, name: "Web Site" }]), "name must match"],
    [text([{ ...red, name: "../x" }]), "name must match"],
    [text([{ ...red, runId: "a b" }]), "runId must match"],
    [text([{ ...red, failedPhase: undefined }]), "failedPhase is required"],
    [text([{ ...red, state: "green" }]), "failedPhase belongs to red runs only"],
    [text([{ ...red, summary: "line\nnext" }]), "summary must be one non-empty line"],
    [text([{ ...red, logUrl: "file:///etc/passwd" }]), "logUrl must be an http(s) URL"],
    [text([{ ...red, logUrl: "http://x/$(id)" }]), undefined],
    [text([red, red]), 'pipeline "web" is listed twice'],
    [text([{ ...red, summary: undefined }]), "summary is required for a red run"],
    [text([{ ...red, logUrl: undefined }]), "logUrl is required for a red run"],
    [text([{ ...red, command: "x" }]), 'unknown key "command"'],
  ])("rejects or keeps as text: %s", (input, message) => {
    if (message === undefined) expect(parsePipelineStatus(input).pipelines[0]!.logUrl).toBe("http://x/$(id)");
    else expect(() => parsePipelineStatus(input)).toThrow(message);
  });
});
