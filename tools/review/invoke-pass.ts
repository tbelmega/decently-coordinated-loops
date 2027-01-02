import {ClaudeLoggedOut, AntigravityReviewTimeout, AntigravityLoginUnavailable, getReviewer, UnsupportedReviewPlatform, SubscriptionExhausted, type ReviewerInvocation, type ReviewRequest} from "./reviewers.ts";
import {contributorModel, quotaPair} from "./quota.ts";
import type {ReviewPassSelection} from "./reviewer-routing.ts";

export type PreparedReview = () => Promise<ReviewerInvocation>;

/** Each selection belongs to one occurrence, including duplicate persona names.
 * Update it before launching so failures persist the same route as successes.
 * Eligibility uses the final persona pair; a code fallback must render the target
 * adapter prompt, and a failed fallback cannot trigger another provider switch. */
export async function invokePass(
  pass: ReviewPassSelection,
  request: ReviewRequest,
  preparePublic?: (model: string) => PreparedReview | undefined,
  fallbackRequest?: () => ReviewRequest,
): Promise<ReviewerInvocation> {
  const invokePrimary = async () => {
    if (contributorModel(pass.model)) {
      const prepared = pass.reviewer === "opencode" && preparePublic?.(pass.model!);
      if (!prepared) throw new Error("Contributor selection lacks a verified public review context");
      return prepared();
    }
    return getReviewer(pass.reviewer).invoke({...request, model: pass.model, effort: pass.effort});
  };
  try {
    try {
      return await invokePrimary();
    } catch (error) {
      // Only a review deadline is retryable. Discovery and isolation probes fail closed.
      if (!(error instanceof AntigravityReviewTimeout) || pass.reviewer !== "antigravity" ||
          pass.onQuotaExhausted?.reviewer !== "claude") throw error;
      return await invokePrimary();
    }
  } catch (error) {
    const fallback = pass.onQuotaExhausted;
    if (pass.reviewer !== "antigravity" && pass.reviewer !== "claude" && pass.reviewer !== "opencode") throw error;
    if (!fallback || !quotaPair(pass.reviewer, fallback.reviewer, pass.model)) throw error;
    // A missing isolated view, unavailable model or failed Contributor call can
    // use the private reviewer. Verdict validation still happens outside this catch.
    const reason = pass.reviewer === "opencode" ? "contributor_unavailable"
      : pass.reviewer === "claude" && fallback.reviewer === "antigravity" && error instanceof ClaudeLoggedOut ? "login_unavailable"
      : error instanceof SubscriptionExhausted ? "usage_limit_reached"
      : pass.reviewer === "antigravity" && error instanceof UnsupportedReviewPlatform ? "unsupported_platform"
      : pass.reviewer === "antigravity" && error instanceof AntigravityReviewTimeout ? "consecutive_timeouts"
      : pass.reviewer === "antigravity" && error instanceof AntigravityLoginUnavailable ? "login_unavailable"
      : undefined;
    if (!reason) throw error;
    const fallbackInput = (): ReviewRequest => {
      if (fallbackRequest) return fallbackRequest();
      if (request.evidence?.kind === "code") throw new Error("Code fallback requires a target-specific prompt");
      return request;
    };
    const candidate = fallback.contributor;
    const prepared = candidate && preparePublic?.(candidate.model);
    const target = prepared && candidate ? candidate : fallback;
    pass.switchedFrom = {
      reviewer: pass.reviewer,
      model: pass.model,
      effort: pass.effort,
      reason,
      destination: prepared ? "public" : "default",
    };
    delete pass.onQuotaExhausted;
    pass.reviewer = target.reviewer;
    pass.model = target.model;
    pass.effort = getReviewer(target.reviewer).resolveEffort?.(target.model, target.effort) ?? target.effort;
    try {
      return await (prepared
        ? prepared()
        : getReviewer(target.reviewer).invoke({...fallbackInput(), model: target.model, effort: target.effort}));
    } catch {
      // The provider may echo private input in error events.
      throw new Error(`${pass.pass} quota fallback failed (${target.model})`);
    }
  }
}
