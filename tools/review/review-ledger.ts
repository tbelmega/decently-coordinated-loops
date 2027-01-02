import {quotaEvidence, switchLabel} from "./quota.ts";
// The review ledger: the validated, append-only record of review rounds and the
// agent's per-finding dispositions. The JSON ledger is machine state; the Markdown
// render is the human surface. The invariant inventory and churn decision live in
// docs/review-ledger-invariants.md. Model-agnostic - a reviewer adapter (reviewers.ts)
// produces a Review; everything here is pure.

import {parseTestCapExits, renderTestCapExits, type TestCapExitEvidence} from "./review-test-evidence.ts";
import {parseCarryOvers, renderCarryOvers, type ReviewCarryOver} from "./review-carry-over.ts";
import {DEFAULT_REVIEW_MAX_ROUNDS, type ReviewClassConfig, type ReviewPersonaName} from "../config.ts";
import type {
  CombinedAuditNote,
  FindingOrigin,
  ReviewCoverage,
  ReviewMetrics,
  ReviewObligationResult,
} from "./review-audit.ts";
import {waiverRefusalReason} from "./review-classes.ts";
import type {ReviewManifest} from "./review-manifest.ts";
import {isReviewerId} from "./reviewers.ts";
import type {ReviewRoutingEvidence} from "./reviewer-routing.ts";

export const priorities = ["P0", "P1", "P2", "P3"] as const;
export const confidenceLevels = ["high", "medium", "low"] as const;
export const findingCausalities = [
  "introduced",
  "worsened",
  "unmet-obligation",
  "pre-existing",
  "unknown",
] as const;
export const dispositionKinds = [
  "accepted",
  "rejected",
  "already-addressed",
  "deferred-to-human",
  "accepted-as-limitation",
  "waived-by-policy",
  "tracked-elsewhere",
  "delegated-follow-up",
] as const;

export type Priority = (typeof priorities)[number];
export type Confidence = (typeof confidenceLevels)[number];
export type FindingCausality = (typeof findingCausalities)[number];
export type DispositionKind = (typeof dispositionKinds)[number];

export interface Finding {
  priority: Priority;
  title: string;
  file?: string;
  line?: number;
  evidence: string;
  impact: string;
  direction: string;
  confidence: Confidence;
  /** Whether the reviewed range owns this defect. Optional only for legacy ledgers
   * written before causal classification became part of reviewer output. */
  causality?: FindingCausality;
  origin?: FindingOrigin;
  passes?: ReviewPersonaName[];
  identity?: string;
  firstSeenRound?: number;
  obligationId?: string;
  /** Every obligation this finding answers, primary first. Several accepted findings can
   * describe one defect, and a single follow-up keeps all of them actionable; the audit
   * record has to say which, so this is persisted rather than derived. */
  obligationIds?: string[];
  repeatedFrom?: string[];
}

export interface Review {
  summary: string;
  findings: Finding[];
}

export interface FindingState {
  id: string;
  disposition?: DispositionKind;
}

export interface RoundState {
  findings: FindingState[];
  headSha?: string;
}

export interface ReviewDisposition {
  kind: DispositionKind;
  reason: string;
  /** Documentation evidence path (accepted-as-limitation only): repository-relative,
   * recorded normalized; resolution binds at each consuming gate, not at recording. */
  doc?: string;
  /** The change class authorizing this waiver (waived-by-policy only). Authorization is
   * re-validated against the RESOLVED config at every consuming gate, so a narrowed
   * class blocks a previously recorded waiver rather than the record certifying it. */
  class?: string;
  /** Where the fix lands (tracked-elsewhere only): a board item slug, or a
   * `repo#branch`/path pointer. The finding is conceded correct; its fix cannot land
   * inside this repository's reviewed range because the counterpart lands separately.
   * No pointer, no disposition. */
  tracks?: string;
  /** Effective causality confirmed by the implementer. Required for a delegated
   * follow-up and recorded when an unknown reviewer classification is resolved. */
  causality?: FindingCausality;
  /** Follow-up urgency. Only valid on delegated-follow-up. */
  urgency?: "normal" | "urgent";
  /** Chat or owner-queue pointer required when urgency is urgent. */
  escalation?: string;
  /** The prior finding id whose terminal decision this one repeats. Set only by the
   * automatic carry for an exact identity repeat of a terminally dispositioned
   * finding; a carried decision creates no new obligation (the original decision's
   * obligation still governs) and may be superseded by any fresh disposition. */
  carriedFrom?: string;
  /** Owner attribution - required for accepted-as-limitation on P0/P1 findings and for
   * the accepted disposition that reverses a limitation. */
  owner?: boolean;
  /** Completed-round count when this decision was recorded. An obligation result can
   * only close the obligation from a round after its creating decision - a terminal
   * result that pre-dates the decision proves nothing about it. Absent on legacy
   * dispositions, where the finding's own round is the fallback lower bound. */
  decidedAfterRound?: number;
}

export interface LedgerFinding extends Finding {
  id: string;
  disposition?: ReviewDisposition;
  /** Superseded decisions, chronological. Both sides of a supersession stay auditable;
   * obligations belong to the decision that created them, so this history is what makes
   * a reversal-created obligation distinguishable from the retired one. */
  history?: ReviewDisposition[];
}

export interface ReviewStepBack {
  path: string;
  /** Append-only round sequence used to resolve the historical reviewed trees. */
  triggerRounds: [number, number];
  /** Epoch-qualified identities for the same rounds. Optional only for legacy ledgers. */
  triggerRoundIds?: [string, string];
}

export interface ReviewRound {
  /** Append-only sequence retained for legacy pointers and audit ordering. */
  number: number;
  /** Review epoch and round number within that epoch. New ledgers always persist both;
   * old ledgers derive them from supersession boundaries. */
  epoch?: number;
  logicalRound?: number;
  headSha: string;
  model: string;
  reviewedAt: string;
  summary: string;
  findings: LedgerFinding[];
  /** Non-blocking P2/P3 observations returned under the severity floor (C1). They
   * carry no disposition and no obligation; absent on rounds run without the notes
   * channel. */
  notes?: CombinedAuditNote[];
  audit?: ReviewRoundAudit;
  stepBack?: ReviewStepBack;
  routing?: ReviewRoutingEvidence;
}

/** Token usage one pass reported, recorded only when its reviewer CLI exposed it. */
export interface ReviewPassTokens {
  input?: number;
  output?: number;
  total?: number;
}

export interface ReviewRoundAudit {
  kind: "full" | "remediation" | "base-delta";
  /** "remediation-range": the round ran under scoped confirmation
   * (`review.confirmation: "scoped"`), so the reviewer saw the remediation range alone
   * and only the obligation-classifying pass. Absent means the round covered the whole
   * `manifest.baseSha..headSha` range with every configured pass. Recorded because the
   * narrower round is exactly the one whose clean result proves less. */
  scope?: "remediation-range" | "full-widened";
  manifest: ReviewManifest;
  passes: ReviewRoundAuditPass[];
  obligations: ReviewObligationResult[];
  metrics: ReviewMetrics;
  /** The loop controls this round actually ran under (C0: "records the resolved
   * policy"). Recorded per round because they are what the terminal predicate reads,
   * and a measurement window that cannot tell a cap exit from a stall is not a
   * measurement. Absent on rounds recorded before the keys existed. */
  policy?: ReviewRoundPolicy;
  /** C2 shadow instrument: on a scoped round started with --shadow-full, the
   * round-1 personas also ran over the full range; their results are recorded here
   * and never block. Absent otherwise. */
  shadow?: {
    passes: ReviewRoundAuditPass[];
    findings: Finding[];
    /** Shadow pass failures, recorded instead of blocking. */
    errors?: string[];
  };
}

/** The resolved loop controls of one round, as the ledger keeps them. */
export interface ReviewRoundPolicy {
  maxRounds?: number;
  severityFloor?: "round-2-plus" | "all-rounds";
  terminalRejection?: boolean;
  capExit?: boolean;
  testBackedCapExit?: boolean;
  confirmation?: "full" | "scoped";
}

export interface ReviewRoundAuditPass {
  product?: import("./product-context.ts").ProductEvidence;
  pass: ReviewPersonaName;
  summary: string;
  coverage: ReviewCoverage;
  /** Wall time and token usage of this pass's reviewer invocation (C0 fields).
   * Absent on ledgers written before instrumentation, and tokens absent whenever
   * the reviewer CLI exposed no usage. */
  elapsedMs?: number;
  tokens?: ReviewPassTokens;
  /** Persona-engine attribution (C3): the model and effort this pass ran with. */
  model?: string;
  effort?: string;
}

export interface ReviewSupersession {
  /** rounds[0..afterRound-1] reviewed the superseded base recorded here. */
  afterRound: number;
  baseRef: string;
  baseSha: string;
  patchIds?: string[];
  archivedAt: string;
}

export interface ReviewLedger {
  version: 1;
  /** Marks ledgers whose active epoch has reviewer-routing lifecycle semantics. */
  routingVersion?: 1;
  /** Marks ledgers written after causal classification became mandatory. Absent on
   * legacy version 1 evidence, whose unresolved terminal decisions stay readable but
   * cannot clear the status gate. */
  causalScopeVersion?: 1;
  item?: string;
  /** The policy authority this review's class waivers are bound to, recorded when the
   * ledger is created and never rewritten afterwards. Absent on a ledger opened without
   * a data repo, and a waiver on such a ledger blocks - it is never backfilled, because
   * a binding a later run can supply is not a binding. */
  authority?: ReviewAuthority;
  /** The review profile (C8) this ledger is bound to, recorded at creation like the
   * authority and never rewritten: disposition and status re-resolve against it, and
   * a mid-review profile change is refused like a mid-review policy-repo change. */
  profile?: string;
  /** Identity bound to the active epoch. Historical attempts retain their own copy. */
  implementerIdentity?: import("../config.ts").ReviewImplementerIdentity;
  /** An owner-authorized round cap from `start --max-rounds` (C7), persisted so the
   * raise outlives the invocation: later starts and `status` honor it instead of
   * treating the lower configured cap as already reached. */
  maxRoundsOverride?: number;
  /** The owner rulings (`start --authorization`) behind each raise of maxRoundsOverride.
   * Absent on ledgers written before the ruling was required. */
  maxRoundsAuthorizations?: MaxRoundsAuthorization[];
  branch: string;
  baseRef: string;
  baseSha: string;
  patchIds?: string[];
  rounds: ReviewRound[];
  failures?: ReviewFailure[];
  /** Test-backed completion attempts; independent review history is unchanged. */
  testCapExits?: TestCapExitEvidence[];
  /** Implementer-attested moves of HEAD past a passed review; never independently reviewed. */
  carryOvers?: ReviewCarryOver[];
  supersessions?: ReviewSupersession[];
}

export interface ReviewFailure {
  headSha: string;
  model: string;
  attemptedAt: string;
  reason: string;
  epoch?: number;
  logicalRound?: number;
  attempt?: string;
  routing?: ReviewRoutingEvidence;
}

/** Which configuration may authorize a `waived-by-policy` disposition on this review.
 * Both halves are needed: the root alone still lets a later `projects.*.repo` edit select
 * a different project's classes - or drop the entry and fall through to a broader global
 * block - for a review that started under a narrower policy. */
export interface ReviewAuthority {
  /** Canonical root of the data repository whose loops.json governs this review. */
  dataRepo: string;
  /** The registered project whose review block was resolved at the first round. Absent
   * when the reviewed checkout matched no project, which means the global block governs
   * and must keep governing. */
  project?: string;
  /** Canonical root that project's `repo` pointed at when the review started. A
   * registered name is not an identity - `projects.<name>.repo` can be repointed at
   * another checkout while keeping the name - so the name alone would let a review be
   * governed by a policy that has since become somebody else's. */
  projectRepo?: string;
}

export interface CreateLedgerInput {
  item?: string;
  authority?: ReviewAuthority;
  profile?: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  patchIds?: string[];
}

export interface AddRoundInput {
  headSha: string;
  model: string;
  reviewedAt: string;
  review: Review;
  notes?: CombinedAuditNote[];
  audit?: ReviewRoundAudit;
  stepBack?: ReviewStepBack;
  routing?: ReviewRoutingEvidence;
}

