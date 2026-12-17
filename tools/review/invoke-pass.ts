import {getReviewer, SubscriptionExhausted, type ReviewerInvocation, type ReviewRequest} from "./reviewers.ts";
import {contributorModel} from "./quota.ts";
import type {ReviewPassSelection} from "./reviewer-routing.ts";

export type PreparedReview = () => Promise<ReviewerInvocation>;

/** Each selection belongs to one occurrence, including duplicate persona names.
 * Update it before launching so failures persist the same route as successes. */
export async function invokePass(
  pass: ReviewPassSelection,
  request: ReviewRequest,
  preparePublic?: (model: string) => PreparedReview | undefined,
): Promise<ReviewerInvocation> {
  if (contributorModel(pass.model)) {
    const prepared = pass.reviewer === "opencode" && preparePublic?.(pass.model!);
    if (!prepared) throw new Error("Contributor selection lacks a verified public review context");
    return prepared();
  }
  try {
    return await getReviewer(pass.reviewer).invoke({...request, model: pass.model, effort: pass.effort});
  } catch (error) {
    const fallback = pass.onQuotaExhausted;
    if (!(error instanceof SubscriptionExhausted) || (pass.reviewer !== "claude" && pass.reviewer !== "antigravity") || !fallback) throw error;
    const candidate = fallback.contributor;
    const prepared = candidate && preparePublic?.(candidate.model);
    const target = prepared && candidate ? candidate : fallback;
    pass.switchedFrom = {
      reviewer: pass.reviewer,
      model: pass.model,
      effort: pass.effort,
      reason: "usage_limit_reached",
      destination: prepared ? "public" : "default",
    };
    delete pass.onQuotaExhausted;
    pass.reviewer = target.reviewer;
    pass.model = target.model;
    pass.effort = target.effort;
    try {
      return await (prepared
        ? prepared()
        : getReviewer(target.reviewer).invoke({...request, model: target.model, effort: target.effort}));
    } catch {
      // The provider may echo private input in error events.
      throw new Error(`${pass.pass} quota fallback failed (${target.model})`);
    }
  }
}
