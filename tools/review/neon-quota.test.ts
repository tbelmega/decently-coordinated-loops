import {expect, test} from "bun:test";
import {parseQuota, quotaEvidence} from "./quota.ts";
import {planReviewerPasses} from "./reviewer-routing.ts";

test("Antigravity plans Claude fallback and retains confirmation model", () => {
  const fallback = {reviewer: "claude" as const, model: "claude-opus-5-5", effort: "medium", personas: {confirmation: {model: "claude-haiku-5-5", effort: "high"}}};
  expect(parseQuota(fallback, "fallback")).toEqual(fallback);
  const passes = planReviewerPasses({templates: [{pass: "confirmation", reviewer: "codex"}], alternative: {when: {model: "gpt-"}, reviewer: "antigravity", model: "gemini-4-neon-high", onQuotaExhausted: fallback}, explicit: {}, alternativesEnabled: true});
  expect(passes[0]?.onQuotaExhausted).toMatchObject({reviewer: "claude", model: "claude-haiku-5-5", effort: "high"});
  expect(quotaEvidence({reviewer: "claude", switchedFrom: {reviewer: "antigravity", model: "gemini-4-neon-high", reason: "usage_limit_reached", destination: "default"}}).switchedFrom?.reviewer).toBe("antigravity");
});

import {antigravityFailure} from "./antigravity.ts";
import {AntigravityReviewTimeout, getReviewer, SubscriptionExhausted, type ReviewRequest} from "./reviewers.ts";
import {invokePass} from "./invoke-pass.ts";
import type {ReviewPassSelection} from "./reviewer-routing.ts";

test("explicit usage exhaustion and login failures switch to the configured Claude reviewer", async () => {
  const primary = getReviewer("antigravity");
  const secondary = getReviewer("claude");
  const originalPrimary = primary.invoke;
  const originalSecondary = secondary.invoke;
  let calls = 0;
  try {
    secondary.invoke = async () => { calls++; return {text: "ok"} as never; };
    const exhausted = ["usage_limit_reached", "individual quota reached"];
    const login = ["login unavailable", "Please sign in to view available models.", "not authenticated", "keyring locked"];
    const other = ["rate limit", "resource exhausted", "quota exceeded per minute",
      "RESOURCE_EXHAUSTED: rate limit, quota exceeded per minute", "login credentials documentation",
      "rate limit: sign in", "invalid output"];
    for (const detail of [...exhausted, ...login, ...other]) {
      primary.invoke = async () => { throw antigravityFailure(detail); };
      const pass: ReviewPassSelection = {pass: "diff", reviewer: "antigravity", model: "gemini-4-neon-high", onQuotaExhausted: {reviewer: "claude", model: "claude-opus-5-5"}};
      const request = {cwd: ".", prompt: "synthetic"} as ReviewRequest;
      if (exhausted.includes(detail)) {
        expect(antigravityFailure(detail)).toBeInstanceOf(SubscriptionExhausted);
      } else if (other.includes(detail)) {
        await expect(invokePass(pass, request)).rejects.toThrow();
        continue;
      }
      const expected = exhausted.includes(detail) ? "usage_limit_reached" : "login_unavailable";
      await expect(invokePass({...pass, onQuotaExhausted: undefined}, request)).rejects.toThrow();
      await invokePass(pass, request);
      expect(pass.switchedFrom?.reason).toBe(expected);
      expect(quotaEvidence({...pass}).switchedFrom?.reason).toBe(expected);
      expect(pass.reviewer).toBe("claude");
      expect(pass.onQuotaExhausted).toBeUndefined();
    }
    expect(calls).toBe(exhausted.length + login.length);
  } finally { primary.invoke = originalPrimary; secondary.invoke = originalSecondary; }
});

import {UnsupportedReviewPlatform} from "./reviewers.ts";
test("unsupported macOS Neon switches to Claude with distinct evidence", async () => {
  const primary = getReviewer("antigravity"), secondary = getReviewer("claude");
  const first = primary.invoke, second = secondary.invoke;
  try {
    primary.invoke = async () => {throw new UnsupportedReviewPlatform();};
    secondary.invoke = async () => ({text: "ok"}) as never;
    const pass: ReviewPassSelection = {pass: "confirmation", reviewer: "antigravity", model: "gemini-4-neon-high", onQuotaExhausted: {reviewer: "claude", model: "claude-haiku-5-5", effort: "high"}};
    await invokePass(pass, {cwd: ".", prompt: "synthetic"} as ReviewRequest);
    expect(pass.reviewer).toBe("claude");
    expect(pass.switchedFrom?.reason).toBe("unsupported_platform");
    expect(quotaEvidence(pass as unknown as Record<string, unknown>).switchedFrom?.reason).toBe("unsupported_platform");
  } finally {primary.invoke = first; secondary.invoke = second;}
});