export type ReviewObligationType = "remediation" | "documentation";

export interface ReviewObligation {
  /** Obligation id the reviewer classifies against: the finding id, qualified with
   * `#<decision>` when a superseding decision created it. An obligation belongs to the
   * decision, so a result recorded against a retired decision's id can never satisfy a
   * live one. */
  findingId: string;
  type: ReviewObligationType;
  /** Priority of the originating finding (C2): resolved through the finding each
   * time the obligation is read, so it survives superseding decisions and legacy
   * obligations resolve it the same way. Feeds the scoped-confirmation P0 widening
   * and the C7 cap exit. */
  priority: Priority;
  title: string;
  evidence: string;
  direction: string;
  dispositionReason: string;
  /** Documentation obligations carry the recorded doc path, consumed by the start gate
   * and handed to the confirmation pass as the artifact to verify. */
  doc?: string;
}

export function isDispositionKind(value: unknown): value is DispositionKind {
  return (dispositionKinds as readonly unknown[]).includes(value);
}

export function dispositionRequiresResolvedCausality(kind: DispositionKind): boolean {
  return (
    kind === "accepted" ||
    kind === "waived-by-policy" ||
    kind === "tracked-elsewhere" ||
    kind === "accepted-as-limitation" ||
    kind === "delegated-follow-up"
  );
}

function isPriority(value: unknown): value is Priority {
  return (priorities as readonly unknown[]).includes(value);
}

function isConfidence(value: unknown): value is Confidence {
  return (confidenceLevels as readonly unknown[]).includes(value);
}

export function isFindingCausality(value: unknown): value is FindingCausality {
  return (findingCausalities as readonly unknown[]).includes(value);
}

export function createReviewLedger(input: CreateLedgerInput): ReviewLedger {
  return {
    version: 1,
    routingVersion: 1,
    causalScopeVersion: 1,
    implementerIdentity: {},
    ...input,
    rounds: [],
  };
}

/** Evidence paths (--doc, --step-back) are recorded normalized and repository-relative;
 * absolute and traversal forms are rejected at recording time, and resolution to a
 * tracked regular file binds at each consuming gate (enforcement contract rule 1). */
export function validateEvidencePath(path: string): string {
  const normalized = path.startsWith("./") ? path.slice(2) : path;
  const segments = normalized.split("/");
  if (
    normalized.length === 0 ||
    path.startsWith("/") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`evidence path must be repository-relative without traversal: ${JSON.stringify(path)}`);
  }
  return normalized;
}

/** The three documented shapes a `tracked-elsewhere` pointer may take: a board item
 * slug, `repo#branch`, or a repository-relative path. Returns the normalized pointer or
 * throws.
 *
 * Shape-checked rather than merely non-blank because `tracked-elsewhere` is terminal and
 * creates no obligation: the pointer is the ONLY thing standing between a conceded,
 * actionable finding and no record of where its fix lands. A shape check cannot prove
 * the target exists - it is another repository's business, which is the whole point of
 * the kind - but it does reject prose, which is the failure this guards. */
/** The branch half of a `repo#branch` pointer, checked against a conservative WHITELIST
 * rather than against git's rejection rules.
 *
 * The property that has to hold is "anything we accept, git accepts" - not "we reject
 * everything git rejects". Three review rounds spent themselves on the second reading,
 * each finding one more thing the blacklist missed (`***`, then the ASCII control range
 * and DEL, then `.lock` on a non-final component), because a blacklist of another
 * program's grammar has an unbounded tail. Every component matching
 * `[A-Za-z0-9_][A-Za-z0-9._-]*` with no component ending in `.lock` is strictly narrower
 * than `git check-ref-format --branch`, so the first property holds by construction.
 *
 * It refuses some branch names git would take. That is the right trade for a pointer
 * field: a destination this cannot spell can be given as a path or a board-item slug.
 * See docs/design/review-policy-authority.md. */
function isRefNameShaped(branch: string): boolean {
  // Separators only BETWEEN alphanumeric runs. That shape forbids a leading dot, a
  // trailing dot and consecutive dots by construction rather than by three more
  // blacklist entries - which is the mistake the first attempt at this whitelist made,
  // by writing a character class permissive enough to accept `foo.` and `foo..bar`.
  const component = /^[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*$/;
  return (
    branch.length > 0 &&
    branch.split("/").every((part) => component.test(part) && !part.endsWith(".lock"))
  );
}

export function validateTracksPointer(pointer: string): string {
  const trimmed = pointer.trim();
  const slug = /^[a-z0-9]+(?:[-.][a-z0-9]+)*$/;
  const invalid = (): never => {
    throw new Error(
      `tracks must be a board item slug, "repo#branch", or a repository-relative path: ${JSON.stringify(pointer)}`,
    );
  };
  if (trimmed.length === 0 || /\s/.test(trimmed)) invalid();
  if (trimmed.includes("#")) {
    const [repository, ...rest] = trimmed.split("#");
    const branch = rest.join("#");
    if (rest.length !== 1 || !slug.test(repository) || !isRefNameShaped(branch)) invalid();
    return trimmed;
  }
  if (trimmed.includes("/")) return validateEvidencePath(trimmed);
  if (!slug.test(trimmed)) invalid();
  return trimmed;
}

function parseDisposition(input: unknown, path: string): ReviewDisposition | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) throw new Error(`${path} must be an object`);
  const kind = input.kind;
  if (!isDispositionKind(kind)) throw new Error(`${path}.kind is invalid`);
  if (input.owner !== undefined && typeof input.owner !== "boolean") {
    throw new Error(`${path}.owner must be a boolean when present`);
  }
  const decidedAfterRound = input.decidedAfterRound;
  if (
    decidedAfterRound !== undefined &&
    (typeof decidedAfterRound !== "number" || !Number.isInteger(decidedAfterRound) || decidedAfterRound < 0)
  ) {
    throw new Error(`${path}.decidedAfterRound must be a non-negative integer when present`);
  }
  const doc = optionalString(input, "doc", path);
  const waivedClass = optionalString(input, "class", path);
  const tracks = optionalString(input, "tracks", path);
  const causality = input.causality;
  if (causality !== undefined && !isFindingCausality(causality)) {
    throw new Error(`${path}.causality is invalid`);
  }
  const urgency = input.urgency;
  if (urgency !== undefined && urgency !== "normal" && urgency !== "urgent") {
    throw new Error(`${path}.urgency must be normal or urgent when present`);
  }
  const escalation = optionalString(input, "escalation", path);
  const carriedFrom = optionalString(input, "carriedFrom", path);
  return {
    kind,
    reason: requiredString(input, "reason", path),
    ...(doc ? {doc} : {}),
    ...(waivedClass ? {class: waivedClass} : {}),
    ...(tracks ? {tracks} : {}),
    ...(isFindingCausality(causality) ? {causality} : {}),
    ...(urgency === "normal" || urgency === "urgent" ? {urgency} : {}),
    ...(escalation ? {escalation} : {}),
    ...(carriedFrom ? {carriedFrom} : {}),
    ...(input.owner === true ? {owner: true} : {}),
    ...(typeof decidedAfterRound === "number" ? {decidedAfterRound} : {}),
  };
}

/** The kinds an exact identity repeat may automatically carry forward: terminal and
 * non-remediation. `accepted` never carries (a re-raised accepted defect is a
 * regression signal) and `deferred-to-human` never carries (only the owner closes it). */
export const carryableDispositionKinds: readonly DispositionKind[] = [
  "rejected",
  "accepted-as-limitation",
  "waived-by-policy",
  "tracked-elsewhere",
  "delegated-follow-up",
];

/** Invariant 5: a persisted decision honors the recording rules even when the ledger
 * arrived from disk - a malformed ledger must fail closed, not certify silently. */
function assertDecisionInvariants(
  decision: ReviewDisposition,
  finding: Pick<Finding, "priority" | "file" | "causality">,
  path: string,
  causalScopeVersion: 1 | undefined,
): void {
  const priority = finding.priority;
  if (
    decision.causality &&
    finding.causality &&
    finding.causality !== "unknown" &&
    decision.causality !== finding.causality
  ) {
    throw new Error(`${path}.causality contradicts the finding's known causality`);
  }
  if (decision.kind === "accepted-as-limitation") {
    if (!decision.doc) {
      throw new Error(`${path} is accepted-as-limitation and must carry a doc path`);
    }
    // No legacy writer existed for this kind, so a missing round stamp is
    // malformation - the legacy fallback must never apply to it.
    if (decision.decidedAfterRound === undefined) {
      throw new Error(`${path} is accepted-as-limitation and must carry decidedAfterRound`);
    }
    if (decision.doc !== validateEvidencePath(decision.doc)) {
      throw new Error(`${path}.doc must be a normalized repository-relative path`);
    }
    if ((priority === "P0" || priority === "P1") && decision.owner !== true) {
      throw new Error(`${path} is a ${priority} limitation and must carry owner attribution`);
    }
  } else if (decision.doc) {
    throw new Error(`${path}.doc is only valid on an accepted-as-limitation disposition`);
  }
  if (decision.kind === "waived-by-policy") {
    // Structural half of the waiver contract; authorization against the resolved
    // classes binds at each consuming gate, not at parse (a config edit must block a
    // stale waiver, not make the ledger unreadable).
    if (!decision.class) {
      throw new Error(`${path} is waived-by-policy and must name its authorizing class`);
    }
    if (!finding.file) {
      throw new Error(`${path} is waived-by-policy but its finding has no file anchor`);
    }
    // No legacy writer existed for this kind either.
    if (decision.decidedAfterRound === undefined) {
      throw new Error(`${path} is waived-by-policy and must carry decidedAfterRound`);
    }
  } else if (decision.class) {
    throw new Error(`${path}.class is only valid on a waived-by-policy disposition`);
  }
  if (decision.kind === "tracked-elsewhere" || decision.kind === "delegated-follow-up") {
    if (!decision.tracks) {
      throw new Error(`${path} is ${decision.kind} and must carry a tracks pointer naming where the fix lands`);
    }
    if (decision.tracks !== validateTracksPointer(decision.tracks)) {
      throw new Error(`${path}.tracks must be a normalized pointer`);
    }
    // No legacy writer existed for this kind.
    if (decision.decidedAfterRound === undefined) {
      throw new Error(`${path} is tracked-elsewhere and must carry decidedAfterRound`);
    }
  } else if (decision.tracks) {
    throw new Error(`${path}.tracks is only valid on tracked-elsewhere or delegated-follow-up`);
  }
  if (decision.kind === "delegated-follow-up") {
    if (decision.causality !== "pre-existing") {
      throw new Error(`${path} is delegated-follow-up and must carry pre-existing causality`);
    }
    if (!decision.urgency) {
      throw new Error(`${path} is delegated-follow-up and must carry urgency`);
    }
    if (decision.urgency === "urgent" && !decision.escalation) {
      throw new Error(`${path} is an urgent delegated-follow-up and must carry escalation evidence`);
    }
    if (decision.decidedAfterRound === undefined) {
      throw new Error(`${path} is delegated-follow-up and must carry decidedAfterRound`);
    }
  } else {
    if (decision.urgency) throw new Error(`${path}.urgency is only valid on delegated-follow-up`);
    if (decision.escalation) throw new Error(`${path}.escalation is only valid on delegated-follow-up`);
  }
  const effectiveCausality = decision.causality ?? finding.causality;
  if (
    decision.kind === "tracked-elsewhere" &&
    (effectiveCausality === "introduced" ||
      effectiveCausality === "worsened" ||
      effectiveCausality === "unmet-obligation")
  ) {
    throw new Error(`${path} routes a defect owned by the current workstream to tracked-elsewhere`);
  }
  if (
    dispositionRequiresResolvedCausality(decision.kind) &&
    (effectiveCausality === "unknown" || (causalScopeVersion === 1 && !effectiveCausality))
  ) {
    throw new Error(`${path} must resolve causality before using ${decision.kind}`);
  }
  if (decision.kind === "accepted" && effectiveCausality === "pre-existing") {
    throw new Error(`${path} accepts a pre-existing defect as current-workstream remediation`);
  }
  if (decision.carriedFrom !== undefined && !carryableDispositionKinds.includes(decision.kind)) {
    throw new Error(
      `${path}.carriedFrom is only valid on a carried terminal disposition (${carryableDispositionKinds.join(", ")})`,
    );
  }
}

