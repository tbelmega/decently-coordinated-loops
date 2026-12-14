/** Configuration and persisted selection evidence use the same closed shape. */
export interface OpenCodeTarget {
  reviewer: "opencode";
  model: string;
  effort?: string;
}
export interface QuotaFallback extends OpenCodeTarget {
  contributor?: OpenCodeTarget & {projects: string[]};
}
export interface QuotaEvidence {
  onQuotaExhausted?: QuotaFallback;
  switchedFrom?: {
    reviewer: "claude";
    model?: string;
    effort?: string;
    reason: "usage_limit_reached";
    destination: "default" | "public";
  };
}

export function contributorModel(model?: string): boolean {
  return /contributor/i.test(model ?? "");
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseQuota(value: unknown, path: string): QuotaFallback {
  function target(input: unknown, publicOnly: boolean): OpenCodeTarget {
    const keys = ["reviewer", "model", "effort", publicOnly ? "projects" : "contributor"];
    if (
      !object(input) ||
      Object.keys(input).some((key) => !keys.includes(key)) ||
      input.reviewer !== "opencode" ||
      typeof input.model !== "string" ||
      !/^opencode-go\/[a-z0-9][a-z0-9.-]*$/.test(input.model) ||
      contributorModel(input.model) !== publicOnly ||
      (input.effort !== undefined && (typeof input.effort !== "string" || !input.effort.trim()))
    ) {
      throw new Error(`${path}: invalid ${publicOnly ? "Contributor" : "default"} OpenCode Go fallback`);
    }
    return {reviewer: "opencode", model: input.model, ...(input.effort ? {effort: input.effort} : {})};
  }
  const fallback: QuotaFallback = target(value, false);
  if (object(value) && value.contributor !== undefined) {
    const candidate = value.contributor;
    if (
      !object(candidate) ||
      !Array.isArray(candidate.projects) ||
      !candidate.projects.every((p) => typeof p === "string" && p.trim() && !p.includes("*"))
    ) {
      throw new Error(`${path}.contributor.projects must list explicit project IDs`);
    }
    fallback.contributor = {...target(candidate, true), projects: candidate.projects};
  }
  return fallback;
}

export function quotaEvidence(input: Record<string, unknown>): QuotaEvidence {
  const source = input.switchedFrom;
  if (source !== undefined) {
    if (
      !object(source) ||
      source.reviewer !== "claude" ||
      input.reviewer !== "opencode" ||
      source.reason !== "usage_limit_reached" ||
      input.onQuotaExhausted !== undefined ||
      (source.destination !== "public" && source.destination !== "default") ||
      (source.model !== undefined && typeof source.model !== "string") ||
      (source.effort !== undefined && typeof source.effort !== "string")
    )
      throw new Error("invalid quota switch evidence");
    return {
      switchedFrom: {
        reviewer: "claude",
        reason: source.reason,
        destination: source.destination,
        ...(source.model ? {model: source.model} : {}),
        ...(source.effort ? {effort: source.effort} : {}),
      },
    };
  }
  if (input.onQuotaExhausted === undefined) return {};
  if (input.reviewer !== "claude") throw new Error("invalid quota eligibility");
  return {onQuotaExhausted: parseQuota(input.onQuotaExhausted, "saved quota fallback")};
}

export function switchLabel(pass: QuotaEvidence): string {
  const source = pass.switchedFrom;
  return source
    ? `claude/${source.model ?? "default"}/${source.effort ?? "default"} (${source.reason}, ${source.destination}) -> `
    : "";
}