test("mixed persona overrides never attach an invalid fallback pair", () => {
  for (const [primary, override, target] of [["antigravity", "claude", "claude"], ["claude", "antigravity", "opencode"]] as const) {
    const passes = planReviewerPasses({templates: [{pass: "diff", reviewer: "codex"}], alternative: {when: {model: "writer"}, reviewer: primary, model: "gemini-4-neon-high", personas: {diff: {reviewer: override, model: override === "antigravity" ? "gemini-4-neon-high" : "primary"}}, onQuotaExhausted: {reviewer: target, model: "fallback"}}, explicit: {}, alternativesEnabled: true});
    expect(passes[0]?.onQuotaExhausted).toBeUndefined();
  }
});

test("provider subscription wording switches, generic quotas and throttle variants do not", () => {
  for (const message of ["individual quota reached", "third-party quota reached", "You have exhausted your quota on this model."])
    expect(antigravityFailure(message)).toBeInstanceOf(SubscriptionExhausted);
  for (const message of ["quota exceeded", "disk quota exceeded", "Quota exceeded: GenerateRequestsPerMinute", "rateLimitExceeded: Quota exceeded", "Quota exceeded: 60 requests/min", "RESOURCE_EXHAUSTED: Quota exceeded, retry in 5s"])
    expect(antigravityFailure(message)).not.toBeInstanceOf(SubscriptionExhausted);
});

test("macOS plans Claude before preparing Neon evidence", () => {
  const input = {templates: [{pass: "diff" as const, reviewer: "codex" as const}], alternative: {when: {model: "writer"}, reviewer: "antigravity" as const, model: "gemini-4-neon-high", onQuotaExhausted: {reviewer: "claude" as const, model: "claude-opus-5-5"}}, explicit: {}, alternativesEnabled: true, platform: "darwin" as const};
  expect(planReviewerPasses(input)[0]).toMatchObject({reviewer: "claude", switchedFrom: {reason: "unsupported_platform"}});
  expect(planReviewerPasses({...input, explicit: {model: "gemini-4-neon-high"}})[0]?.reviewer).toBe("antigravity");
});

test("login failure evidence cannot authorize a Claude to OpenCode switch", () => {
  expect(() => quotaEvidence({reviewer: "opencode", switchedFrom: {
    reviewer: "claude", reason: "login_unavailable", destination: "default",
  }})).toThrow("invalid quota switch evidence");
});

test("only two consecutive review deadlines within an eligible pass switch to Claude", async () => {
  const primary = getReviewer("antigravity");
  const secondary = getReviewer("claude");
  const originalPrimary = primary.invoke;
  const originalSecondary = secondary.invoke;
  const request: ReviewRequest = {cwd: ".", prompt: "synthetic"};
  const selection = (): ReviewPassSelection => ({
    pass: "diff", reviewer: "antigravity", model: "gemini-4-neon-high",
    onQuotaExhausted: {reviewer: "claude", model: "claude-opus-5-5"},
  });
  try {
    const calls: string[] = [];
    let remaining = 1;
    primary.invoke = async () => {
      calls.push("primary");
      if (remaining-- > 0) throw new AntigravityReviewTimeout();
      return {text: "ok"} as never;
    };
    secondary.invoke = async () => { calls.push("fallback"); return {text: "ok"} as never; };
    const recovered = selection();
    await invokePass(recovered, request);
    expect(recovered.switchedFrom).toBeUndefined();
    expect(calls.splice(0)).toEqual(["primary", "primary"]);
    remaining = 3;
    await expect(invokePass({...selection(), onQuotaExhausted: undefined}, request)).rejects.toThrow("timeout");
    expect(calls.splice(0)).toEqual(["primary"]);
    const switched = selection();
    await invokePass(switched, request);
    expect(calls.splice(0)).toEqual(["primary", "primary", "fallback"]);
    expect(quotaEvidence({...switched}).switchedFrom?.reason).toBe("consecutive_timeouts");
    primary.invoke = async () => { throw new Error("Antigravity timeout"); };
    await expect(invokePass(selection(), request)).rejects.toThrow("timeout");
    expect(calls).toEqual([]);
  } finally {
    primary.invoke = originalPrimary;
    secondary.invoke = originalSecondary;
  }
});