function parseStepBack(input: unknown, path: string, roundNumber: number): ReviewStepBack | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) throw new Error(`${path} must be an object`);
  const notePath = requiredString(input, "path", path);
  if (notePath !== validateEvidencePath(notePath)) {
    throw new Error(`${path}.path must be a normalized repository-relative path`);
  }
  const triggerRounds = input.triggerRounds;
  if (
    !Array.isArray(triggerRounds) ||
    triggerRounds.length !== 2 ||
    triggerRounds.some((value) => typeof value !== "number" || !Number.isInteger(value) || value < 1)
  ) {
    throw new Error(`${path}.triggerRounds must be two positive round numbers`);
  }
  // The tripwire only ever arms from the two rounds immediately preceding the round
  // the note opens, so any other persisted pair cannot be the recorded evidence.
  if (roundNumber < 3 || triggerRounds[0] !== roundNumber - 2 || triggerRounds[1] !== roundNumber - 1) {
    throw new Error(
      `${path}.triggerRounds must be the two rounds immediately preceding round ${roundNumber}`,
    );
  }
  const triggerRoundIds = input.triggerRoundIds;
  if (
    triggerRoundIds !== undefined &&
    (!Array.isArray(triggerRoundIds) ||
      triggerRoundIds.length !== 2 ||
      triggerRoundIds.some((value) => typeof value !== "string" || !/^E[1-9]\d*-R[1-9]\d*$/.test(value)))
  ) {
    throw new Error(`${path}.triggerRoundIds must be two epoch-qualified round identifiers`);
  }
  return {
    path: notePath,
    triggerRounds: [triggerRounds[0], triggerRounds[1]],
    ...(Array.isArray(triggerRoundIds)
      ? {triggerRoundIds: [String(triggerRoundIds[0]), String(triggerRoundIds[1])] as [string, string]}
      : {}),
  };
}

function parseAuthority(input: unknown): ReviewAuthority | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) throw new Error("review ledger authority must be an object");
  const dataRepo = requiredString(input, "dataRepo", "review ledger authority");
  const project = optionalString(input, "project", "review ledger authority");
  const projectRepo = optionalString(input, "projectRepo", "review ledger authority");
  if (projectRepo && !project) {
    throw new Error("review ledger authority records a projectRepo without a project");
  }
  return {dataRepo, ...(project ? {project} : {}), ...(projectRepo ? {projectRepo} : {})};
}

function parseImplementerIdentity(
  input: unknown,
  path: string,
): import("../config.ts").ReviewImplementerIdentity {
  if (!isRecord(input)) throw new Error(`${path} must be an object`);
  const allowed = new Set(["harness", "model", "effort"]);
  const unknown = Object.keys(input).find((key) => !allowed.has(key));
  if (unknown) throw new Error(`${path}.${unknown} is not allowed`);
  const identity: import("../config.ts").ReviewImplementerIdentity = {};
  for (const field of ["harness", "model", "effort"] as const) {
    const value = input[field];
    if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
      throw new Error(`${path}.${field} must be a non-empty string when present`);
    }
    if (typeof value === "string") identity[field] = value;
  }
  return identity;
}

function parseRoutingEvidence(input: unknown, path: string): ReviewRoutingEvidence | undefined {
  if (input === undefined) return undefined;
  if (!isRecord(input)) throw new Error(`${path} must be an object`);
  const identity = parseImplementerIdentity(input.identity, `${path}.identity`);
  if (!isRecord(input.selection)) throw new Error(`${path}.selection must be an object`);
  const kind = input.selection.kind;
  let selection: ReviewRoutingEvidence["selection"];
  if (kind === "default") {
    selection = {kind};
  } else if (kind === "alternative") {
    const index = input.selection.index;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      throw new Error(`${path}.selection.index must be a non-negative integer`);
    }
    selection = {
      kind,
      index,
      when: parseImplementerIdentity(input.selection.when, `${path}.selection.when`),
    };
  } else {
    throw new Error(`${path}.selection.kind must be default or alternative`);
  }
  const parsePasses = (value: unknown, passesPath: string, required: boolean) => {
    if (value === undefined && !required) return undefined;
    if (!Array.isArray(value) || (required && value.length === 0)) {
      throw new Error(`${passesPath} must be ${required ? "a non-empty" : "an"} array`);
    }
    return value.map((pass, index) => {
      const passPath = `${passesPath}[${index}]`;
      if (!isRecord(pass) || !isReviewPersonaName(pass.pass) || !isReviewerId(pass.reviewer)) {
        throw new Error(`${passPath} must name a supported pass and reviewer`);
      }
      const model = optionalString(pass, "model", passPath);
      const effort = optionalString(pass, "effort", passPath);
      return {
        pass: pass.pass,
        reviewer: pass.reviewer,
        ...quotaEvidence(pass),
        ...(model ? {model} : {}),
        ...(effort ? {effort} : {}),
      };
    });
  };
  const finalPasses = parsePasses(input.finalPasses, `${path}.finalPasses`, true)!;
  const shadowPasses = parsePasses(input.shadowPasses, `${path}.shadowPasses`, false);
  let explicit: ReviewRoutingEvidence["explicit"];
  if (input.explicit !== undefined) {
    if (!isRecord(input.explicit)) throw new Error(`${path}.explicit must be an object`);
    const reviewer = input.explicit.reviewer;
    if (reviewer !== undefined && !isReviewerId(reviewer)) {
      throw new Error(`${path}.explicit.reviewer must be a supported reviewer`);
    }
    const model = optionalString(input.explicit, "model", `${path}.explicit`);
    const effort = optionalString(input.explicit, "effort", `${path}.explicit`);
    explicit = {
      ...(isReviewerId(reviewer) ? {reviewer} : {}),
      ...(model ? {model} : {}),
      ...(effort ? {effort} : {}),
    };
  }
  const retryOf = optionalString(input, "retryOf", path);
  if (input.legacyInitialization !== undefined && input.legacyInitialization !== true) {
    throw new Error(`${path}.legacyInitialization must be true when present`);
  }
  return {
    identity,
    selection,
    finalPasses,
    ...(shadowPasses ? {shadowPasses} : {}),
    ...(explicit && Object.keys(explicit).length > 0 ? {explicit} : {}),
    ...(retryOf ? {retryOf} : {}),
    ...(input.legacyInitialization === true ? {legacyInitialization: true} : {}),
  };
}

