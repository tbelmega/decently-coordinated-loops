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
import {getReviewer, SubscriptionExhausted, type ReviewRequest} from "./reviewers.ts";
import {invokePass} from "./invoke-pass.ts";
import type {ReviewPassSelection} from "./reviewer-routing.ts";

test("only explicit usage exhaustion authorizes fallback", async () => {
  const primary = getReviewer("antigravity");
  const secondary = getReviewer("claude");
  const originalPrimary = primary.invoke;
  const originalSecondary = secondary.invoke;
  let calls = 0;
  try {
    secondary.invoke = async () => { calls++; return {text: "ok"} as never; };
    for (const detail of ["usage_limit_reached", "quota exceeded", "rate limit", "resource exhausted", "login unavailable", "invalid output"]) {
      primary.invoke = async () => { throw antigravityFailure(detail); };
      const pass: ReviewPassSelection = {pass: "diff", reviewer: "antigravity", model: "gemini-4-neon-high", onQuotaExhausted: {reviewer: "claude", model: "claude-opus-5-5"}};
      const request = {cwd: ".", prompt: "synthetic"} as ReviewRequest;
      if (["usage_limit_reached", "quota exceeded"].includes(detail)) {
        expect(antigravityFailure(detail)).toBeInstanceOf(SubscriptionExhausted);
        await invokePass(pass, request);
        expect(pass.reviewer).toBe("claude");
        expect(pass.onQuotaExhausted).toBeUndefined();
      } else await expect(invokePass(pass, request)).rejects.toThrow();
    }
    expect(calls).toBe(2);
  } finally { primary.invoke = originalPrimary; secondary.invoke = originalSecondary; }
});
