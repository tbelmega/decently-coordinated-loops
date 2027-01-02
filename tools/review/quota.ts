/** Fallback invariants: Claude -> OpenCode or Antigravity and Antigravity or Contributor -> Claude;
 * final persona reviewers determine eligibility; saved evidence preserves the pair;
 * a switch is single-use and explicit selections never acquire eligibility. */
export function quotaPair(source: string, target: string, model?: string): boolean {
  return (source === "opencode" && contributorModel(model) && target === "claude") ||
    (source === "claude" && (target === "opencode" || target === "antigravity")) || (source === "antigravity" && target === "claude");
}
export interface OpenCodeTarget {
  reviewer: "opencode";
  model: string;
  effort?: string;
}
export interface QuotaFallback {
  reviewer: "opencode" | "claude" | "antigravity";
  model: string;
  effort?: string;
  personas?: Record<string, {model: string; effort?: string}>;
  contributor?: OpenCodeTarget & {projects: string[]};
}
export interface QuotaEvidence {
  onQuotaExhausted?: QuotaFallback;
  switchedFrom?: {
    reviewer: "claude" | "antigravity" | "opencode";
    model?: string;
    effort?: string;
    reason: "contributor_unavailable" | "usage_limit_reached" | "unsupported_platform" | "login_unavailable" | "consecutive_timeouts";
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
  if (object(value) && value.reviewer === "antigravity") {
    const effort = typeof value.model === "string" && /^gemini-4-neon-(low|medium|high|xhigh)$/.exec(value.model)?.[1];
    if (!effort || typeof value.model !== "string" || (value.effort !== undefined && value.effort !== effort) ||
        Object.keys(value).some(key => !["reviewer","model","effort"].includes(key)))
      throw new Error(`${path}: invalid Antigravity fallback`);
    return {reviewer:"antigravity", model:value.model, effort};
  }
  if (object(value) && value.reviewer === "claude") {
    const tuple = (entry: unknown): {model: string; effort?: string} => {
      if (!object(entry) || Object.keys(entry).some(k => !["model", "effort"].includes(k)) ||
          typeof entry.model !== "string" || !entry.model.trim() ||
          (entry.effort !== undefined && (typeof entry.effort !== "string" || !entry.effort.trim())))
        throw new Error(`${path}: invalid Claude fallback tuple`);
      return {model: entry.model, ...(entry.effort ? {effort: entry.effort} : {})};
    };
    if (Object.keys(value).some(k => !["reviewer", "model", "effort", "personas"].includes(k)))
      throw new Error(`${path}: invalid Claude fallback`);
    const result: QuotaFallback = {reviewer: "claude", ...tuple({model: value.model, ...(value.effort !== undefined ? {effort: value.effort} : {})})};
    if (value.personas !== undefined) {
      if (!object(value.personas)) throw new Error(`${path}: invalid fallback personas`);
      result.personas = {};
      for (const [name, entry] of Object.entries(value.personas)) {
        if (!["diff", "integration", "adversarial", "confirmation"].includes(name)) throw new Error(`${path}: invalid fallback persona`);
        result.personas[name] = tuple(entry);
      }
    }
    return result;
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
      !(source.reviewer === "opencode"
        ? input.reviewer === "claude" && typeof source.model === "string" && contributorModel(source.model) &&
          source.destination === "default" && source.reason === "contributor_unavailable"
        : (source.reviewer === "claude" && input.reviewer === "opencode" && source.reason === "usage_limit_reached") ||
          (source.reviewer === "claude" && input.reviewer === "antigravity" && source.destination === "default" &&
            (source.reason === "usage_limit_reached" || source.reason === "login_unavailable")) ||
          (source.reviewer === "antigravity" && input.reviewer === "claude" && source.destination === "default" &&
            (source.reason === "usage_limit_reached" || source.reason === "unsupported_platform" ||
             source.reason === "login_unavailable" || source.reason === "consecutive_timeouts"))) ||
      input.onQuotaExhausted !== undefined ||
      (source.destination !== "public" && source.destination !== "default") ||
      (source.model !== undefined && typeof source.model !== "string") ||
      (source.effort !== undefined && typeof source.effort !== "string")
    )
      throw new Error("invalid quota switch evidence");
    return {
      switchedFrom: {
        reviewer: source.reviewer as "claude" | "antigravity" | "opencode",
        reason: source.reason as NonNullable<QuotaEvidence["switchedFrom"]>["reason"],
        destination: source.destination,
        ...(source.model ? {model: source.model} : {}),
        ...(source.effort ? {effort: source.effort} : {}),
      },
    };
  }
  if (input.onQuotaExhausted === undefined) return {};
  const fallback = parseQuota(input.onQuotaExhausted, "saved quota fallback");
  if (!quotaPair(String(input.reviewer), fallback.reviewer, typeof input.model === "string" ? input.model : undefined)) throw new Error("invalid quota eligibility");
  return {onQuotaExhausted: fallback};
}

export function switchLabel(pass: QuotaEvidence): string {
  const source = pass.switchedFrom;
  return source
    ? `${source.reviewer}/${source.model ?? "default"}/${source.effort ?? "default"} (${source.reason}, ${source.destination}) -> `
    : "";
}