export function parseReviewLedger(input: unknown): ReviewLedger {
  if (!isRecord(input)) throw new Error("review ledger must be an object");
  if (input.version !== 1) throw new Error("review ledger version must be 1");
  if (input.routingVersion !== undefined && input.routingVersion !== 1) {
    throw new Error("review ledger routingVersion must be 1 when present");
  }
  const routingVersion = input.routingVersion === 1 ? 1 : undefined;
  if (input.causalScopeVersion !== undefined && input.causalScopeVersion !== 1) {
    throw new Error("review ledger causalScopeVersion must be 1 when present");
  }
  const causalScopeVersion = input.causalScopeVersion === 1 ? 1 : undefined;
  const authority = parseAuthority(input.authority);
  if (!Array.isArray(input.rounds)) throw new Error("review ledger rounds must be an array");
  const totalRounds = input.rounds.length;
  const rounds = input.rounds.map((roundInput, roundIndex): ReviewRound => {
    const path = `rounds[${roundIndex}]`;
    if (!isRecord(roundInput)) throw new Error(`${path} must be an object`);
    const roundFindings = roundInput.findings;
    if (!Array.isArray(roundFindings)) throw new Error(`${path}.findings must be an array`);
    const parsedReview = parseReview({ summary: roundInput.summary, findings: roundFindings });
    const findings = parsedReview.findings.map((finding, findingIndex): LedgerFinding => {
      const findingInput = roundFindings[findingIndex];
      if (!isRecord(findingInput)) throw new Error(`${path}.findings[${findingIndex}] must be an object`);
      const findingPath = `${path}.findings[${findingIndex}]`;
      const disposition = parseDisposition(findingInput.disposition, `${findingPath}.disposition`);
      const persistedFinding = {
        ...finding,
        ...(isFindingCausality(findingInput.causality) ? {causality: findingInput.causality} : {}),
      };
      if (disposition) {
        assertDecisionInvariants(disposition, persistedFinding, `${findingPath}.disposition`, causalScopeVersion);
      }
      if (findingInput.history !== undefined && !Array.isArray(findingInput.history)) {
        throw new Error(`${findingPath}.history must be an array when present`);
      }
      const history = Array.isArray(findingInput.history)
        ? findingInput.history.map((entry, historyIndex) => {
            const historyPath = `${findingPath}.history[${historyIndex}]`;
            const parsed = parseDisposition(entry, historyPath);
            if (!parsed) throw new Error(`${historyPath} must be an object`);
            assertDecisionInvariants(parsed, persistedFinding, historyPath, causalScopeVersion);
            return parsed;
          })
        : undefined;
      if (history?.length && !disposition) {
        throw new Error(`${findingPath}.history requires a live disposition to have superseded it`);
      }
      // The recorder permits exactly two supersessions; a persisted chain claiming any
      // other transition is malformed, not merely unusual.
      const decisions = [...(history ?? []), ...(disposition ? [disposition] : [])];
      // Supersession chains post-date the legacy era too: every member was recorded by
      // a stamping recorder, so an omitted stamp anywhere in a chain is malformation
      // that would otherwise re-open the legacy ordering fallback.
      if (decisions.length > 1) {
        for (const [decisionIndex, decision] of decisions.entries()) {
          if (decision.decidedAfterRound === undefined) {
            throw new Error(
              `${findingPath} decision ${decisionIndex} belongs to a supersession chain and must carry decidedAfterRound`,
            );
          }
        }
      }
      for (const decision of decisions) {
        // No decision can be recorded before its finding's round exists or after more
        // rounds than the ledger holds - a forged stamp would let a pre-decision
        // result close the obligation (openObligations trusts this value).
        if (
          decision.decidedAfterRound !== undefined &&
          (decision.decidedAfterRound < roundIndex + 1 || decision.decidedAfterRound > totalRounds)
        ) {
          throw new Error(
            `${findingPath} has a decision whose decidedAfterRound (${decision.decidedAfterRound}) lies outside the finding's possible decision window`,
          );
        }
      }
      for (let decisionIndex = 0; decisionIndex + 1 < decisions.length; decisionIndex += 1) {
        const predecessor = decisions[decisionIndex];
        const successor = decisions[decisionIndex + 1];
        if (
          predecessor.decidedAfterRound !== undefined &&
          successor.decidedAfterRound !== undefined &&
          successor.decidedAfterRound < predecessor.decidedAfterRound
        ) {
          throw new Error(`${findingPath} has a supersession chain whose decidedAfterRound stamps run backwards`);
        }
        const permitted =
          predecessor.kind === "deferred-to-human" ||
          // An automatically carried decision is an override target by design: the
          // fresh hand-written disposition supersedes it, both sides staying in the
          // audit record.
          predecessor.carriedFrom !== undefined ||
          (predecessor.kind === "accepted-as-limitation" &&
            successor.kind === "accepted" &&
            successor.owner === true);
        if (!permitted) {
          throw new Error(
            `${findingPath} has an unsupported disposition supersession: ${predecessor.kind} may only be superseded by ${predecessor.kind === "accepted-as-limitation" ? "an owner-attributed accepted disposition" : "nothing"}`,
          );
        }
      }
      // Provenance fields fail closed when present but invalid - a silently dropped
      // origin would disarm the remediation-churn tripwire. Only omission is legacy.
      if (findingInput.origin !== undefined && !isFindingOrigin(findingInput.origin)) {
        throw new Error(`${findingPath}.origin is invalid`);
      }
      if (findingInput.causality !== undefined && !isFindingCausality(findingInput.causality)) {
        throw new Error(`${findingPath}.causality is invalid`);
      }
      if (findingInput.passes !== undefined && !isReviewPersonaNameArray(findingInput.passes)) {
        throw new Error(`${findingPath}.passes is invalid`);
      }
      if (
        findingInput.firstSeenRound !== undefined &&
        (typeof findingInput.firstSeenRound !== "number" ||
          !Number.isInteger(findingInput.firstSeenRound) ||
          findingInput.firstSeenRound < 1)
      ) {
        throw new Error(`${findingPath}.firstSeenRound must be a positive integer when present`);
      }
      if (findingInput.repeatedFrom !== undefined && !isStringArray(findingInput.repeatedFrom)) {
        throw new Error(`${findingPath}.repeatedFrom must be an array of strings when present`);
      }
      if (findingInput.obligationIds !== undefined && !isStringArray(findingInput.obligationIds)) {
        throw new Error(`${findingPath}.obligationIds must be an array of strings when present`);
      }
      return {
        ...finding,
        id: requiredString(findingInput, "id", findingPath),
        ...(isFindingOrigin(findingInput.origin) ? {origin: findingInput.origin} : {}),
        ...(isFindingCausality(findingInput.causality) ? {causality: findingInput.causality} : {}),
        ...(isReviewPersonaNameArray(findingInput.passes) ? {passes: findingInput.passes} : {}),
        ...(optionalString(findingInput, "identity", findingPath)
          ? {identity: String(findingInput.identity)}
          : {}),
        ...(typeof findingInput.firstSeenRound === "number" ? {firstSeenRound: findingInput.firstSeenRound} : {}),
        ...(optionalString(findingInput, "obligationId", findingPath)
          ? {obligationId: String(findingInput.obligationId)}
          : {}),
        ...(isStringArray(findingInput.obligationIds) ? {obligationIds: findingInput.obligationIds} : {}),
        ...(isStringArray(findingInput.repeatedFrom) ? {repeatedFrom: findingInput.repeatedFrom} : {}),
        ...(disposition ? { disposition } : {}),
        ...(history?.length ? {history} : {}),
      };
    });
    const number = roundInput.number;
    if (typeof number !== "number" || !Number.isInteger(number) || number !== roundIndex + 1) {
      throw new Error(`${path}.number must be ${roundIndex + 1}`);
    }
    const stepBack = parseStepBack(roundInput.stepBack, `${path}.stepBack`, roundIndex + 1);
    const epoch = roundInput.epoch;
    if (epoch !== undefined && (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 1)) {
      throw new Error(`${path}.epoch must be a positive integer when present`);
    }
    const logicalRound = roundInput.logicalRound;
    if (
      logicalRound !== undefined &&
      (typeof logicalRound !== "number" || !Number.isInteger(logicalRound) || logicalRound < 1)
    ) {
      throw new Error(`${path}.logicalRound must be a positive integer when present`);
    }
    // A present audit must parse or the ledger fails closed: silently dropping it
    // would erase the round's persisted review evidence on the next rewrite and turn
    // a malformed terminal classification into a fresh attempt.
    let audit: ReviewRoundAudit | undefined;
    if (roundInput.audit !== undefined) {
      if (!isReviewRoundAudit(roundInput.audit)) {
        throw new Error(`${path}.audit is present but invalid`);
      }
      audit = roundInput.audit;
    }
    // Present notes must parse or the ledger fails closed, like audit above; a P0/P1
    // in notes is malformation - the floor demotes only P2/P3, never a blocker.
    let notes: CombinedAuditNote[] | undefined;
    if (roundInput.notes !== undefined) {
      if (!isReviewRoundNotes(roundInput.notes)) {
        throw new Error(`${path}.notes is present but invalid (notes carry only P2/P3)`);
      }
      notes = roundInput.notes;
    }
    const routing = parseRoutingEvidence(roundInput.routing, `${path}.routing`);
    return {
      number,
      ...(typeof epoch === "number" ? {epoch} : {}),
      ...(typeof logicalRound === "number" ? {logicalRound} : {}),
      headSha: requiredString(roundInput, "headSha", path),
      model: requiredString(roundInput, "model", path),
      reviewedAt: requiredString(roundInput, "reviewedAt", path),
      summary: parsedReview.summary,
      findings,
      ...(notes ? {notes} : {}),
      ...(audit ? {audit} : {}),
      ...(stepBack ? {stepBack} : {}),
      ...(routing ? {routing} : {}),
    };
  });
  if (input.failures !== undefined && !Array.isArray(input.failures)) {
    throw new Error("review ledger failures must be an array when present");
  }
  const failures = Array.isArray(input.failures)
    ? input.failures.map((failureInput, failureIndex): ReviewFailure => {
        const path = `failures[${failureIndex}]`;
        if (!isRecord(failureInput)) throw new Error(`${path} must be an object`);
        const coordinateFields = [failureInput.epoch, failureInput.logicalRound, failureInput.attempt];
        const coordinateCount = coordinateFields.filter((value) => value !== undefined && value !== null).length;
        if (coordinateCount !== 0 && coordinateCount !== coordinateFields.length) {
          throw new Error(`${path}.epoch, logicalRound, and attempt must be present together`);
        }
        if (
          failureInput.epoch !== undefined &&
          (typeof failureInput.epoch !== "number" || !Number.isInteger(failureInput.epoch) || failureInput.epoch < 1)
        ) {
          throw new Error(`${path}.epoch must be a positive integer when present`);
        }
        if (
          failureInput.logicalRound !== undefined &&
          (typeof failureInput.logicalRound !== "number" ||
            !Number.isInteger(failureInput.logicalRound) ||
            failureInput.logicalRound < 1)
        ) {
          throw new Error(`${path}.logicalRound must be a positive integer when present`);
        }
        const attempt = optionalString(failureInput, "attempt", path);
        if (attempt !== undefined && !/^[a-z]+$/.test(attempt)) {
          throw new Error(`${path}.attempt must be a lowercase alphabetic suffix when present`);
        }
        const routing = parseRoutingEvidence(failureInput.routing, `${path}.routing`);
        return {
          headSha: requiredString(failureInput, "headSha", path),
          model: requiredString(failureInput, "model", path),
          attemptedAt: requiredString(failureInput, "attemptedAt", path),
          reason: requiredString(failureInput, "reason", path),
          ...(typeof failureInput.epoch === "number" ? {epoch: failureInput.epoch} : {}),
          ...(typeof failureInput.logicalRound === "number" ? {logicalRound: failureInput.logicalRound} : {}),
          ...(attempt ? {attempt} : {}),
          ...(routing ? {routing} : {}),
        };
      })
    : undefined;
  // A step-back record claims its trigger pair armed the tripwire; the referenced
  // rounds' own findings are in this ledger, so an untriggered claim is detectable
  // malformation, not trusted history.
  for (const round of rounds) {
    if (!round.stepBack) continue;
    const [older, newer] = round.stepBack.triggerRounds.map((number) => rounds[number - 1]);
    if (!isRemediationDominated(older) || !isRemediationDominated(newer)) {
      throw new Error(
        `rounds[${round.number - 1}].stepBack references trigger rounds that are not both remediation-dominated`,
      );
    }
  }
  if (input.supersessions !== undefined && !Array.isArray(input.supersessions)) {
    throw new Error("review ledger supersessions must be an array when present");
  }
  const supersessions = Array.isArray(input.supersessions)
    ? input.supersessions.map((supersessionInput, supersessionIndex): ReviewSupersession => {
        const path = `supersessions[${supersessionIndex}]`;
        if (!isRecord(supersessionInput)) throw new Error(`${path} must be an object`);
        const afterRound = supersessionInput.afterRound;
        if (
          typeof afterRound !== "number" ||
          !Number.isInteger(afterRound) ||
          afterRound < 0 ||
          afterRound > rounds.length
        ) {
          throw new Error(`${path}.afterRound must be a completed-round count`);
        }
        return {
          afterRound,
          baseRef: requiredString(supersessionInput, "baseRef", path),
          baseSha: requiredString(supersessionInput, "baseSha", path),
          ...(isStringArray(supersessionInput.patchIds) ? {patchIds: supersessionInput.patchIds} : {}),
          archivedAt: requiredString(supersessionInput, "archivedAt", path),
        };
      })
    : undefined;
  for (let supersessionIndex = 1; supersessionIndex < (supersessions?.length ?? 0); supersessionIndex += 1) {
    if ((supersessions?.[supersessionIndex].afterRound ?? 0) < (supersessions?.[supersessionIndex - 1].afterRound ?? 0)) {
      throw new Error("review ledger supersession boundaries must be nondecreasing");
    }
  }
  const coordinateLedger = {supersessions};
  for (const [roundIndex, round] of rounds.entries()) {
    const expected = roundCoordinates(coordinateLedger, roundIndex + 1);
    if (round.epoch !== undefined && round.epoch !== expected.epoch) {
      throw new Error(`rounds[${roundIndex}].epoch must be ${expected.epoch}`);
    }
    if (round.logicalRound !== undefined && round.logicalRound !== expected.logicalRound) {
      throw new Error(`rounds[${roundIndex}].logicalRound must be ${expected.logicalRound}`);
    }
    if (round.stepBack?.triggerRoundIds) {
      const expectedTriggerIds = round.stepBack.triggerRounds.map((sequence) =>
        reviewRoundIdentifier(coordinateLedger, sequence),
      );
      if (round.stepBack.triggerRoundIds.some((identifier, index) => identifier !== expectedTriggerIds[index])) {
        throw new Error(`rounds[${roundIndex}].stepBack.triggerRoundIds do not match triggerRounds`);
      }
    }
  }
  const expectedFailureCoordinates = derivedFailureCoordinates({rounds, failures, supersessions});
  for (const [failureIndex, failure] of (failures ?? []).entries()) {
    if (failure.epoch === undefined || failure.logicalRound === undefined || !failure.attempt) continue;
    const expected = expectedFailureCoordinates[failureIndex];
    if (
      failure.epoch !== expected.epoch ||
      failure.logicalRound !== expected.logicalRound ||
      failure.attempt !== expected.attempt
    ) {
      throw new Error(`failures[${failureIndex}] coordinates contradict ledger history`);
    }
  }
  return {
    version: 1,
    ...(routingVersion === 1 ? {routingVersion} : {}),
    ...(input.testCapExits !== undefined ? {testCapExits: parseTestCapExits(input.testCapExits)} : {}),
    ...(input.carryOvers !== undefined ? {carryOvers: parseCarryOvers(input.carryOvers)} : {}),
    ...(causalScopeVersion === 1 ? {causalScopeVersion} : {}),
    ...(optionalString(input, "item", "review ledger") ? { item: String(input.item) } : {}),
    ...(authority ? { authority } : {}),
    ...(optionalString(input, "profile", "review ledger") ? { profile: String(input.profile) } : {}),
    ...(input.implementerIdentity !== undefined
      ? {implementerIdentity: parseImplementerIdentity(input.implementerIdentity, "review ledger implementerIdentity")}
      : {}),
    ...(input.maxRoundsOverride !== undefined
      ? (() => {
          if (typeof input.maxRoundsOverride !== "number" || !Number.isInteger(input.maxRoundsOverride) || input.maxRoundsOverride < 1) {
            throw new Error("review ledger maxRoundsOverride must be an integer >= 1");
          }
          return { maxRoundsOverride: input.maxRoundsOverride };
        })()
      : {}),
    ...(input.maxRoundsAuthorizations !== undefined
      ? {maxRoundsAuthorizations: parseMaxRoundsAuthorizations(input.maxRoundsAuthorizations)}
      : {}),
    branch: requiredString(input, "branch", "review ledger"),
    baseRef: requiredString(input, "baseRef", "review ledger"),
    baseSha: requiredString(input, "baseSha", "review ledger"),
    ...(isStringArray(input.patchIds) ? {patchIds: input.patchIds} : {}),
    rounds,
    ...(failures ? { failures } : {}),
    ...(supersessions?.length ? {supersessions} : {}),
  };
}

export function liveRounds(ledger: ReviewLedger): ReviewRound[] {
  const latest = ledger.supersessions?.at(-1);
  return latest ? ledger.rounds.slice(latest.afterRound) : ledger.rounds;
}

