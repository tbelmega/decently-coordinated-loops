import {quotaPair, type QuotaEvidence} from "./quota.ts";
import type {
  ReviewAlternativeConfig,
  ReviewImplementerIdentity,
  ReviewPersonaName,
} from "../config.ts";
import {getReviewer, isReviewerId, reviewerIds, type ReviewerId} from "./reviewers.ts";

export interface ReviewPassTemplate {
  pass: ReviewPersonaName;
  reviewer?: ReviewerId;
  model?: string;
  effort?: string;
}

export interface ReviewPassSelection extends QuotaEvidence {
  pass: ReviewPersonaName;
  reviewer: ReviewerId;
  model?: string;
  effort?: string;
}

export interface ReviewExplicitSelection {
  reviewer?: ReviewerId;
  model?: string;
  effort?: string;
}

export type ReviewRoutingSelection =
  | {kind: "default"}
  | {kind: "alternative"; index: number; when: ReviewImplementerIdentity};

export interface ReviewRoutingEvidence {
  identity: ReviewImplementerIdentity;
  selection: ReviewRoutingSelection;
  finalPasses: ReviewPassSelection[];
  shadowPasses?: ReviewPassSelection[];
  explicit?: ReviewExplicitSelection;
  retryOf?: string;
  legacyInitialization?: true;
}

export function bindImplementerIdentity(
  recorded: ReviewImplementerIdentity | undefined,
  supplied: ReviewImplementerIdentity,
  allowInitialization = false,
): ReviewImplementerIdentity {
  if (!recorded) {
    if (allowInitialization) return {...supplied};
    const field = (["harness", "model", "effort"] as const).find(
      (candidate) => supplied[candidate] !== undefined,
    );
    if (field) {
      throw new Error(`implementer ${field} conflicts with this review epoch: recorded "missing"`);
    }
    return {};
  }
  for (const field of ["harness", "model", "effort"] as const) {
    const value = supplied[field];
    if (value !== undefined && recorded[field] !== value) {
      throw new Error(
        `implementer ${field} conflicts with this review epoch: recorded ${JSON.stringify(recorded[field] ?? "missing")}, supplied ${JSON.stringify(value)}`,
      );
    }
  }
  return recorded;
}

export function matchReviewerAlternative(
  alternatives: readonly ReviewAlternativeConfig[],
  identity: ReviewImplementerIdentity,
): {index: number; alternative: ReviewAlternativeConfig} | undefined {
  for (const [index, alternative] of alternatives.entries()) {
    const matches = Object.entries(alternative.when).every(([field, prefix]) => {
      const value = identity[field as keyof ReviewImplementerIdentity];
      return typeof value === "string" && value.startsWith(prefix);
    });
    if (matches) return {index, alternative};
  }
  return undefined;
}

export function missingReviewerAlternativeIdentityFields(
  alternatives: readonly ReviewAlternativeConfig[],
  identity: ReviewImplementerIdentity,
): (keyof ReviewImplementerIdentity)[] {
  const referenced = new Set(alternatives.flatMap((alternative) => Object.keys(alternative.when)));
  return (["harness", "model", "effort"] as const).filter(
    (field) => referenced.has(field) && identity[field] === undefined,
  );
}

export function planReviewerPasses(input: {
  templates: ReviewPassTemplate[];
  alternative?: ReviewAlternativeConfig;
  saved?: ReviewPassSelection[];
  explicit: ReviewExplicitSelection;
  alternativesEnabled: boolean;
  platform?: NodeJS.Platform;
}): ReviewPassSelection[] {
  // A retry keeps each pass on the tuple it ran with; a pass the earlier attempt did
  // not run (a widened round adds the round-1 personas) is planned like a first attempt.
  // Each saved tuple answers one template, so same-name personas keep their own.
  const unclaimed = [...(input.saved ?? [])];
  const baseline: (ReviewPassTemplate & QuotaEvidence)[] = input.templates.map((template) => {
    const savedIndex = unclaimed.findIndex((selection) => selection.pass === template.pass);
    if (savedIndex >= 0) return unclaimed.splice(savedIndex, 1)[0]!;
    if (!input.alternative) return template;
    const override = input.alternative.personas?.[template.pass];
    const model = override?.model ?? input.alternative.model;
    const effort = override?.effort ?? input.alternative.effort;
    return {
      pass: template.pass,
      onQuotaExhausted: input.alternative.onQuotaExhausted ? {...input.alternative.onQuotaExhausted, ...input.alternative.onQuotaExhausted.personas?.[template.pass]} : undefined,
      reviewer: override?.reviewer ?? input.alternative.reviewer,
      ...(model ? {model} : {}),
      ...(effort ? {effort} : {}),
    };
  });
  return baseline.map((pass): ReviewPassSelection => {
    const reviewer = input.explicit.reviewer ?? pass.reviewer;
    if (!reviewer || !isReviewerId(reviewer)) {
      throw new Error(`no reviewer configured - set review.reviewer in loops.json (run setup) or pass --reviewer <${reviewerIds.join("|")}>`);
    }
    const model = input.explicit.model ?? pass.model;
    const effort = getReviewer(reviewer).resolveEffort?.(model, input.explicit.effort)
      ?? input.explicit.effort ?? pass.effort;
    if (input.alternativesEnabled && reviewer === "cursor" && effort) {
      throw new Error("cursor reviewer does not support effort; omit effort or select a reviewer that supports it");
    }
    if ((input.platform ?? process.platform) === "darwin" && reviewer === "antigravity" &&
        pass.onQuotaExhausted?.reviewer === "claude" && !Object.values(input.explicit).some(Boolean)) {
      return {pass: pass.pass, reviewer: "claude", model: pass.onQuotaExhausted.model,
        ...(pass.onQuotaExhausted.effort ? {effort: pass.onQuotaExhausted.effort} : {}),
        switchedFrom: {reviewer: "antigravity", model, effort, reason: "unsupported_platform", destination: "default"}};
    }
    return {
      pass: pass.pass,
      ...(pass.switchedFrom && !Object.values(input.explicit).some(Boolean) ? {switchedFrom: pass.switchedFrom} : {}),
      ...(pass.onQuotaExhausted && quotaPair(reviewer, pass.onQuotaExhausted.reviewer, model) && !Object.values(input.explicit).some(Boolean)
        ? {onQuotaExhausted: pass.onQuotaExhausted} : {}),
      reviewer,
      ...(model ? {model} : {}),
      ...(effort ? {effort} : {}),
    };
  });
}