export function activeReviewEpoch(ledger: ReviewLedger): number {
  return (ledger.supersessions?.length ?? 0) + 1;
}

function roundCoordinates(ledger: Pick<ReviewLedger, "supersessions">, sequence: number): {
  epoch: number;
  logicalRound: number;
} {
  let epoch = 1;
  let epochStart = 0;
  for (const supersession of ledger.supersessions ?? []) {
    if (sequence <= supersession.afterRound) break;
    epoch += 1;
    epochStart = supersession.afterRound;
  }
  return {epoch, logicalRound: sequence - epochStart};
}

export function reviewRoundIdentifier(
  ledger: Pick<ReviewLedger, "supersessions">,
  sequence: number,
): string {
  const coordinates = roundCoordinates(ledger, sequence);
  return `E${coordinates.epoch}-R${coordinates.logicalRound}`;
}

function attemptSuffix(attemptNumber: number): string {
  let remaining = attemptNumber;
  let suffix = "";
  while (remaining > 0) {
    remaining -= 1;
    suffix = String.fromCharCode(97 + (remaining % 26)) + suffix;
    remaining = Math.floor(remaining / 26);
  }
  return suffix;
}

type FailureCoordinateLedger = Pick<ReviewLedger, "rounds" | "failures" | "supersessions">;

/** The round a failed attempt belongs to. */
function failureRound(
  ledger: FailureCoordinateLedger,
  failure: {attemptedAt: string},
): {epoch: number; logicalRound: number} {
  let epoch = 1;
  let epochStart = 0;
  for (const supersession of ledger.supersessions ?? []) {
    if (failure.attemptedAt < supersession.archivedAt) break;
    epoch += 1;
    epochStart = supersession.afterRound;
  }
  const epochEnd = ledger.supersessions?.[epoch - 1]?.afterRound ?? ledger.rounds.length;
  const completedBeforeAttempt = ledger.rounds
    .slice(epochStart, epochEnd)
    .filter((round) => round.reviewedAt < failure.attemptedAt)
    .length;
  return {epoch, logicalRound: completedBeforeAttempt + 1};
}

interface FailureCoordinates {
  epoch: number;
  logicalRound: number;
  attempt: string;
}

/** Every failure's coordinates from ledger history, in one pass over the failures. */
function derivedFailureCoordinates(ledger: FailureCoordinateLedger): FailureCoordinates[] {
  const attempts = new Map<string, number>();
  return (ledger.failures ?? []).map((failure) => {
    const round = failureRound(ledger, failure);
    const key = `${round.epoch}:${round.logicalRound}`;
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    return {...round, attempt: attemptSuffix(attempt)};
  });
}

/** Every failure's coordinates: the stored ones, or derived for a legacy failure. */
function failureCoordinates(ledger: FailureCoordinateLedger): FailureCoordinates[] {
  const derived = derivedFailureCoordinates(ledger);
  return (ledger.failures ?? []).map(({epoch, logicalRound, attempt}, failureIndex) =>
    epoch !== undefined && logicalRound !== undefined && attempt
      ? {epoch, logicalRound, attempt}
      : derived[failureIndex],
  );
}

/** Enforcement contract rule 5: a changed patch series resets round mechanics only. The
 * same ledger continues - every disposition, obligation, and the tripwire's round
 * history stay in place by construction - while the superseded base context is recorded
 * here and the live window restarts after the last completed round. */
export function supersedeLedgerBase(
  ledger: ReviewLedger,
  next: {baseRef: string; baseSha: string; patchIds?: string[]; archivedAt: string},
): ReviewLedger {
  // An owner-authorized round raise does not ride into the new epoch: a changed patch
  // series is reviewed against its own configured cap, and the owner re-authorizes if
  // the new epoch needs more rounds too. Dropped explicitly rather than by omission,
  // because everything else here is deliberately carried forward.
  const {
    maxRoundsOverride: _superseded,
    maxRoundsAuthorizations: _supersededAuthorizations,
    implementerIdentity: _supersededIdentity,
    ...carried
  } = ledger;
  return {
    ...carried,
    ...(ledger.routingVersion === 1 ? {implementerIdentity: {}} : {}),
    baseRef: next.baseRef,
    baseSha: next.baseSha,
    ...(next.patchIds ? {patchIds: next.patchIds} : {}),
    supersessions: [
      ...(ledger.supersessions ?? []),
      {
        afterRound: ledger.rounds.length,
        baseRef: ledger.baseRef,
        baseSha: ledger.baseSha,
        ...(ledger.patchIds ? {patchIds: ledger.patchIds} : {}),
        archivedAt: next.archivedAt,
      },
    ],
  };
}

export function recordReviewFailure(ledger: ReviewLedger, failure: ReviewFailure): ReviewLedger {
  const epoch = activeReviewEpoch(ledger);
  const logicalRound = liveRounds(ledger).length + 1;
  const priorAttempts = failureCoordinates(ledger).filter((prior) =>
    prior.epoch === epoch && prior.logicalRound === logicalRound,
  ).length;
  return {
    ...ledger,
    failures: [
      ...(ledger.failures ?? []),
      {
        ...failure,
        epoch,
        logicalRound,
        attempt: attemptSuffix(priorAttempts + 1),
      },
    ],
  };
}

export function addReviewRound(ledger: ReviewLedger, input: AddRoundInput): ReviewLedger {
  const number = ledger.rounds.length + 1;
  const epoch = activeReviewEpoch(ledger);
  const logicalRound = liveRounds(ledger).length + 1;
  const findingPrefix = `E${epoch}-R${logicalRound}`;
  return {
    ...ledger,
    rounds: [
      ...ledger.rounds,
      {
        number,
        epoch,
        logicalRound,
        headSha: input.headSha,
        model: input.model,
        reviewedAt: input.reviewedAt,
        summary: input.review.summary,
        findings: input.review.findings.map((finding, index) => ({
          ...finding,
          id: `${findingPrefix}-F${index + 1}`,
        })),
        ...(input.notes ? {notes: input.notes} : {}),
        ...(input.audit ? {audit: input.audit} : {}),
        ...(input.stepBack ? {stepBack: input.stepBack} : {}),
        ...(input.routing ? {routing: input.routing} : {}),
      },
    ],
  };
}

// The obligation contract's invariant list (C3 artifact; the C1/C2 enforcement contract
// in the containment spec is the source). Every fix in this space is verified against
// the whole list, not only against the finding that prompted it:
//   1. Evidence paths are normalized repo-relative; resolution to a tracked regular
//      file binds at each consuming gate, not at recording.
//   2. Obligations are typed by the decision that created them; `fixed` is terminal
//      only for remediation, `documented` only for documentation.
//   3. Obligation ids are decision-specific; a result recorded against a retired
//      decision's id never satisfies a live obligation.
//   4. A result may only be recorded for an obligation that was open when its round
//      ran (parseReviewPass rejects unsolicited ids), so every persisted result
//      post-dates the decision that opened its obligation.
//   5. Persisted decision state is parser-enforced, not only recorder-enforced: doc
//      presence and shape, P0/P1 owner attribution, the permitted supersession chain,
//      and each decision's round stamp (bounded by the finding's round and the round
//      count, monotonic along the chain, and MANDATORY for decisions no legacy writer
//      could have produced - a limitation, or any member of a supersession chain)
//      hold for live decisions and history alike. A persisted step-back record must
//      reference the immediately preceding round pair and that pair must actually
//      satisfy the tripwire predicate.
//   6. Base supersession resets round mechanics only; decisions, obligations, and
//      tripwire state carry forward by construction.
//   7. Each persisted result carries its obligation type; a result whose status
//      contradicts its stamped type is malformation, and a documented result must
//      always carry its type (no legacy writer existed for that status).
//
// Trust boundary (accepted-as-limitation, 2026-08-14; also the step-back analysis for
// the tripwire the containment spec's own review rounds 2 and 3 armed):
// The persisted ledger is trusted machine state. The operating contract forbids
// hand-editing it, and every write goes through this module's recorder functions. The
// parser therefore fails closed on MALFORMATION - shape violations, contradictory
// status/type stamps, out-of-window or non-monotonic decision stamps, unsupported
// supersession chains, invalid evidence paths, impossible step-back trigger pairs -
// but it does NOT authenticate history against a well-formed forgery. An editor able
// to produce semantically consistent JSON can equally delete findings, rewrite
// reasons, or drop whole rounds, and no self-contained mutable file can prove its own
// past. Catching an in-window re-stamp of decidedAfterRound (spec-review findings
// R3-F1/F2/F3/F5) would require an append-only, externally anchored decision journal,
// a redesign whose cost exceeds this component's assurance bar. Decision: remove that
// invariant family from the parser's obligations by this documented boundary rather
// than continue patching guards; this covers the in-window residue of remediation
// obligations R2-F3 and R2-F4, whose window and monotonicity validation is
// implemented above.
const obligationBearingKinds: readonly DispositionKind[] = ["accepted", "accepted-as-limitation"];

/** The obligation id a finding's CURRENT decision owns. The first obligation-bearing
 * decision keeps the bare finding id (every legacy ledger recorded results that way);
 * a superseding decision gets `#<decision-number>`, so no result recorded against a
 * retired decision can satisfy the live obligation (enforcement contract rule 4). */
export function currentObligationId(finding: LedgerFinding): string {
  const priorBearing = (finding.history ?? []).filter((decision) =>
    obligationBearingKinds.includes(decision.kind),
  ).length;
  return priorBearing === 0 ? finding.id : `${finding.id}#${priorBearing + 1}`;
}

const terminalStatusByType: Record<ReviewObligationType, "fixed" | "documented"> = {
  remediation: "fixed",
  documentation: "documented",
};

/** Every open obligation across the whole ledger, typed by the decision that created it:
 * `accepted` creates a remediation obligation (terminal: fixed), `accepted-as-limitation`
 * a documentation obligation (terminal: documented). Supersession of the review base
 * never drops these - the rounds carrying the decisions stay in the ledger. */
export function openObligations(ledger: ReviewLedger): ReviewObligation[] {
  const terminalResults = ledger.rounds.flatMap((round) =>
    round.audit?.obligations
      .filter((result) => result.status === "fixed" || result.status === "documented")
      // A result's stamped type must agree with what its status closes; the status
      // itself types a legacy unstamped result.
      .map((result) => ({
        round: round.number,
        key: `${result.status}:${result.findingId}:${result.type ?? (result.status === "documented" ? "documentation" : "remediation")}`,
      })) ?? [],
  );
  return ledger.rounds.flatMap((round) =>
    round.findings.flatMap((finding): ReviewObligation[] => {
      const decision = finding.disposition;
      if (!decision || !obligationBearingKinds.includes(decision.kind)) return [];
      // A carried decision creates no new obligation: the original decision on the
      // finding it repeats still owns the obligation (and its terminal result).
      if (decision.carriedFrom) return [];
      const type: ReviewObligationType = decision.kind === "accepted" ? "remediation" : "documentation";
      const id = currentObligationId(finding);
      // A result closes the obligation only from a round after its creating decision:
      // a terminal result that pre-dates the decision (a legacy unsolicited result)
      // proves nothing about it. Legacy decisions carry no round stamp; the finding's
      // own round is the lower bound then, since no decision precedes its finding.
      const decidedAfterRound = decision.decidedAfterRound ?? round.number;
      const closed = terminalResults.some(
        (result) =>
          result.key === `${terminalStatusByType[type]}:${id}:${type}` && result.round > decidedAfterRound,
      );
      if (closed) return [];
      return [{
        findingId: id,
        type,
        priority: finding.priority,
        title: finding.title,
        evidence: finding.evidence,
        direction: finding.direction,
        dispositionReason: decision.reason,
        ...(type === "documentation" && decision.doc ? {doc: decision.doc} : {}),
      }];
    }),
  );
}

export interface TripwireRound {
  number: number;
  headSha: string;
  remediationCount: number;
  findingCount: number;
}

export type TripwireState = {armed: false} | {armed: true; rounds: [TripwireRound, TripwireRound]};

/** C1: a completed round is remediation-dominated when it has at least one finding and
 * strictly more than half carry `origin: remediation`. The tripwire arms when the two
 * most recently completed rounds are both dominated. It reads the full round history -
 * base supersession resets round mechanics, not containment state. */
function isRemediationDominated(round: Pick<ReviewRound, "findings">): boolean {
  const remediationCount = round.findings.filter((finding) => finding.origin === "remediation").length;
  return round.findings.length > 0 && remediationCount * 2 > round.findings.length;
}

export function remediationChurnTripwire(ledger: ReviewLedger): TripwireState {
  if (ledger.rounds.length < 2) return {armed: false};
  const [older, newer] = ledger.rounds.slice(-2).map((round): TripwireRound => ({
    number: round.number,
    headSha: round.headSha,
    remediationCount: round.findings.filter((finding) => finding.origin === "remediation").length,
    findingCount: round.findings.length,
  }));
  const dominated = [older, newer].every(
    (round) => round.findingCount > 0 && round.remediationCount * 2 > round.findingCount,
  );
  return dominated ? {armed: true, rounds: [older, newer]} : {armed: false};
}

export interface RecordDispositionOptions {
  doc?: string;
  owner?: boolean;
  /** The class name authorizing a waived-by-policy disposition. */
  waivedClass?: string;
  /** The pointer to where the fix lands (tracked-elsewhere only). */
  tracks?: string;
  /** Implementer-confirmed causality, used to resolve a reviewer classification of unknown. */
  causality?: FindingCausality;
  /** Required for delegated-follow-up. */
  urgency?: "normal" | "urgent";
  /** Required for an urgent delegated-follow-up. */
  escalation?: string;
  /** The RESOLVED review classes (loops.json, after per-project merge). Required for
   * waived-by-policy: recording a waiver without the config context fails closed. */
  classes?: ReviewClassConfig[];
}

export function recordDisposition(
  ledger: ReviewLedger,
  findingId: string,
  kind: DispositionKind,
  reason: string,
  options: RecordDispositionOptions = {},
): ReviewLedger {
  if (!reason) throw new Error("disposition reason must not be empty");
  if (options.doc !== undefined && kind !== "accepted-as-limitation") {
    throw new Error("a doc path is only valid on an accepted-as-limitation disposition");
  }
  if (options.waivedClass !== undefined && kind !== "waived-by-policy") {
    throw new Error("a class is only valid on a waived-by-policy disposition");
  }
  let doc: string | undefined;
  if (kind === "accepted-as-limitation") {
    if (!options.doc) {
      throw new Error("accepted-as-limitation requires a doc path naming where the limitation is documented");
    }
    doc = validateEvidencePath(options.doc);
  }
  if (kind === "waived-by-policy" && !options.waivedClass) {
    throw new Error("waived-by-policy requires the authorizing class name");
  }
  if (options.tracks !== undefined && kind !== "tracked-elsewhere" && kind !== "delegated-follow-up") {
    throw new Error("a tracks pointer is only valid on tracked-elsewhere or delegated-follow-up");
  }
  let tracks: string | undefined;
  if (kind === "tracked-elsewhere" || kind === "delegated-follow-up") {
    if (!options.tracks?.trim()) {
      throw new Error(`${kind} requires a tracks pointer naming where the fix lands`);
    }
    tracks = validateTracksPointer(options.tracks);
  }
  if (kind === "delegated-follow-up" && !options.urgency) {
    throw new Error("delegated-follow-up requires normal or urgent urgency");
  }
  if (options.urgency !== undefined && kind !== "delegated-follow-up") {
    throw new Error("urgency is only valid on delegated-follow-up");
  }
  if (options.escalation !== undefined && kind !== "delegated-follow-up") {
    throw new Error("escalation is only valid on delegated-follow-up");
  }
  if (kind === "delegated-follow-up" && options.urgency === "urgent" && !options.escalation?.trim()) {
    throw new Error("urgent delegated-follow-up requires escalation evidence");
  }
  let found = false;
  const rounds = ledger.rounds.map((round) => ({
    ...round,
    findings: round.findings.map((finding) => {
      if (finding.id !== findingId) return finding;
      found = true;
      if (
        options.causality &&
        finding.causality &&
        finding.causality !== "unknown" &&
        options.causality !== finding.causality
      ) {
        throw new Error(
          `${findingId} has known causality ${finding.causality}; it cannot be overridden to ${options.causality}`,
        );
      }
      const causality = options.causality ?? finding.causality;
      if (dispositionRequiresResolvedCausality(kind) && (!causality || causality === "unknown")) {
        throw new Error(`${findingId} must resolve causality before it can be ${kind}`);
      }
      if (kind === "delegated-follow-up" && causality !== "pre-existing") {
        throw new Error(`${findingId} must be pre-existing before it can be delegated to a follow-up`);
      }
      if (kind === "accepted" && causality === "pre-existing") {
        throw new Error(`${findingId} is pre-existing and does not belong to current-workstream remediation`);
      }
      if (
        kind === "tracked-elsewhere" &&
        (causality === "introduced" || causality === "worsened" || causality === "unmet-obligation")
      ) {
        throw new Error(`${findingId} belongs to the current workstream and cannot be tracked elsewhere`);
      }
      if (kind === "tracked-elsewhere" && causality === "unknown") {
        throw new Error(`${findingId} must resolve unknown causality before it can be tracked elsewhere`);
      }
      const next: ReviewDisposition = {
        kind,
        reason,
        ...(doc ? {doc} : {}),
        ...(kind === "waived-by-policy" && options.waivedClass ? {class: options.waivedClass} : {}),
        ...(tracks ? {tracks} : {}),
        ...(causality ? {causality} : {}),
        ...(kind === "delegated-follow-up" && options.urgency ? {urgency: options.urgency} : {}),
        ...(kind === "delegated-follow-up" && options.escalation ? {escalation: options.escalation} : {}),
        ...(options.owner ? {owner: true} : {}),
        decidedAfterRound: ledger.rounds.length,
      };
      if (
        kind === "accepted-as-limitation" &&
        (finding.priority === "P0" || finding.priority === "P1") &&
        !options.owner
      ) {
        throw new Error(
          `${findingId} is ${finding.priority}: accepted-as-limitation requires owner attribution`,
        );
      }
      if (kind === "waived-by-policy" && options.waivedClass) {
        const refusal = waiverRefusalReason(
          {...(finding.file ? {file: finding.file} : {}), priority: finding.priority},
          options.waivedClass,
          options.classes,
        );
        if (refusal) throw new Error(`${findingId} cannot be waived: ${refusal}`);
      }
      if (!finding.disposition) return { ...finding, disposition: next };
      // Two dispositions may be superseded, and both sides always stay in the ledger
      // (hand-editing is forbidden): deferred-to-human parks a finding on the owner,
      // whose eventual decision needs a sanctioned way back in; accepted-as-limitation
      // may be reversed, but only by the owner converting it into a fix commitment,
      // which creates a fresh obligation the retired decision's results cannot satisfy.
      const supersedable =
        finding.disposition.kind === "deferred-to-human" ||
        finding.disposition.carriedFrom !== undefined ||
        (finding.disposition.kind === "accepted-as-limitation" && kind === "accepted" && options.owner === true);
      if (!supersedable) {
        if (finding.disposition.kind === "accepted-as-limitation") {
          throw new Error(
            `${findingId} is accepted-as-limitation - only an owner-attributed accepted disposition may supersede it`,
          );
        }
        throw new Error(`${findingId} already has a disposition`);
      }
      return {
        ...finding,
        history: [...(finding.history ?? []), finding.disposition],
        disposition: next,
      };
    }),
  }));
  if (!found) throw new Error(`finding ${findingId} not found`);
  return { ...ledger, rounds };
}

/** Applies disposition auto-carry to the LATEST round: a finding that exactly repeats
 * (same audit identity, via repeatedFrom) a prior finding whose live decision is
 * terminal and non-remediation gets that decision applied automatically, marked
 * `carriedFrom`. The carried copy creates no new obligation, counts in the terminal
 * predicate as its kind, and may be overridden by any fresh disposition. Carrying only
 * happens when the MOST RECENT prior occurrence's decision is carryable: a repeat of
 * an accepted or deferred finding stays undispositioned and blocks as today. */
export function carryForwardDispositions(ledger: ReviewLedger): ReviewLedger {
  const latest = ledger.rounds.at(-1);
  if (!latest) return ledger;
  const priorFindingsById = new Map<string, LedgerFinding>();
  for (const round of ledger.rounds.slice(0, -1)) {
    for (const finding of round.findings) priorFindingsById.set(finding.id, finding);
  }
  let carriedAny = false;
  const findings = latest.findings.map((finding) => {
    if (finding.disposition || !finding.repeatedFrom?.length) return finding;
    const mostRecentPriorId = finding.repeatedFrom.at(-1) as string;
    const prior = priorFindingsById.get(mostRecentPriorId);
    const decision = prior?.disposition;
    if (!prior || !decision || !carryableDispositionKinds.includes(decision.kind)) return finding;
    const priorCausality = decision.causality ?? prior.causality;
    if (priorCausality !== finding.causality) return finding;
    carriedAny = true;
    return {
      ...finding,
      disposition: {
        ...decision,
        carriedFrom: decision.carriedFrom ?? prior.id,
        decidedAfterRound: ledger.rounds.length,
      },
    };
  });
  if (!carriedAny) return ledger;
  return {
    ...ledger,
    rounds: [...ledger.rounds.slice(0, -1), {...latest, findings}],
  };
}

/** Prompt notes about previously dispositioned findings. Each round runs a fresh
 *  reviewer with no memory, so without these a rejected false positive gets re-raised
 *  every round and a clean confirmation round is unreachable - every disagreement
 *  would dead-end at the round cap. Accepted findings are omitted: their fixes are new
 *  code the next round must genuinely re-review. */
export function priorDispositionNotes(ledger: ReviewLedger): string[] {
  return ledger.rounds.flatMap((round) =>
    round.findings.flatMap((finding) =>
      finding.disposition && finding.disposition.kind !== "accepted"
        ? [`${finding.id} "${finding.title}" - ${finding.disposition.kind}: ${finding.disposition.reason}`]
        : [],
    ),
  );
}

function renderDisposition(disposition: ReviewDisposition): string {
  const attribution = disposition.owner ? " (owner-attributed)" : "";
  const doc = disposition.doc ? ` (documented at: ${disposition.doc})` : "";
  const waivedClass = disposition.class ? ` (class: ${disposition.class})` : "";
  const tracks = disposition.tracks ? ` (tracked at: ${disposition.tracks})` : "";
  const causality = disposition.causality ? ` (causality: ${disposition.causality})` : "";
  const urgency = disposition.urgency ? ` (urgency: ${disposition.urgency})` : "";
  const escalation = disposition.escalation ? ` (escalated at: ${disposition.escalation})` : "";
  return `**${disposition.kind}**${attribution}${waivedClass}${tracks}${causality}${urgency}${escalation} - ${disposition.reason}${doc}`;
}

export interface MaxRoundsAuthorization {
  maxRounds: number;
  authorization: string;
  recordedAt: string;
}

function parseMaxRoundsAuthorizations(value: unknown): MaxRoundsAuthorization[] {
  if (!Array.isArray(value)) throw new Error("review ledger maxRoundsAuthorizations must be an array");
  return value.map((entry: unknown, index): MaxRoundsAuthorization => {
    const where = `review ledger maxRoundsAuthorizations[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error(`${where} must be an object`);
    const input = entry as Record<string, unknown>;
    if (typeof input.maxRounds !== "number" || !Number.isInteger(input.maxRounds) || input.maxRounds < 1) {
      throw new Error(`${where}.maxRounds must be an integer >= 1`);
    }
    if (typeof input.authorization !== "string" || !input.authorization.trim()) {
      throw new Error(`${where}.authorization must be a non-empty string`);
    }
    if (typeof input.recordedAt !== "string" || !Number.isFinite(Date.parse(input.recordedAt))) {
      throw new Error(`${where}.recordedAt must be a timestamp`);
    }
    return {maxRounds: input.maxRounds, authorization: input.authorization, recordedAt: input.recordedAt};
  });
}

/** The round cap in force for a ledger: the configured one, raised by an owner
 * authorization the ledger recorded (`start --max-rounds`, C7). Monotone by
 * construction - a recorded override only ever raises, so a stale record can never
 * lower a cap the configuration since raised, and `status` reads the same cap the
 * round that ran was allowed. */
export function effectiveMaxRounds(ledger: Pick<ReviewLedger, "maxRoundsOverride">, configured: number): number {
  return Math.max(configured, ledger.maxRoundsOverride ?? 0);
}

function renderIdentity(identity: import("../config.ts").ReviewImplementerIdentity): string {
  return (["harness", "model", "effort"] as const)
    .flatMap((field) => identity[field] ? [`${field}=${identity[field]}`] : [])
    .join(", ") || "none supplied";
}

function renderRouting(routing: ReviewRoutingEvidence): string {
  const selection = routing.selection.kind === "alternative"
    ? `alternative ${routing.selection.index}`
    : "default";
  const passes = routing.finalPasses.map((pass) =>
    `${pass.pass}=${switchLabel(pass)}${pass.reviewer}/${pass.model ?? "default"}/${pass.effort ?? "default"}`,
  ).join(", ");
  const shadow = routing.shadowPasses?.map((pass) =>
    `${pass.pass}=${pass.reviewer}/${pass.model ?? "default"}/${pass.effort ?? "default"}`,
  ).join(", ");
  return `${selection}; ${passes}${shadow !== undefined ? `; shadow ${shadow || "none"}` : ""}${routing.retryOf ? `; retry of ${routing.retryOf}` : ""}${routing.legacyInitialization ? "; legacy routing initialization" : ""}`;
}

export function renderReviewLedger(ledger: ReviewLedger): string {
  const lines = [
    "# Local review",
    "",
    ...(ledger.item ? [`- Item: \`${ledger.item}\``] : []),
    ...(ledger.profile ? [`- Profile: \`${ledger.profile}\``] : []),
    ...(ledger.maxRoundsOverride !== undefined ? [`- Max rounds (owner-authorized): ${ledger.maxRoundsOverride}`] : []),
    ...(ledger.maxRoundsAuthorizations ?? []).map((entry) =>
      `- Max rounds authorization (${entry.maxRounds}): ${entry.authorization.replaceAll(/\s+/g, " ")}`),
    `- Branch: \`${ledger.branch}\``,
    `- Base ref: \`${ledger.baseRef}\``,
    `- Base SHA: \`${ledger.baseSha}\``,
    ...(ledger.implementerIdentity
      ? [`- Implementer identity: ${renderIdentity(ledger.implementerIdentity)}`]
      : []),
    // The authority any policy waiver in this ledger is bound to, on the human surface
    // so the owner can see which policy authorized it without reading the JSON.
    ...(ledger.authority
      ? [
          `- Policy authority: \`${ledger.authority.dataRepo}\`` +
            (ledger.authority.project
              ? ` (project \`${ledger.authority.project}\`` +
                (ledger.authority.projectRepo ? ` at \`${ledger.authority.projectRepo}\`)` : ")")
              : " (global block)"),
        ]
      : []),
  ];
  if (ledger.supersessions?.length) {
    lines.push("", "## Base supersessions");
    for (const [supersessionIndex, supersession] of ledger.supersessions.entries()) {
      lines.push(
        "",
        `- Epoch ${supersessionIndex + 1} superseded after round ${supersession.afterRound - (ledger.supersessions[supersessionIndex - 1]?.afterRound ?? 0)}: was \`${supersession.baseSha.slice(0, 12)}\` (${supersession.baseRef}), archived ${supersession.archivedAt}`,
      );
    }
  }
  if (ledger.failures?.length) {
    lines.push("", "## Incomplete attempts");
    const coordinates = failureCoordinates(ledger);
    for (const [failureIndex, failure] of ledger.failures.entries()) {
      const {epoch, logicalRound, attempt} = coordinates[failureIndex];
      lines.push(
        "",
        `- Round ${logicalRound}-${attempt} (epoch ${epoch}), ${failure.attemptedAt}: \`${failure.headSha.slice(0, 12)}\` with \`${failure.model}\`: ${failure.reason}`,
        ...(failure.routing ? [`  - Routing: ${renderRouting(failure.routing)}`] : []),
      );
    }
  }
  for (const [roundIndex, round] of ledger.rounds.entries()) {
    const coordinates = round.epoch && round.logicalRound
      ? {epoch: round.epoch, logicalRound: round.logicalRound}
      : roundCoordinates(ledger, roundIndex + 1);
    lines.push(
      "",
      `## Round ${coordinates.logicalRound} (epoch ${coordinates.epoch}) - \`${round.headSha.slice(0, 12)}\``,
      "",
      `- Head SHA: \`${round.headSha}\``,
      `- Model: \`${round.model}\``,
      `- Reviewed at: ${round.reviewedAt}`,
      ...(round.routing ? [`- Routing: ${renderRouting(round.routing)}`] : []),
      ...(round.stepBack
        ? [`- Step-back note: ${round.stepBack.path} (triggered by rounds ${round.stepBack.triggerRounds.map((sequence) => reviewRoundIdentifier(ledger, sequence)).join(", ")})`]
        : []),
      "",
      round.summary,
    );
    if (round.findings.length === 0) lines.push("", "No findings.");
    for (const finding of round.findings) {
      const location = finding.file ? `\`${finding.file}${finding.line ? `:${finding.line}` : ""}\`` : "Not anchored";
      lines.push(
        "",
        `### ${finding.id} - ${finding.priority}: ${finding.title}`,
        "",
        `- Location: ${location}`,
        `- Confidence: ${finding.confidence}`,
        ...(finding.origin ? [`- Origin: ${finding.origin}`] : []),
        ...(finding.causality ? [`- Causality: ${finding.causality}`] : []),
        ...(finding.passes?.length ? [`- Passes: ${finding.passes.join(", ")}`] : []),
        ...(finding.repeatedFrom?.length ? [`- Repeated from: ${finding.repeatedFrom.join(", ")}`] : []),
        ...(finding.firstSeenRound ? [`- First seen round: ${finding.firstSeenRound}`] : []),
        ...(finding.obligationId
          ? [`- Remediation obligation: ${(finding.obligationIds ?? [finding.obligationId]).join(", ")}`]
          : []),
        `- Evidence: ${finding.evidence}`,
        `- Impact: ${finding.impact}`,
        `- Direction: ${finding.direction}`,
        `- Disposition: ${finding.disposition ? renderDisposition(finding.disposition) : "pending"}`,
        ...(finding.history?.length
          ? [`- Superseded decisions: ${finding.history.map(renderDisposition).join("; ")}`]
          : []),
      );
    }
    if (round.notes?.length) {
      lines.push("", "### Notes (non-blocking)", "");
      for (const note of round.notes) {
        const where = note.file ? ` (${note.file}${note.line !== undefined ? `:${note.line}` : ""})` : "";
        lines.push(
          `- ${note.priority} [${note.pass}] ${note.title}${where}${note.detail ? ` - ${note.detail}` : ""}`,
        );
      }
    }
    if (round.audit) {
      const metrics = round.audit.metrics;
      lines.push(
        "",
        "### Audit evidence",
        "",
        `- Kind: ${round.audit.kind}`,
        ...(round.audit.scope === "remediation-range"
          ? ["- Scope: remediation range only (scoped confirmation); the range outside the fix was not re-reviewed this round"]
          : []),
        ...(round.audit.scope === "full-widened"
          ? ["- Scope: widened back to the full range - the fix delta outgrew the original range or an open obligation is P0, so scoped confirmation did not apply this round"]
          : []),
        `- Passes: ${round.audit.passes.map((pass) => pass.pass).join(", ")}`,
        ...(metrics.elapsedMs !== undefined
          ? [
              `- Elapsed: ${(metrics.elapsedMs / 1000).toFixed(1)}s wall${
                metrics.reviewerMs !== undefined && metrics.reviewerMs !== metrics.elapsedMs
                  ? `, ${(metrics.reviewerMs / 1000).toFixed(1)}s reviewer compute`
                  : ""
              } (${round.audit.passes
                .map((pass) =>
                  pass.elapsedMs !== undefined ? `${pass.pass} ${(pass.elapsedMs / 1000).toFixed(1)}s` : pass.pass,
                )
                .join(", ")})`,
            ]
          : []),
        ...(metrics.tokens
          ? [
              `- Tokens: ${metrics.tokens.total ?? 0} total (input ${metrics.tokens.input ?? 0}, output ${metrics.tokens.output ?? 0})`,
            ]
          : []),
        `- Coverage: complete for ${round.audit.manifest.files.length} reviewable files, ${round.audit.manifest.files.reduce((count, file) => count + file.hunks.length, 0)} hunks, and ${round.audit.manifest.instructionFiles.length} instruction files`,
        ...(round.audit.manifest.instructionFilesUnderRevision?.length
          ? [`- Instruction files under revision (declared change surface): ${round.audit.manifest.instructionFilesUnderRevision.join(", ")}`]
          : []),
        `- Remediation focus: ${round.audit.manifest.remediationFiles?.length ?? 0} files`,
        `- Base-delta focus: ${round.audit.manifest.baseDeltaFiles?.length ?? 0} files`,
        `- Findings by pass: diff=${metrics.findingsByPass.diff}, integration=${metrics.findingsByPass.integration}, adversarial=${metrics.findingsByPass.adversarial}${metrics.findingsByPass.confirmation !== undefined ? `, confirmation=${metrics.findingsByPass.confirmation}` : ""}`,
        `- Findings by priority: P0=${metrics.findingsByPriority.P0}, P1=${metrics.findingsByPriority.P1}, P2=${metrics.findingsByPriority.P2}, P3=${metrics.findingsByPriority.P3}`,
        `- Findings by origin: original=${metrics.findingsByOrigin.original}, remediation=${metrics.findingsByOrigin.remediation}, base-delta=${metrics.findingsByOrigin["base-delta"]}, unknown=${metrics.findingsByOrigin.unknown}`,
        `- Repeated findings: ${metrics.repeatedFindings}`,
        `- Late P0/P1 findings: ${metrics.lateHighPriorityFindings}`,
        `- Unchanged-HEAD drift: ${metrics.unchangedHeadDrift ? "yes" : "no"}`,
        ...(metrics.declineRatio === undefined ? [] : [`- Decline ratio: ${metrics.declineRatio}`]),
        ...(metrics.noteCount === undefined ? [] : [`- Notes (non-blocking): ${metrics.noteCount}`]),
        ...(round.audit.shadow
          ? [
              `- Shadow (non-blocking, --shadow-full): ${round.audit.shadow.findings.length} finding(s) from ${round.audit.shadow.passes.map((pass) => pass.pass).join(", ") || "no completed pass"}${round.audit.shadow.errors?.length ? `; ${round.audit.shadow.errors.length} shadow pass(es) failed` : ""}`,
            ]
          : []),
      );
      if (round.audit.obligations.length === 0) {
        lines.push("- Obligations: none");
      } else {
        for (const obligation of round.audit.obligations) {
          // Label from the persisted type; the status heuristic only covers legacy
          // results recorded before results carried their type.
          const type = obligation.type ?? (obligation.status === "documented" ? "documentation" : "remediation");
          const label = type === "documentation" ? "Documentation obligation" : "Remediation obligation";
          lines.push(`- ${label} ${obligation.findingId}: ${obligation.status} - ${obligation.evidence}`);
        }
      }
    }
  }
  lines.push(...renderTestCapExits(ledger.testCapExits ?? []));
  lines.push(...renderCarryOvers(ledger.carryOvers ?? []));
  return `${lines.join("\n")}\n`;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function isStringArray(input: unknown): input is string[] {
  return Array.isArray(input) && input.every((value) => typeof value === "string");
}

function isReviewPersonaName(input: unknown): input is ReviewPersonaName {
  return input === "diff" || input === "integration" || input === "adversarial" || input === "confirmation";
}

function isReviewPersonaNameArray(input: unknown): input is ReviewPersonaName[] {
  return Array.isArray(input) && input.every(isReviewPersonaName);
}

function isFindingOrigin(input: unknown): input is FindingOrigin {
  return input === "original" || input === "remediation" || input === "base-delta" || input === "unknown";
}

function isReviewFileCoverage(input: unknown): input is {path: string; hunks: string[]} {
  return isRecord(input) && typeof input.path === "string" && isStringArray(input.hunks);
}

function isReviewCoverage(input: unknown): input is ReviewCoverage {
  return (
    isRecord(input) &&
    Array.isArray(input.files) &&
    input.files.every(isReviewFileCoverage) &&
    isStringArray(input.instructionFiles) &&
    isStringArray(input.callsites)
  );
}

/** The persisted governance authorization: it is rendered to the owner as the authority
 * that was suspended for a range, so a list naming a non-instruction file or repeating
 * one is a false record. Each round validates its own fresh declaration; this keeps a
 * hand-edited or truncated ledger from reading as one that was validated. */
function isUnderRevisionSubset(underRevision: unknown, instructionFiles: readonly string[]): boolean {
  if (underRevision === undefined) return true;
  if (!isStringArray(underRevision)) return false;
  return (
    new Set(underRevision).size === underRevision.length &&
    underRevision.every((path) => instructionFiles.includes(path))
  );
}

function isReviewManifest(input: unknown): input is ReviewManifest {
  return (
    isRecord(input) &&
    typeof input.baseSha === "string" &&
    typeof input.headSha === "string" &&
    Array.isArray(input.files) &&
    input.files.every(isReviewFileCoverage) &&
    Array.isArray(input.metadataFiles) &&
    input.metadataFiles.every(isReviewFileCoverage) &&
    (input.metadataPaths === undefined || isStringArray(input.metadataPaths)) &&
    (input.remediationFiles === undefined ||
      (Array.isArray(input.remediationFiles) && input.remediationFiles.every(isReviewFileCoverage))) &&
    (input.baseDeltaFiles === undefined ||
      (Array.isArray(input.baseDeltaFiles) && input.baseDeltaFiles.every(isReviewFileCoverage))) &&
    isStringArray(input.instructionFiles) &&
    isUnderRevisionSubset(input.instructionFilesUnderRevision, input.instructionFiles) &&
    Array.isArray(input.contextReferences) &&
    input.contextReferences.every(
      (reference) =>
        isRecord(reference) &&
        typeof reference.label === "string" &&
        typeof reference.path === "string" &&
        typeof reference.digest === "string",
    ) &&
    isStringArray(input.patchIds)
  );
}

function isReviewObligationResult(input: unknown): input is ReviewObligationResult {
  return (
    isRecord(input) &&
    typeof input.findingId === "string" &&
    (input.status === "fixed" ||
      input.status === "documented" ||
      input.status === "incomplete" ||
      input.status === "regressed") &&
    typeof input.evidence === "string" &&
    (input.type === undefined || input.type === "remediation" || input.type === "documentation") &&
    // A terminal status belongs to exactly one obligation type; a contradictory stamp
    // is malformation, not data. `documented` post-dates the legacy era entirely, so
    // it must always carry its type.
    !(input.status === "fixed" && input.type === "documentation") &&
    !(input.status === "documented" && input.type !== "documentation")
  );
}

function isNumericRecord(input: unknown, keys: string[]): boolean {
  return isRecord(input) && keys.every((key) => typeof input[key] === "number");
}

function isReviewRoundNotes(input: unknown): input is CombinedAuditNote[] {
  return (
    Array.isArray(input) &&
    input.every(
      (note) =>
        isRecord(note) &&
        isReviewPersonaName(note.pass) &&
        (note.priority === "P2" || note.priority === "P3") &&
        typeof note.title === "string" &&
        note.title.length > 0 &&
        (note.file === undefined || typeof note.file === "string") &&
        (note.line === undefined || typeof note.line === "number") &&
        (note.detail === undefined || typeof note.detail === "string"),
    )
  );
}

function isReviewPassTokens(input: unknown): input is ReviewPassTokens {
  return (
    isRecord(input) &&
    (input.input === undefined || typeof input.input === "number") &&
    (input.output === undefined || typeof input.output === "number") &&
    (input.total === undefined || typeof input.total === "number")
  );
}

function isReviewMetrics(input: unknown): input is ReviewMetrics {
  return (
    isRecord(input) &&
    isNumericRecord(input.findingsByPass, ["diff", "integration", "adversarial"]) &&
    (isRecord(input.findingsByPass) &&
      ((input.findingsByPass as Record<string, unknown>).confirmation === undefined ||
        typeof (input.findingsByPass as Record<string, unknown>).confirmation === "number")) &&
    isNumericRecord(input.findingsByPriority, ["P0", "P1", "P2", "P3"]) &&
    isNumericRecord(input.findingsByOrigin, ["original", "remediation", "base-delta", "unknown"]) &&
    typeof input.repeatedFindings === "number" &&
    typeof input.lateHighPriorityFindings === "number" &&
    typeof input.unchangedHeadDrift === "boolean" &&
    (input.declineRatio === undefined || typeof input.declineRatio === "number") &&
    (input.elapsedMs === undefined || typeof input.elapsedMs === "number") &&
    (input.reviewerMs === undefined || typeof input.reviewerMs === "number") &&
    (input.tokens === undefined || isReviewPassTokens(input.tokens)) &&
    (input.shadowElapsedMs === undefined || typeof input.shadowElapsedMs === "number") &&
    (input.shadowReviewerMs === undefined || typeof input.shadowReviewerMs === "number") &&
    (input.shadowTokens === undefined || isReviewPassTokens(input.shadowTokens))
  );
}

function isReviewRoundPolicy(input: unknown): input is ReviewRoundPolicy {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const policy = input as Record<string, unknown>;
  return (
    (policy.maxRounds === undefined || (typeof policy.maxRounds === "number" && Number.isInteger(policy.maxRounds))) &&
    (policy.severityFloor === undefined ||
      policy.severityFloor === "round-2-plus" ||
      policy.severityFloor === "all-rounds") &&
    (policy.terminalRejection === undefined || typeof policy.terminalRejection === "boolean") &&
    (policy.capExit === undefined || typeof policy.capExit === "boolean") &&
    (policy.testBackedCapExit === undefined || typeof policy.testBackedCapExit === "boolean") &&
    (policy.confirmation === undefined || policy.confirmation === "full" || policy.confirmation === "scoped")
  );
}

function isReviewRoundAuditPassArray(input: unknown): input is ReviewRoundAuditPass[] {
  return (
    Array.isArray(input) &&
    input.every(
      (pass) =>
        isRecord(pass) &&
        isReviewPersonaName(pass.pass) &&
        typeof pass.summary === "string" &&
        isReviewCoverage(pass.coverage) &&
        (pass.elapsedMs === undefined || typeof pass.elapsedMs === "number") &&
        (pass.tokens === undefined || isReviewPassTokens(pass.tokens)) &&
        (pass.product === undefined || (Array.isArray(pass.product) && pass.product.every(page =>
          isRecord(page) && (page.root === "project" || page.root === "data") &&
          typeof page.path === "string" && typeof page.revision === "string" &&
          typeof page.digest === "string" && /^[a-f0-9]{64}$/.test(page.digest) &&
          isStringArray(page.roles) && page.roles.every(role => role === "Value proposition" || role === "Capability")
        ))) &&
        (pass.model === undefined || typeof pass.model === "string") &&
        (pass.effort === undefined || typeof pass.effort === "string"),
    )
  );
}

function isReviewRoundAudit(input: unknown): input is ReviewRoundAudit {
  return (
    isRecord(input) &&
    (input.kind === "full" || input.kind === "remediation" || input.kind === "base-delta") &&
    (input.scope === undefined || input.scope === "remediation-range" || input.scope === "full-widened") &&
    isReviewManifest(input.manifest) &&
    isReviewRoundAuditPassArray(input.passes) &&
    Array.isArray(input.obligations) &&
    input.obligations.every(isReviewObligationResult) &&
    isReviewMetrics(input.metrics) &&
    (input.policy === undefined || isReviewRoundPolicy(input.policy)) &&
    (input.shadow === undefined ||
      (isRecord(input.shadow) &&
        isReviewRoundAuditPassArray(input.shadow.passes) &&
        Array.isArray(input.shadow.findings) &&
        input.shadow.findings.every(isRecord) &&
        (input.shadow.errors === undefined || isStringArray(input.shadow.errors))))
  );
}

function requiredString(record: Record<string, unknown>, key: string, path: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${path}.${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(record: Record<string, unknown>, key: string, path: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${path}.${key} must be a non-empty string when present`);
  }
  return value;
}

function parseFinding(input: unknown, index: number): Finding {
  const path = `findings[${index}]`;
  if (!isRecord(input)) throw new Error(`${path} must be an object`);

  const priority = input.priority;
  if (!isPriority(priority)) throw new Error(`${path}.priority must be one of "P0", "P1", "P2", "P3"`);
  const confidence = input.confidence;
  if (!isConfidence(confidence)) throw new Error(`${path}.confidence must be one of "high", "medium", "low"`);
  const line = input.line;
  if (line !== undefined && line !== null && (!Number.isInteger(line) || typeof line !== "number" || line < 1)) {
    throw new Error(`${path}.line must be a positive integer when present`);
  }
  const file = optionalString(input, "file", path);

  return {
    priority,
    title: requiredString(input, "title", path),
    ...(file ? { file } : {}),
    ...(typeof line === "number" ? { line } : {}),
    evidence: requiredString(input, "evidence", path),
    impact: requiredString(input, "impact", path),
    direction: requiredString(input, "direction", path),
    confidence,
  };
}

export function parseReview(input: unknown): Review {
  if (!isRecord(input)) throw new Error("review result must be an object");
  if (!Array.isArray(input.findings)) throw new Error("review result findings must be an array");
  return {
    summary: requiredString(input, "summary", "review result"),
    findings: input.findings.map(parseFinding),
  };
}

// `rounds` is a single item+patch-series ledger (a changed patch series starts fresh;
// a patch-equivalent rebase retains it), so `limit` bounds one unit of work - not a branch's lifetime. It
// breaks the accept-fix-reintroduce loop where each round's fix spawns the next round's
// finding; it is not a budget across the several units a long-lived branch may carry.
export function reviewCanContinue(
  rounds: RoundState[],
  limit = DEFAULT_REVIEW_MAX_ROUNDS,
  currentHeadSha?: string,
  obligations: ReviewObligation[] = [],
): { allowed: boolean; reason?: string } {
  for (const round of rounds) {
    for (const finding of round.findings) {
      if (!finding.disposition) return { allowed: false, reason: `${finding.id} has no disposition` };
    }
  }
  if (rounds.length >= limit) return { allowed: false, reason: `review round limit of ${limit} reached` };
  const latestRound = rounds.at(-1);
  // A clean latest round is terminal only when nothing is owed: an open obligation -
  // e.g. the fresh remediation obligation an owner reversal creates after a clean
  // confirmation round - still needs a round to classify it.
  if (latestRound && latestRound.findings.length === 0 && obligations.length === 0) {
    return { allowed: false, reason: "latest review round has no actionable findings" };
  }
  if (latestRound?.findings.some((finding) => finding.disposition === "deferred-to-human")) {
    return { allowed: false, reason: "latest review round has a finding deferred to the owner" };
  }
  // Accepting a finding is a commitment to fix it. Re-running at the same HEAD would
  // let a clean round certify the branch with the accepted defect still in the tree
  // (a fresh reviewer isn't guaranteed to re-find it) - the fix must be committed
  // first. Open remediation obligations extend the same rule to decisions recorded in
  // earlier rounds (an owner reversal); documentation obligations are exempt because
  // verifying an already-committed doc needs no new commit.
  if (
    currentHeadSha &&
    latestRound?.headSha === currentHeadSha &&
    (latestRound.findings.some((finding) => finding.disposition === "accepted") ||
      obligations.some((obligation) => obligation.type === "remediation"))
  ) {
    return {
      allowed: false,
      reason: "latest round has accepted findings - implement and commit them before the next round",
    };
  }
  return { allowed: true };
}
