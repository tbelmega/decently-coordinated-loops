import { describe, expect, test } from "bun:test";
import {
  addReviewRound,
  carryForwardDispositions,
  createReviewLedger,
  liveRounds,
  openObligations,
  parseReview,
  parseReviewLedger,
  priorDispositionNotes,
  recordDisposition,
  recordReviewFailure,
  remediationChurnTripwire,
  renderReviewLedger,
  reviewCanContinue,
  effectiveMaxRounds,
  supersedeLedgerBase,
  validateEvidencePath,
  type Review,
} from "./review-ledger.ts";
import type {Finding, ReviewLedger, ReviewRoundAudit} from "./review-ledger.ts";
import type {ReviewObligationResult} from "./review-audit.ts";

const finding = {
  priority: "P1" as const,
  title: "off-by-one",
  file: "src/x.ts",
  line: 12,
  evidence: "loop uses <=",
  impact: "reads past the end",
  direction: "use <",
  confidence: "high" as const,
  causality: "introduced" as const,
};

const review: Review = { summary: "one issue", findings: [finding] };

describe("parseReview", () => {
  test("accepts a well-formed review and a null-anchored finding", () => {
    const parsed = parseReview({
      summary: "ok",
      findings: [{ ...finding, file: null, line: null }],
    });
    expect(parsed.findings[0].file).toBeUndefined();
    expect(parsed.findings[0].line).toBeUndefined();
  });

  test("rejects a bad priority and a missing required field", () => {
    expect(() => parseReview({ summary: "x", findings: [{ ...finding, priority: "P9" }] })).toThrow(/priority/);
    const { evidence, ...withoutEvidence } = finding;
    expect(() => parseReview({ summary: "x", findings: [withoutEvidence] })).toThrow(/evidence/);
  });
});

describe("addReviewRound", () => {
  test("assigns epoch-qualified per-round finding ids", () => {
    let ledger = createReviewLedger({ branch: "feature", baseRef: "master", baseSha: "b0" });
    ledger = addReviewRound(ledger, { headSha: "h1", model: "m", reviewedAt: "t1", review });
    ledger = addReviewRound(ledger, { headSha: "h2", model: "m", reviewedAt: "t2", review });
    expect(ledger.rounds[0].findings[0].id).toBe("E1-R1-F1");
    expect(ledger.rounds[1].findings[0].id).toBe("E1-R2-F1");
  });

  test("records explicit epoch and logical-round identities", () => {
    let ledger = createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"});
    ledger = addReviewRound(ledger, {headSha: "h1", model: "m", reviewedAt: "t1", review});
    expect(ledger.rounds[0]).toMatchObject({epoch: 1, logicalRound: 1});
    expect(ledger.rounds[0].findings[0].id).toBe("E1-R1-F1");

    ledger = supersedeLedgerBase(ledger, {
      baseRef: "master",
      baseSha: "b1",
      archivedAt: "t2",
    });
    ledger = addReviewRound(ledger, {headSha: "h2", model: "m", reviewedAt: "t3", review});
    expect(ledger.rounds[1]).toMatchObject({epoch: 2, logicalRound: 1});
    expect(ledger.rounds[1].findings[0].id).toBe("E2-R1-F1");
  });

  test("labels failed attempts against the pending logical round without consuming it", () => {
    let ledger = createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"});
    ledger = recordReviewFailure(ledger, {headSha: "h1", model: "m", attemptedAt: "t1", reason: "timeout"});
    ledger = recordReviewFailure(ledger, {headSha: "h1", model: "m", attemptedAt: "t2", reason: "invalid"});
    expect(ledger.failures).toMatchObject([
      {epoch: 1, logicalRound: 1, attempt: "a"},
      {epoch: 1, logicalRound: 1, attempt: "b"},
    ]);
    ledger = addReviewRound(ledger, {headSha: "h1", model: "m", reviewedAt: "t3", review});
    expect(ledger.rounds[0]).toMatchObject({epoch: 1, logicalRound: 1});
  });

  test("continues suffix allocation after legacy failed attempts", () => {
    const legacy = {
      ...createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"}),
      failures: [
        {headSha: "h1", model: "m", attemptedAt: "t1", reason: "timeout"},
        {headSha: "h1", model: "m", attemptedAt: "t2", reason: "invalid"},
      ],
    };
    const ledger = recordReviewFailure(legacy, {
      headSha: "h1",
      model: "m",
      attemptedAt: "t3",
      reason: "truncated",
    });
    expect(ledger.failures?.at(-1)).toMatchObject({epoch: 1, logicalRound: 1, attempt: "c"});
    const rendered = renderReviewLedger(ledger);
    expect(rendered).toContain("Round 1-a (epoch 1)");
    expect(rendered).toContain("Round 1-b (epoch 1)");
    expect(rendered).toContain("Round 1-c (epoch 1)");
  });

  test("assigns a legacy same-HEAD failure after a completed round to the pending round", () => {
    let legacy: ReviewLedger = addReviewRound(
      createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"}),
      {headSha: "h1", model: "m", reviewedAt: "2026-08-23T10:00:00Z", review},
    );
    legacy = {
      ...legacy,
      failures: [{
        headSha: "h1",
        model: "m",
        attemptedAt: "2026-08-23T11:00:00Z",
        reason: "timeout",
      }],
    };

    const ledger = recordReviewFailure(legacy, {
      headSha: "h1",
      model: "m",
      attemptedAt: "2026-08-23T12:00:00Z",
      reason: "invalid",
    });

    expect(ledger.failures?.at(-1)).toMatchObject({epoch: 1, logicalRound: 2, attempt: "b"});
    const rendered = renderReviewLedger(ledger);
    expect(rendered).toContain("Round 2-a (epoch 1), 2026-08-23T11:00:00Z");
    expect(rendered).toContain("Round 2-b (epoch 1), 2026-08-23T12:00:00Z");
  });

  test("keeps legacy failed attempts in their historical epoch after supersession", () => {
    let ledger: ReviewLedger = {
      ...createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"}),
      failures: [{
        headSha: "old-head",
        model: "m",
        attemptedAt: "2026-08-23T10:00:00Z",
        reason: "timeout",
      }],
    };
    ledger = supersedeLedgerBase(ledger, {
      baseRef: "master",
      baseSha: "b1",
      archivedAt: "2026-08-23T11:00:00Z",
    });
    ledger = recordReviewFailure(ledger, {
      headSha: "new-head",
      model: "m",
      attemptedAt: "2026-08-23T12:00:00Z",
      reason: "invalid",
    });
    expect(ledger.failures?.at(-1)).toMatchObject({epoch: 2, logicalRound: 1, attempt: "a"});
    const rendered = renderReviewLedger(ledger);
    expect(rendered).toContain("Round 1-a (epoch 1), 2026-08-23T10:00:00Z");
    expect(rendered).toContain("Round 1-a (epoch 2), 2026-08-23T12:00:00Z");
  });

  test("fails closed on malformed persisted attempt coordinates", () => {
    const ledger = recordReviewFailure(
      createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"}),
      {headSha: "h1", model: "m", attemptedAt: "t1", reason: "timeout"},
    );
    const missingCoordinate = JSON.parse(JSON.stringify(ledger));
    delete missingCoordinate.failures[0].epoch;
    expect(() => parseReviewLedger(missingCoordinate)).toThrow(/epoch.*logicalRound.*attempt/);

    const invalidAttempt = JSON.parse(JSON.stringify(ledger));
    invalidAttempt.failures[0].attempt = "1";
    expect(() => parseReviewLedger(invalidAttempt)).toThrow(/attempt/);
  });

  test("fails closed on persisted attempt coordinates that contradict ledger history", () => {
    let ledger = recordReviewFailure(
      createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"}),
      {headSha: "h1", model: "m", attemptedAt: "2026-08-23T10:00:00Z", reason: "timeout"},
    );
    ledger = recordReviewFailure(ledger, {
      headSha: "h1",
      model: "m",
      attemptedAt: "2026-08-23T11:00:00Z",
      reason: "invalid",
    });

    for (const contradictory of [
      {epoch: 99},
      {logicalRound: 99},
      {attempt: "z"},
    ]) {
      const persisted = JSON.parse(JSON.stringify(ledger));
      Object.assign(persisted.failures[1], contradictory);
      expect(() => parseReviewLedger(persisted)).toThrow(/coordinates.*ledger history/);
    }
  });

  test("reads a ledger with many failed attempts without exponential work", () => {
    let ledger = createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"});
    for (let minute = 0; minute < 32; minute += 1) {
      ledger = recordReviewFailure(ledger, {
        headSha: "h1",
        model: "m",
        attemptedAt: `2026-08-23T10:${String(minute).padStart(2, "0")}:00Z`,
        reason: "timeout",
      });
    }
    const persisted = JSON.parse(JSON.stringify(ledger));
    const startedAt = performance.now();
    const parsed = parseReviewLedger(persisted);
    const elapsed = performance.now() - startedAt;
    expect(parsed.failures?.at(-1)).toMatchObject({epoch: 1, logicalRound: 1, attempt: "af"});
    expect(elapsed).toBeLessThan(1000);
  });

  test("fails closed on decreasing persisted supersession boundaries", () => {
    let ledger = addReviewRound(
      createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"}),
      {headSha: "h1", model: "m", reviewedAt: "2026-08-23T10:00:00Z", review},
    );
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "2026-08-23T11:00:00Z",
      review,
    });
    const persisted = JSON.parse(JSON.stringify(ledger));
    persisted.supersessions = [
      {afterRound: 2, baseRef: "master", baseSha: "b0", archivedAt: "2026-08-23T12:00:00Z"},
      {afterRound: 1, baseRef: "master", baseSha: "b1", archivedAt: "2026-08-23T13:00:00Z"},
    ];

    expect(() => parseReviewLedger(persisted)).toThrow(/supersession boundaries.*nondecreasing/);
  });

  test("keeps a pre-causal terminal disposition readable while causal ledgers stay strict", () => {
    const current = recordDisposition(
      addReviewRound(createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"}), {
        headSha: "head",
        model: "model",
        reviewedAt: "time",
        review,
      }),
      "E1-R1-F1",
      "accepted",
      "Fix here",
    );
    const legacy = JSON.parse(JSON.stringify(current));
    delete legacy.causalScopeVersion;
    delete legacy.rounds[0].findings[0].causality;
    delete legacy.rounds[0].findings[0].disposition.causality;
    expect(parseReviewLedger(legacy).rounds[0].findings[0].disposition?.kind).toBe("accepted");

    const malformedCurrent = JSON.parse(JSON.stringify(current));
    delete malformedCurrent.rounds[0].findings[0].causality;
    delete malformedCurrent.rounds[0].findings[0].disposition.causality;
    expect(() => parseReviewLedger(malformedCurrent)).toThrow(/resolve causality/);
  });

  test("survives a ledger round-trip with every obligation a finding answered", () => {
    // A finding may answer several duplicate obligations at once. If the decoder drops the
    // set, the very next disposition or start rewrites the ledger with only the primary,
    // so the audit record silently stops saying which siblings were kept actionable.
    const ledger = addReviewRound(
      createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0"}),
      {
        headSha: "h1",
        model: "m",
        reviewedAt: "t1",
        review: {
          summary: "one root cause, three obligations",
          findings: [{
            priority: "P1",
            title: "The shared root cause is still open",
            evidence: "unchanged",
            impact: "lost update",
            direction: "make the write conditional",
            confidence: "high",
            origin: "remediation",
            obligationId: "E1-R1-F1",
            obligationIds: ["E1-R1-F1", "E1-R1-F2", "E1-R1-F3"],
          }],
        },
      },
    );
    const parsed = parseReviewLedger(JSON.parse(JSON.stringify(ledger)));
    expect(parsed.rounds[0].findings[0].obligationIds).toEqual(["E1-R1-F1", "E1-R1-F2", "E1-R1-F3"]);
    expect(renderReviewLedger(parsed)).toContain("E1-R1-F1, E1-R1-F2, E1-R1-F3");
  });

  test("persists structured audit evidence while legacy rounds remain readable", () => {
    const audit: ReviewRoundAudit = {
      kind: "full",
      manifest: {
        baseSha: "b0",
        headSha: "h1",
        files: [{path: "src/x.ts", hunks: ["-1,1 +1,2"]}],
        metadataFiles: [],
        metadataPaths: [],
        remediationFiles: [],
        baseDeltaFiles: [],
        instructionFiles: ["AGENTS.md"],
        contextReferences: [],
        patchIds: ["patch"],
      },
      passes: [{
        pass: "diff",
        summary: "covered",
        coverage: {
          files: [{path: "src/x.ts", hunks: ["-1,1 +1,2"]}],
          instructionFiles: ["AGENTS.md"],
          callsites: [],
        },
      }],
      obligations: [],
      metrics: {
        findingsByPass: {diff: 1, integration: 0, adversarial: 0},
        findingsByPriority: {P0: 0, P1: 1, P2: 0, P3: 0},
        findingsByOrigin: {original: 1, remediation: 0, "base-delta": 0, unknown: 0},
        repeatedFindings: 0,
        lateHighPriorityFindings: 0,
        unchangedHeadDrift: false,
      },
    };
    const ledger = addReviewRound(
      createReviewLedger({branch: "feature", baseRef: "master", baseSha: "b0", patchIds: ["patch"]}),
      {headSha: "h1", model: "m", reviewedAt: "t1", review, audit},
    );
    const parsed = parseReviewLedger(JSON.parse(JSON.stringify(ledger)));
    expect(parsed.patchIds).toEqual(["patch"]);
    expect(parsed.rounds[0].audit).toEqual(audit);

    const legacy = parseReviewLedger({
      version: 1,
      branch: "legacy",
      baseRef: "master",
      baseSha: "base",
      rounds: [],
    });
    expect(legacy.patchIds).toBeUndefined();

    const earlyAudit = JSON.parse(JSON.stringify(ledger));
    delete earlyAudit.rounds[0].audit.manifest.metadataPaths;
    delete earlyAudit.rounds[0].audit.manifest.remediationFiles;
    delete earlyAudit.rounds[0].audit.manifest.baseDeltaFiles;
    expect(parseReviewLedger(earlyAudit).rounds[0].audit).toBeDefined();
  });
});

describe("recordDisposition", () => {
  const seed = addReviewRound(createReviewLedger({ branch: "f", baseRef: "master", baseSha: "b" }), {
    headSha: "h",
    model: "m",
    reviewedAt: "t",
    review,
  });

  test("records a disposition, then rejects a duplicate and an unknown id", () => {
    const disposed = recordDisposition(seed, "E1-R1-F1", "accepted", "will fix");
    expect(disposed.rounds[0].findings[0].disposition).toEqual({
      kind: "accepted",
      reason: "will fix",
      causality: "introduced",
      decidedAfterRound: 1,
    });
    expect(() => recordDisposition(disposed, "E1-R1-F1", "rejected", "no")).toThrow(/already has a disposition/);
    expect(() => recordDisposition(seed, "R9-F9", "accepted", "x")).toThrow(/not found/);
  });

  test("rejects an empty reason", () => {
    expect(() => recordDisposition(seed, "E1-R1-F1", "accepted", "")).toThrow(/reason/);
  });

  test("allows superseding only a deferred-to-human disposition", () => {
    const deferred = recordDisposition(seed, "E1-R1-F1", "deferred-to-human", "owner call needed");
    const resolved = recordDisposition(deferred, "E1-R1-F1", "rejected", "owner: not reproducible");
    expect(resolved.rounds[0].findings[0].disposition).toEqual({
      kind: "rejected",
      reason: "owner: not reproducible",
      causality: "introduced",
      decidedAfterRound: 1,
    });
    expect(() => recordDisposition(resolved, "E1-R1-F1", "accepted", "changed my mind")).toThrow(
      /already has a disposition/,
    );
  });
});

describe("priorDispositionNotes", () => {
  test("lists rejected and deferred findings but omits accepted and pending ones", () => {
    const secondFinding = { ...finding, title: "unused import" };
    const thirdFinding = { ...finding, title: "flaky retry" };
    let ledger = addReviewRound(createReviewLedger({ branch: "f", baseRef: "master", baseSha: "b" }), {
      headSha: "h",
      model: "m",
      reviewedAt: "t",
      review: { summary: "three issues", findings: [finding, secondFinding, thirdFinding] },
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "rejected", "not reproducible");
    ledger = recordDisposition(ledger, "E1-R1-F2", "accepted", "will fix");
    ledger = recordDisposition(ledger, "E1-R1-F3", "deferred-to-human", "owner call");

    expect(priorDispositionNotes(ledger)).toEqual([
      'E1-R1-F1 "off-by-one" - rejected: not reproducible',
      'E1-R1-F3 "flaky retry" - deferred-to-human: owner call',
    ]);
  });
});

describe("openObligations - accepted findings", () => {
  test("retains accepted finding intent until a later audit verifies it fixed", () => {
    let ledger = addReviewRound(createReviewLedger({branch: "f", baseRef: "master", baseSha: "b"}), {
      headSha: "h1",
      model: "m",
      reviewedAt: "t1",
      review,
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "replace the boundary check");
    expect(openObligations(ledger)).toEqual([{
      findingId: "E1-R1-F1",
      type: "remediation",
      priority: "P1",
      title: "off-by-one",
      evidence: "loop uses <=",
      direction: "use <",
      dispositionReason: "replace the boundary check",
    }]);

    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "fixed", findings: []},
      audit: {
        kind: "remediation",
        manifest: {
          baseSha: "b",
          headSha: "h2",
          files: [{path: "src/x.ts", hunks: []}],
          metadataFiles: [],
          metadataPaths: [],
          remediationFiles: [],
          baseDeltaFiles: [],
          instructionFiles: [],
          contextReferences: [],
          patchIds: [],
        },
        passes: [],
        obligations: [{findingId: "E1-R1-F1", status: "fixed", evidence: "strict comparison"}],
        metrics: {
          findingsByPass: {diff: 0, integration: 0, adversarial: 0},
          findingsByPriority: {P0: 0, P1: 0, P2: 0, P3: 0},
          findingsByOrigin: {original: 0, remediation: 0, "base-delta": 0, unknown: 0},
          repeatedFindings: 0,
          lateHighPriorityFindings: 0,
          unchangedHeadDrift: false,
        },
      },
    });
    expect(openObligations(ledger)).toEqual([]);
  });
});

describe("reviewCanContinue", () => {
  test("blocks while any finding is undisposed", () => {
    expect(reviewCanContinue([{ findings: [{ id: "E1-R1-F1" }] }]).allowed).toBe(false);
  });

  test("stops at the round-cap", () => {
    const rounds = [1, 2, 3].map(() => ({ findings: [{ id: "x", disposition: "accepted" as const }] }));
    expect(reviewCanContinue(rounds).reason).toMatch(/round limit/);
  });

  test("stops when the latest round found nothing", () => {
    expect(reviewCanContinue([{ findings: [] }]).reason).toMatch(/no actionable findings/);
  });

  test("allows a clean confirmation round after all findings are rejected", () => {
    const rounds = [{ findings: [{ id: "E1-R1-F1", disposition: "rejected" as const }] }];
    expect(reviewCanContinue(rounds).allowed).toBe(true);
  });

  test("stops when a finding is deferred to the owner", () => {
    const rounds = [{ findings: [{ id: "E1-R1-F1", disposition: "deferred-to-human" as const }] }];
    expect(reviewCanContinue(rounds).reason).toMatch(/deferred/);
  });

  test("refuses another round at an unchanged HEAD after an accepted finding", () => {
    const rounds = [{ headSha: "same", findings: [{ id: "E1-R1-F1", disposition: "accepted" as const }] }];
    expect(reviewCanContinue(rounds, 3, "same").reason).toMatch(/implement and commit/);
    expect(reviewCanContinue(rounds, 3, "fixed").allowed).toBe(true);
  });

  test("allows another round when the latest has an accepted finding to act on", () => {
    const rounds = [{ findings: [{ id: "E1-R1-F1", disposition: "accepted" as const }] }];
    expect(reviewCanContinue(rounds).allowed).toBe(true);
  });

  function obligationOf(type: "remediation" | "documentation") {
    return {
      findingId: "E1-R1-F1#2",
      type,
      priority: "P1" as const,
      title: "off-by-one",
      evidence: "loop uses <=",
      direction: "use <",
      dispositionReason: "owner ruled: fix it",
    };
  }

  test("allows continuation after a clean round while an obligation is still open", () => {
    // The owner reversal of a limitation reopens work after a clean confirmation round:
    // without the obligation the clean round would dead-end the ledger.
    const rounds = [
      { headSha: "h1", findings: [{ id: "E1-R1-F1", disposition: "accepted-as-limitation" as const }] },
      { headSha: "h2", findings: [] },
    ];
    expect(reviewCanContinue(rounds, 5, "h3", [obligationOf("remediation")]).allowed).toBe(true);
    expect(reviewCanContinue(rounds, 5, "h3").reason).toMatch(/no actionable findings/);
  });

  test("refuses an unchanged HEAD while a remediation obligation is open, but not a documentation one", () => {
    const rounds = [
      { headSha: "h1", findings: [{ id: "E1-R1-F1", disposition: "accepted-as-limitation" as const }] },
      { headSha: "h2", findings: [] },
    ];
    expect(reviewCanContinue(rounds, 5, "h2", [obligationOf("remediation")]).reason).toMatch(
      /implement and commit/,
    );
    expect(reviewCanContinue(rounds, 5, "h2", [obligationOf("documentation")]).allowed).toBe(true);
  });
});

const p2Finding = { ...finding, priority: "P2" as const };

/** Minimal audit block carrying only what obligation-closure semantics read. */
function auditWith(obligations: ReviewObligationResult[]): ReviewRoundAudit {
  return {
    kind: "remediation",
    manifest: {
      baseSha: "b",
      headSha: "h",
      files: [],
      metadataFiles: [],
      metadataPaths: [],
      remediationFiles: [],
      baseDeltaFiles: [],
      instructionFiles: [],
      contextReferences: [],
      patchIds: [],
    },
    passes: [],
    obligations,
    metrics: {
      findingsByPass: {diff: 0, integration: 0, adversarial: 0},
      findingsByPriority: {P0: 0, P1: 0, P2: 0, P3: 0},
      findingsByOrigin: {original: 0, remediation: 0, "base-delta": 0, unknown: 0},
      repeatedFindings: 0,
      lateHighPriorityFindings: 0,
      unchangedHeadDrift: false,
    },
  };
}

function seededLedger(seedFinding: Finding): ReviewLedger {
  return addReviewRound(createReviewLedger({ branch: "f", baseRef: "master", baseSha: "b" }), {
    headSha: "h1",
    model: "m",
    reviewedAt: "t1",
    review: { summary: "one issue", findings: [seedFinding] },
  });
}

describe("validateEvidencePath", () => {
  test("normalizes a repo-relative path and strips a leading ./", () => {
    expect(validateEvidencePath("docs/limits.md")).toBe("docs/limits.md");
    expect(validateEvidencePath("./docs/limits.md")).toBe("docs/limits.md");
  });

  test("rejects absolute, traversal, and empty forms", () => {
    expect(() => validateEvidencePath("/etc/passwd")).toThrow(/repository-relative/);
    expect(() => validateEvidencePath("../outside.md")).toThrow(/repository-relative/);
    expect(() => validateEvidencePath("docs/../../outside.md")).toThrow(/repository-relative/);
    expect(() => validateEvidencePath("")).toThrow(/repository-relative/);
  });
});

describe("recordDisposition - accepted-as-limitation", () => {
  test("requires a documentation path", () => {
    expect(() =>
      recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted-as-limitation", "cost exceeds bar"),
    ).toThrow(/doc/);
  });

  test("records the doc path and rejects a doc path on any other kind", () => {
    const disposed = recordDisposition(
      seededLedger(p2Finding),
      "E1-R1-F1",
      "accepted-as-limitation",
      "cost exceeds the documented bar",
      {doc: "./docs/limits.md"},
    );
    expect(disposed.rounds[0].findings[0].disposition).toEqual({
      kind: "accepted-as-limitation",
      reason: "cost exceeds the documented bar",
      doc: "docs/limits.md",
      causality: "introduced",
      decidedAfterRound: 1,
    });
    expect(() =>
      recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted", "will fix", {doc: "docs/limits.md"}),
    ).toThrow(/doc/);
  });

  test("refuses a P0/P1 finding without owner attribution and accepts with it", () => {
    expect(() =>
      recordDisposition(seededLedger(finding), "E1-R1-F1", "accepted-as-limitation", "too costly", {
        doc: "docs/limits.md",
      }),
    ).toThrow(/owner/);
    const disposed = recordDisposition(
      seededLedger(finding),
      "E1-R1-F1",
      "accepted-as-limitation",
      "owner ruled 2026-08-14: below the assurance bar",
      {doc: "docs/limits.md", owner: true},
    );
    expect(disposed.rounds[0].findings[0].disposition?.owner).toBe(true);
  });

  test("is superseded only by an owner-attributed accepted decision, preserving both", () => {
    const limited = recordDisposition(
      seededLedger(p2Finding),
      "E1-R1-F1",
      "accepted-as-limitation",
      "cost exceeds bar",
      {doc: "docs/limits.md"},
    );
    expect(() => recordDisposition(limited, "E1-R1-F1", "accepted", "changed my mind")).toThrow(/owner/);
    expect(() => recordDisposition(limited, "E1-R1-F1", "rejected", "owner: not real", {owner: true})).toThrow(
      /accepted/,
    );
    const reversed = recordDisposition(limited, "E1-R1-F1", "accepted", "owner ruled: fix it", {owner: true});
    expect(reversed.rounds[0].findings[0].disposition).toEqual({
      kind: "accepted",
      reason: "owner ruled: fix it",
      causality: "introduced",
      owner: true,
      decidedAfterRound: 1,
    });
    expect(reversed.rounds[0].findings[0].history).toEqual([
      {
        kind: "accepted-as-limitation",
        reason: "cost exceeds bar",
        doc: "docs/limits.md",
        causality: "introduced",
        decidedAfterRound: 1,
      },
    ]);
  });

  test("still supersedes deferred-to-human while preserving the parked decision", () => {
    const deferred = recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "deferred-to-human", "owner call");
    const resolved = recordDisposition(deferred, "E1-R1-F1", "rejected", "owner: not reproducible");
    expect(resolved.rounds[0].findings[0].history).toEqual([
      {kind: "deferred-to-human", reason: "owner call", causality: "introduced", decidedAfterRound: 1},
    ]);
  });
});

describe("recordDisposition: waived-by-policy", () => {
  const classes = [
    { name: "coordination-prose", match: ["OUTBOX.md"], waivablePriorities: ["P2", "P3"] as ("P2" | "P3")[] },
    { name: "strict-overlap", match: ["OUTBOX.md"], waivablePriorities: ["P3"] as "P3"[] },
  ];
  const proseFinding = { ...finding, priority: "P3" as const, file: "OUTBOX.md" };

  function ledgerWithFinding(subject: Finding): ReviewLedger {
    return addReviewRound(createReviewLedger({ branch: "feature", baseRef: "master", baseSha: "base" }), {
      headSha: "current",
      model: "codex-default",
      reviewedAt: "2026-07-19T12:00:00Z",
      review: { summary: "one issue", findings: [subject] },
    });
  }

  test("records an authorized waiver with its class and round stamp", () => {
    const ledger = recordDisposition(ledgerWithFinding(proseFinding), "E1-R1-F1", "waived-by-policy", "Prose nit", {
      waivedClass: "coordination-prose",
      classes: [classes[0]],
    });
    expect(ledger.rounds[0].findings[0].disposition).toEqual({
      kind: "waived-by-policy",
      reason: "Prose nit",
      class: "coordination-prose",
      causality: "introduced",
      decidedAfterRound: 1,
    });
    // The waiver round-trips through the parser's structural invariants.
    expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);
  });

  test("fails closed without a class name, without resolved classes, or on a finding without a file", () => {
    expect(() =>
      recordDisposition(ledgerWithFinding(proseFinding), "E1-R1-F1", "waived-by-policy", "Prose nit", {
        classes: [classes[0]],
      }),
    ).toThrow("requires the authorizing class name");
    expect(() =>
      recordDisposition(ledgerWithFinding(proseFinding), "E1-R1-F1", "waived-by-policy", "Prose nit", {
        waivedClass: "coordination-prose",
      }),
    ).toThrow("no review classes");
    const anchorless: Finding = (({ file: _file, line: _line, ...rest }) => rest)(proseFinding);
    expect(() =>
      recordDisposition(ledgerWithFinding(anchorless), "E1-R1-F1", "waived-by-policy", "Prose nit", {
        waivedClass: "coordination-prose",
        classes: [classes[0]],
      }),
    ).toThrow("no file anchor");
  });

  test("refuses a non-waivable priority and applies multi-class strictness", () => {
    expect(() =>
      recordDisposition(ledgerWithFinding({ ...proseFinding, priority: "P1" }), "E1-R1-F1", "waived-by-policy", "Nit", {
        waivedClass: "coordination-prose",
        classes: [classes[0]],
      }),
    ).toThrow("does not waive P1");
    // Both classes match OUTBOX.md; strict-overlap does not waive P2, so P2 stays blocked
    // even though the named class would allow it.
    expect(() =>
      recordDisposition(
        ledgerWithFinding({ ...proseFinding, priority: "P2" }),
        "E1-R1-F1",
        "waived-by-policy",
        "Nit",
        { waivedClass: "coordination-prose", classes },
      ),
    ).toThrow('"strict-overlap" does not waive P2');
  });

  test("rejects a class option on any other disposition kind", () => {
    expect(() =>
      recordDisposition(ledgerWithFinding(proseFinding), "E1-R1-F1", "rejected", "Not a defect", {
        waivedClass: "coordination-prose",
      }),
    ).toThrow("only valid on a waived-by-policy disposition");
  });

  test("parser rejects a persisted waiver missing its class, file anchor, or round stamp", () => {
    const authorized = recordDisposition(ledgerWithFinding(proseFinding), "E1-R1-F1", "waived-by-policy", "Nit", {
      waivedClass: "coordination-prose",
      classes: [classes[0]],
    });
    const serialized = JSON.parse(JSON.stringify(authorized));
    const persistedFinding = serialized.rounds[0].findings[0];

    const withoutClass = structuredClone(serialized);
    delete withoutClass.rounds[0].findings[0].disposition.class;
    expect(() => parseReviewLedger(withoutClass)).toThrow("must name its authorizing class");

    const withoutStamp = structuredClone(serialized);
    delete withoutStamp.rounds[0].findings[0].disposition.decidedAfterRound;
    expect(() => parseReviewLedger(withoutStamp)).toThrow("must carry decidedAfterRound");

    const withoutFile = structuredClone(serialized);
    delete withoutFile.rounds[0].findings[0].file;
    expect(() => parseReviewLedger(withoutFile)).toThrow("no file anchor");

    const classOnRejected = structuredClone(serialized);
    classOnRejected.rounds[0].findings[0].disposition = {
      kind: "rejected",
      reason: "Not a defect",
      class: persistedFinding.disposition.class,
    };
    expect(() => parseReviewLedger(classOnRejected)).toThrow("only valid on a waived-by-policy disposition");
  });
});

describe("recordDisposition: tracked-elsewhere", () => {
  function ledgerWithFinding(): ReviewLedger {
    return addReviewRound(createReviewLedger({ branch: "feature", baseRef: "master", baseSha: "base" }), {
      headSha: "current",
      model: "codex-default",
      reviewedAt: "2026-07-19T12:00:00Z",
      review: {...review, findings: review.findings.map((subject) => ({...subject, causality: "pre-existing"}))},
    });
  }

  test("records the pointer, creates no obligation, and round-trips the parser", () => {
    const ledger = recordDisposition(ledgerWithFinding(), "E1-R1-F1", "tracked-elsewhere", "Counterpart lands separately", {
      tracks: "other-repo-item-slug",
    });
    expect(ledger.rounds[0].findings[0].disposition).toEqual({
      kind: "tracked-elsewhere",
      reason: "Counterpart lands separately",
      tracks: "other-repo-item-slug",
      causality: "pre-existing",
      decidedAfterRound: 1,
    });
    expect(openObligations(ledger)).toEqual([]);
    expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);
    // The concession is carried to later rounds so the finding is not re-raised.
    expect(priorDispositionNotes(ledger)[0]).toContain("tracked-elsewhere");
  });

  test("refuses a missing pointer and a pointer on any other kind", () => {
    expect(() =>
      recordDisposition(ledgerWithFinding(), "E1-R1-F1", "tracked-elsewhere", "Counterpart lands separately"),
    ).toThrow("requires a tracks pointer");
    expect(() =>
      recordDisposition(ledgerWithFinding(), "E1-R1-F1", "rejected", "Not a defect", { tracks: "somewhere" }),
    ).toThrow("only valid on tracked-elsewhere or delegated-follow-up");
  });

  test("parser rejects a persisted record missing its pointer or stamp", () => {
    const ledger = recordDisposition(ledgerWithFinding(), "E1-R1-F1", "tracked-elsewhere", "Counterpart lands separately", {
      tracks: "other-repo-item-slug",
    });
    const serialized = JSON.parse(JSON.stringify(ledger));

    const withoutTracks = structuredClone(serialized);
    delete withoutTracks.rounds[0].findings[0].disposition.tracks;
    expect(() => parseReviewLedger(withoutTracks)).toThrow("must carry a tracks pointer");

    const withoutStamp = structuredClone(serialized);
    delete withoutStamp.rounds[0].findings[0].disposition.decidedAfterRound;
    expect(() => parseReviewLedger(withoutStamp)).toThrow("must carry decidedAfterRound");

    const tracksOnRejected = structuredClone(serialized);
    tracksOnRejected.rounds[0].findings[0].disposition = {
      kind: "rejected",
      reason: "Not a defect",
      tracks: "somewhere",
    };
    expect(() => parseReviewLedger(tracksOnRejected)).toThrow("only valid on tracked-elsewhere or delegated-follow-up");
  });

  test("accepts each documented pointer shape", () => {
    for (const tracks of [
      "other-repo-item-slug",
      "home-ops#meta",
      "home-ops#feature/review-receipt",
      "home-ops#v1.2.3",
      "home-ops#a-b.c",
      "docs/specs/2026-08-18-thing.md",
    ]) {
      const ledger = recordDisposition(ledgerWithFinding(), "E1-R1-F1", "tracked-elsewhere", "Lands separately", {
        tracks,
      });
      expect(ledger.rounds[0].findings[0].disposition?.tracks).toBe(tracks);
      expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);
    }
  });

  test("refuses prose and malformed pointers at record and at parse time", () => {
    // The pointer is the only record of where a conceded finding's fix lands, so a
    // value that names no location must not be able to close the finding.
    for (const tracks of [
      "not a pointer",
      "#branch",
      "repo#",
      "Some Repo#main",
      "../escape.md",
      "/abs/path.md",
      // The branch half is shape-checked too: a pointer whose branch could never name
      // a ref is a placeholder, not a destination.
      "repo#***",
      "repo#../not-a-branch",
      "repo#.hidden",
      "repo#main.lock",
      "repo#main/",
      "repo#a//b",
      "repo#head@{0}",
      "repo#main\u0001",
      "repo#main\u007f",
      "repo#top\u0007ic",
      "repo#foo.lock/bar",
      "repo#.hidden/branch",
      "repo#-leading",
      "repo#weird!name",
      // The three the first whitelist attempt let through; git rejects all of them.
      "repo#foo.",
      "repo#foo..bar",
      "repo#a-",
    ]) {
      expect(() =>
        recordDisposition(ledgerWithFinding(), "E1-R1-F1", "tracked-elsewhere", "Lands separately", { tracks }),
      ).toThrow();
    }
    const serialized = JSON.parse(
      JSON.stringify(
        recordDisposition(ledgerWithFinding(), "E1-R1-F1", "tracked-elsewhere", "Lands separately", {
          tracks: "other-repo-item-slug",
        }),
      ),
    );
    serialized.rounds[0].findings[0].disposition.tracks = "not a pointer";
    expect(() => parseReviewLedger(serialized)).toThrow("tracks must be a board item slug");
    serialized.rounds[0].findings[0].disposition.tracks = "repo#main\u0001";
    expect(() => parseReviewLedger(serialized)).toThrow("tracks must be a board item slug");
  });
});

describe("recordDisposition: delegated-follow-up", () => {
  function ledgerWithCausality(causality: "introduced" | "worsened" | "unmet-obligation" | "pre-existing" | "unknown") {
    return addReviewRound(createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"}), {
      headSha: "head",
      model: "model",
      reviewedAt: "time",
      review: {summary: "finding", findings: [{...finding, causality}]},
    });
  }

  test("delegates a pre-existing finding to a durable follow-up without opening remediation", () => {
    const ledger = recordDisposition(
      ledgerWithCausality("pre-existing"),
      "E1-R1-F1",
      "delegated-follow-up",
      "Unchanged by this range",
      {tracks: "follow-up-item", urgency: "normal"},
    );
    expect(ledger.rounds[0].findings[0].disposition).toEqual({
      kind: "delegated-follow-up",
      reason: "Unchanged by this range",
      causality: "pre-existing",
      tracks: "follow-up-item",
      urgency: "normal",
      decidedAfterRound: 1,
    });
    expect(openObligations(ledger)).toEqual([]);
  });

  test.each(["introduced", "worsened", "unmet-obligation"] as const)(
    "refuses to delegate a %s finding away from the current workstream",
    (causality) => {
      expect(() =>
        recordDisposition(
          ledgerWithCausality(causality),
          "E1-R1-F1",
          "delegated-follow-up",
          "Track later",
          {tracks: "follow-up-item", urgency: "normal"},
        ),
      ).toThrow(/pre-existing/);
    },
  );

  test("refuses tracked-elsewhere while causality remains unknown", () => {
    expect(() =>
      recordDisposition(
        ledgerWithCausality("unknown"),
        "E1-R1-F1",
        "tracked-elsewhere",
        "Fix in another workstream",
        {tracks: "other-item"},
      ),
    ).toThrow(/resolve.*causality/);
  });

  test("refuses tracked-elsewhere while legacy causality is absent", () => {
    const {causality: _causality, ...legacyFinding} = finding;
    const ledger = addReviewRound(createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"}), {
      headSha: "head",
      model: "model",
      reviewedAt: "time",
      review: {summary: "legacy finding", findings: [legacyFinding]},
    });

    expect(() =>
      recordDisposition(
        ledger,
        "E1-R1-F1",
        "tracked-elsewhere",
        "Fix in another workstream",
        {tracks: "other-item"},
      ),
    ).toThrow(/resolve.*causality/);
  });

  test.each(["waived-by-policy", "accepted-as-limitation"] as const)(
    "refuses %s while causality remains unknown",
    (kind) => {
      expect(() =>
        recordDisposition(
          ledgerWithCausality("unknown"),
          "E1-R1-F1",
          kind,
          "Do not remediate in this workstream",
          kind === "waived-by-policy"
            ? {waivedClass: "bookkeeping", classes: [{name: "bookkeeping", match: ["src/x.ts"], waivablePriorities: ["P1"]}]}
            : {doc: "docs/limits.md", owner: true},
        ),
      ).toThrow(/resolve.*causality/);
    },
  );

  test("requires escalation evidence for an urgent pre-existing finding", () => {
    expect(() =>
      recordDisposition(
        ledgerWithCausality("pre-existing"),
        "E1-R1-F1",
        "delegated-follow-up",
        "Urgent production defect",
        {tracks: "follow-up-item", urgency: "urgent"},
      ),
    ).toThrow(/escalation/);
  });

  test("does not accept a pre-existing defect as current-workstream remediation", () => {
    expect(() =>
      recordDisposition(
        ledgerWithCausality("pre-existing"),
        "E1-R1-F1",
        "accepted",
        "Fix here",
      ),
    ).toThrow(/does not belong to current-workstream remediation/);
  });

  test.each(["unknown", undefined] as const)(
    "does not accept a finding with %s causality as current-workstream remediation",
    (causality) => {
      const ledger = causality === undefined
        ? addReviewRound(createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"}), {
            headSha: "head",
            model: "model",
            reviewedAt: "time",
            review: {summary: "legacy finding", findings: [{...finding, causality: undefined}]},
          })
        : ledgerWithCausality(causality);
      expect(() =>
        recordDisposition(ledger, "E1-R1-F1", "accepted", "Fix here"),
      ).toThrow(/resolve.*causality/);
    },
  );

  test.each(["unknown", "pre-existing"] as const)(
    "rejects persisted accepted disposition with %s effective causality",
    (causality) => {
      const ledger = ledgerWithCausality(causality);
      ledger.rounds[0].findings[0].disposition = {
        kind: "accepted",
        reason: "Fix here",
        causality,
        decidedAfterRound: 1,
      };
      expect(() => parseReviewLedger(ledger)).toThrow(/resolve causality.*accepted|current-workstream remediation/);
    },
  );

  test("lets the implementer resolve unknown causality before disposition", () => {
    const ledger = recordDisposition(
      ledgerWithCausality("unknown"),
      "E1-R1-F1",
      "accepted",
      "The changed caller newly reaches this path",
      {causality: "introduced"},
    );
    expect(ledger.rounds[0].findings[0].disposition?.causality).toBe("introduced");
  });

  test("refuses to override a known owned causality", () => {
    expect(() =>
      recordDisposition(
        ledgerWithCausality("introduced"),
        "E1-R1-F1",
        "delegated-follow-up",
        "Claim it predates the range",
        {tracks: "follow-up-item", urgency: "normal", causality: "pre-existing"},
      ),
    ).toThrow(/known causality/);
  });

  test.each(["introduced", "worsened", "unmet-obligation"] as const)(
    "refuses tracked-elsewhere for a %s finding",
    (causality) => {
      expect(() =>
        recordDisposition(
          ledgerWithCausality(causality),
          "E1-R1-F1",
          "tracked-elsewhere",
          "Fix in another workstream",
          {tracks: "other-item"},
        ),
      ).toThrow(/current workstream/);
    },
  );

  test("rejects a persisted causality override that contradicts the finding", () => {
    const ledger = ledgerWithCausality("introduced");
    ledger.rounds[0].findings[0].disposition = {
      kind: "delegated-follow-up",
      reason: "Claim it predates the range",
      tracks: "follow-up-item",
      causality: "pre-existing",
      urgency: "normal",
      decidedAfterRound: 1,
    };
    expect(() => parseReviewLedger(ledger)).toThrow(/contradicts.*causality/);
  });

  test("rejects persisted tracked-elsewhere while causality remains unknown", () => {
    const ledger = ledgerWithCausality("unknown");
    ledger.rounds[0].findings[0].disposition = {
      kind: "tracked-elsewhere",
      reason: "Fix in another workstream",
      tracks: "other-item",
      causality: "unknown",
      decidedAfterRound: 1,
    };
    expect(() => parseReviewLedger(ledger)).toThrow(/resolve.*causality/);
  });
});

describe("persisted governance manifest", () => {
  test("rejects an under-revision list that repeats or is not a subset", () => {
    const base = addReviewRound(
      createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"}),
      {
        headSha: "current",
        model: "codex-default",
        reviewedAt: "2026-08-18T12:00:00Z",
        review: {summary: "clean", findings: []},
        audit: {
          kind: "full",
          manifest: {
            baseSha: "base",
            headSha: "current",
            files: [],
            metadataFiles: [],
            instructionFiles: ["AGENTS.md", "CLAUDE.md"],
            instructionFilesUnderRevision: ["AGENTS.md"],
            contextReferences: [],
            patchIds: [],
          },
          passes: [],
          obligations: [],
          metrics: {
            findingsByPass: {diff: 0, integration: 0, adversarial: 0},
            findingsByPriority: {P0: 0, P1: 0, P2: 0, P3: 0},
            findingsByOrigin: {original: 0, remediation: 0, "base-delta": 0, unknown: 0},
            repeatedFindings: 0,
            lateHighPriorityFindings: 0,
            unchangedHeadDrift: false,
          },
        },
      },
    );
    expect(parseReviewLedger(JSON.parse(JSON.stringify(base)))).toEqual(base);

    // A false authorization record: it is rendered to the owner as the authority that
    // was suspended, so the parser fails closed on it like any other invalid audit.
    const notASubset = JSON.parse(JSON.stringify(base));
    notASubset.rounds[0].audit.manifest.instructionFilesUnderRevision = ["docs/notes.md"];
    expect(() => parseReviewLedger(notASubset)).toThrow("audit is present but invalid");

    const repeated = JSON.parse(JSON.stringify(base));
    repeated.rounds[0].audit.manifest.instructionFilesUnderRevision = ["AGENTS.md", "AGENTS.md"];
    expect(() => parseReviewLedger(repeated)).toThrow("audit is present but invalid");
  });
});

describe("review authority", () => {
  test("parses a project-plus-checkout authority and refuses a checkout without a project", () => {
    const ledger = createReviewLedger({
      branch: "feature",
      baseRef: "master",
      baseSha: "base",
      authority: {dataRepo: "/data", project: "target", projectRepo: "/work/target"},
    });
    expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);

    const orphaned = JSON.parse(JSON.stringify(ledger));
    delete orphaned.authority.project;
    expect(() => parseReviewLedger(orphaned)).toThrow("projectRepo without a project");
  });
});

describe("carryForwardDispositions", () => {
  function twoRoundLedger(firstDisposition?: () => (ledger: ReviewLedger) => ReviewLedger): ReviewLedger {
    let ledger = addReviewRound(createReviewLedger({ branch: "feature", baseRef: "master", baseSha: "base" }), {
      headSha: "head-one",
      model: "codex-default",
      reviewedAt: "2026-07-19T12:00:00Z",
      review,
    });
    if (firstDisposition) ledger = firstDisposition()(ledger);
    return addReviewRound(ledger, {
      headSha: "head-two",
      model: "codex-default",
      reviewedAt: "2026-07-19T13:00:00Z",
      review: { summary: "repeat", findings: [{ ...finding, repeatedFrom: ["E1-R1-F1"] } as Finding] },
    });
  }

  test("carries a terminal non-remediation decision onto an exact repeat", () => {
    const ledger = carryForwardDispositions(
      twoRoundLedger(() => (l) => recordDisposition(l, "E1-R1-F1", "rejected", "Not a defect")),
    );
    expect(ledger.rounds[1].findings[0].disposition).toEqual({
      kind: "rejected",
      reason: "Not a defect",
      carriedFrom: "E1-R1-F1",
      causality: "introduced",
      decidedAfterRound: 2,
    });
    expect(openObligations(ledger)).toEqual([]);
    expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);
    // Override: a fresh disposition supersedes the carried one via history.
    const overridden = recordDisposition(ledger, "E1-R2-F1", "accepted", "New round convinced me");
    expect(overridden.rounds[1].findings[0].disposition?.kind).toBe("accepted");
    expect(overridden.rounds[1].findings[0].history?.[0].carriedFrom).toBe("E1-R1-F1");
    expect(parseReviewLedger(JSON.parse(JSON.stringify(overridden)))).toEqual(overridden);
  });

  test("never carries accepted or deferred decisions, or onto non-repeats", () => {
    const acceptedPrior = carryForwardDispositions(
      twoRoundLedger(() => (l) => recordDisposition(l, "E1-R1-F1", "accepted", "Real defect")),
    );
    expect(acceptedPrior.rounds[1].findings[0].disposition).toBeUndefined();
    const deferredPrior = carryForwardDispositions(
      twoRoundLedger(() => (l) => recordDisposition(l, "E1-R1-F1", "deferred-to-human", "Owner call")),
    );
    expect(deferredPrior.rounds[1].findings[0].disposition).toBeUndefined();
    const undispositioned = carryForwardDispositions(twoRoundLedger());
    expect(undispositioned.rounds[1].findings[0].disposition).toBeUndefined();
  });

  test("does not carry a terminal decision when the repeated finding's causality changed", () => {
    let ledger = twoRoundLedger(
      () => (current) => recordDisposition(current, "E1-R1-F1", "rejected", "Pre-existing only"),
    );
    ledger.rounds[0].findings[0].causality = "pre-existing";
    ledger.rounds[0].findings[0].disposition = {
      ...ledger.rounds[0].findings[0].disposition!,
      causality: "pre-existing",
    };
    ledger.rounds[1].findings[0].causality = "worsened";

    expect(carryForwardDispositions(ledger).rounds[1].findings[0].disposition).toBeUndefined();
  });
});

describe("openObligations", () => {
  test("types remediation and documentation obligations and carries the doc path", () => {
    let ledger = seededLedger(p2Finding);
    ledger = {
      ...ledger,
      rounds: [
        ...ledger.rounds.map((round) => ({...round})),
      ],
    };
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "second", findings: [{...p2Finding, title: "missing doc"}]},
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "fix the boundary");
    ledger = recordDisposition(ledger, "E1-R2-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    expect(openObligations(ledger)).toEqual([
      {
        findingId: "E1-R1-F1",
        type: "remediation",
        priority: "P2",
        title: "off-by-one",
        evidence: "loop uses <=",
        direction: "use <",
        dispositionReason: "fix the boundary",
      },
      {
        findingId: "E1-R2-F1",
        type: "documentation",
        priority: "P2",
        title: "missing doc",
        evidence: "loop uses <=",
        direction: "use <",
        dispositionReason: "below the bar",
        doc: "docs/limits.md",
      },
    ]);
  });

  test("closes a remediation obligation on fixed and a documentation obligation on documented", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "clean", findings: []},
      audit: auditWith([{findingId: "E1-R1-F1", status: "documented", evidence: "limitation documented"}]),
    });
    expect(openObligations(ledger)).toEqual([]);
  });

  test("does not let a fixed result close a documentation obligation", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "clean", findings: []},
      audit: auditWith([{findingId: "E1-R1-F1", status: "fixed", evidence: "wrong terminal"}]),
    });
    expect(openObligations(ledger)).toHaveLength(1);
  });

  test("the owner reversal creates a fresh qualified obligation no retired result can satisfy", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "clean", findings: []},
      audit: auditWith([
        {findingId: "E1-R1-F1", status: "documented", evidence: "limitation documented"},
        {findingId: "E1-R1-F1", status: "fixed", evidence: "stale result under the retired decision"},
      ]),
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "owner ruled: fix it", {owner: true});
    expect(openObligations(ledger)).toEqual([
      {
        findingId: "E1-R1-F1#2",
        type: "remediation",
        priority: "P2",
        title: "off-by-one",
        evidence: "loop uses <=",
        direction: "use <",
        dispositionReason: "owner ruled: fix it",
      },
    ]);
    const confirmed = addReviewRound(ledger, {
      headSha: "h3",
      model: "m",
      reviewedAt: "t3",
      review: {summary: "clean", findings: []},
      audit: auditWith([{findingId: "E1-R1-F1#2", status: "fixed", evidence: "boundary rewritten"}]),
    });
    expect(openObligations(confirmed)).toEqual([]);
  });
});

describe("openObligations - result ordering", () => {
  test("a terminal result recorded before its decision cannot close the obligation", () => {
    // Legacy shape: the old validator accepted unsolicited results, so a round can
    // carry a terminal result for a finding whose obligation a LATER decision creates.
    let ledger = seededLedger(p2Finding);
    ledger = {
      ...ledger,
      rounds: [{...ledger.rounds[0], audit: auditWith([{findingId: "E1-R1-F1", status: "fixed", evidence: "unsolicited"}])}],
    };
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix");
    expect(openObligations(ledger)).toHaveLength(1);
  });

  test("stamps the deciding round on a new disposition so only later results close it", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix");
    expect(ledger.rounds[0].findings[0].disposition?.decidedAfterRound).toBe(1);
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "clean", findings: []},
      audit: auditWith([{findingId: "E1-R1-F1", status: "fixed", evidence: "verified"}]),
    });
    expect(openObligations(ledger)).toEqual([]);
  });
});

describe("parseReviewLedger - decision ordering and result types", () => {
  test("rejects a decision stamped before its finding's round or beyond the round count", () => {
    const precedesFinding = JSON.parse(
      JSON.stringify(recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted", "will fix")),
    );
    precedesFinding.rounds[0].findings[0].disposition.decidedAfterRound = 0;
    expect(() => parseReviewLedger(precedesFinding)).toThrow(/decidedAfterRound/);

    const beyondRounds = JSON.parse(
      JSON.stringify(recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted", "will fix")),
    );
    beyondRounds.rounds[0].findings[0].disposition.decidedAfterRound = 5;
    expect(() => parseReviewLedger(beyondRounds)).toThrow(/decidedAfterRound/);
  });

  test("rejects a supersession chain whose round stamps run backwards", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "clean", findings: []},
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "owner ruled: fix it", {owner: true});
    const forged = JSON.parse(JSON.stringify(ledger));
    forged.rounds[0].findings[0].history[0].decidedAfterRound = 2;
    forged.rounds[0].findings[0].disposition.decidedAfterRound = 1;
    expect(() => parseReviewLedger(forged)).toThrow(/decidedAfterRound/);
  });

  test("fails closed on a result whose status contradicts its stamped type", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "clean", findings: []},
      audit: auditWith([
        {findingId: "E1-R1-F1", status: "documented", evidence: "forged", type: "remediation"},
      ]),
    });
    // In memory the malformed result must not close the documentation obligation; a
    // persisted ledger carrying it must fail closed at parse rather than silently
    // dropping the round's audit evidence on the next rewrite.
    expect(openObligations(ledger)).toHaveLength(1);
    expect(() => parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toThrow(/audit/);
  });

  test("throws on a present-but-invalid audit instead of dropping it", () => {
    const ledger = JSON.parse(JSON.stringify(seededLedger(p2Finding)));
    ledger.rounds[0].audit = {kind: "full"};
    expect(() => parseReviewLedger(ledger)).toThrow(/audit/);
  });

  function threeRoundsWithStepBack(
    stepBack: {path: string; triggerRounds: [number, number]},
    dominated = true,
  ): unknown {
    const churn = {...p2Finding, origin: "remediation" as const};
    let ledger = createReviewLedger({branch: "f", baseRef: "master", baseSha: "b"});
    for (const roundNumber of [1, 2]) {
      ledger = addReviewRound(ledger, {
        headSha: `h${roundNumber}`,
        model: "m",
        reviewedAt: `t${roundNumber}`,
        review: {summary: `r${roundNumber}`, findings: [dominated ? churn : p2Finding]},
      });
      ledger = recordDisposition(ledger, `E1-R${roundNumber}-F1`, "rejected", "not reproducible");
    }
    ledger = addReviewRound(ledger, {headSha: "h3", model: "m", reviewedAt: "t3", review: {summary: "r3", findings: []}, stepBack});
    return JSON.parse(JSON.stringify(ledger));
  }

  test("rejects persisted step-back evidence with a bad path or a wrong trigger pair", () => {
    expect(() =>
      parseReviewLedger(threeRoundsWithStepBack({path: "../outside.md", triggerRounds: [1, 2]})),
    ).toThrow(/repository-relative/);
    expect(() =>
      parseReviewLedger(threeRoundsWithStepBack({path: "docs/step-back.md", triggerRounds: [1, 3]})),
    ).toThrow(/trigger/);
    const valid = parseReviewLedger(threeRoundsWithStepBack({path: "docs/step-back.md", triggerRounds: [1, 2]}));
    expect(valid.rounds[2].stepBack).toEqual({path: "docs/step-back.md", triggerRounds: [1, 2]});
  });

  test("rejects a persisted step-back whose trigger pair is not remediation-dominated", () => {
    expect(() =>
      parseReviewLedger(threeRoundsWithStepBack({path: "docs/step-back.md", triggerRounds: [1, 2]}, false)),
    ).toThrow(/dominated/);
  });

  test("requires the round stamp on decisions that cannot be legacy data", () => {
    const limitationWithoutStamp = JSON.parse(
      JSON.stringify(
        recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted-as-limitation", "below the bar", {
          doc: "docs/limits.md",
        }),
      ),
    );
    delete limitationWithoutStamp.rounds[0].findings[0].disposition.decidedAfterRound;
    expect(() => parseReviewLedger(limitationWithoutStamp)).toThrow(/decidedAfterRound/);

    const reversalWithoutStamp = JSON.parse(
      JSON.stringify(
        recordDisposition(
          recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted-as-limitation", "below the bar", {
            doc: "docs/limits.md",
          }),
          "E1-R1-F1",
          "accepted",
          "owner ruled: fix it",
          {owner: true},
        ),
      ),
    );
    delete reversalWithoutStamp.rounds[0].findings[0].disposition.decidedAfterRound;
    expect(() => parseReviewLedger(reversalWithoutStamp)).toThrow(/decidedAfterRound/);
  });

  test("rejects present-but-invalid finding provenance instead of dropping it", () => {
    // A corrupted origin would silently disarm the tripwire; the same silent-drop
    // pattern covered passes, firstSeenRound, and repeatedFrom.
    function withField(field: string, value: unknown): unknown {
      const ledger = JSON.parse(JSON.stringify(seededLedger(p2Finding)));
      ledger.rounds[0].findings[0][field] = value;
      return ledger;
    }
    expect(() => parseReviewLedger(withField("origin", "corrupt"))).toThrow(/origin/);
    expect(() => parseReviewLedger(withField("passes", ["nonsense"]))).toThrow(/passes/);
    expect(() => parseReviewLedger(withField("firstSeenRound", "one"))).toThrow(/firstSeenRound/);
    expect(() => parseReviewLedger(withField("repeatedFrom", [42]))).toThrow(/repeatedFrom/);
  });

  test("rejects a documented result that omits its obligation type", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "clean", findings: []},
      audit: auditWith([{findingId: "E1-R1-F1", status: "documented", evidence: "covered"}]),
    });
    expect(() => parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toThrow(/audit/);
  });
});

describe("parseReviewLedger - supersession sequence", () => {
  test("rejects a persisted reversal that lacks owner attribution", () => {
    const reversed = JSON.parse(
      JSON.stringify(
        recordDisposition(
          recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted-as-limitation", "below the bar", {
            doc: "docs/limits.md",
          }),
          "E1-R1-F1",
          "accepted",
          "owner ruled: fix it",
          {owner: true},
        ),
      ),
    );
    delete reversed.rounds[0].findings[0].disposition.owner;
    expect(() => parseReviewLedger(reversed)).toThrow(/owner/);
  });

  test("rejects an unsupported history transition and history without a live decision", () => {
    const rejectedThenAccepted = JSON.parse(
      JSON.stringify(recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted", "will fix")),
    );
    rejectedThenAccepted.rounds[0].findings[0].history = [{kind: "rejected", reason: "not real"}];
    expect(() => parseReviewLedger(rejectedThenAccepted)).toThrow(/supersession|superseded/);

    const orphanHistory = JSON.parse(JSON.stringify(seededLedger(p2Finding)));
    orphanHistory.rounds[0].findings[0].history = [{kind: "deferred-to-human", reason: "owner call"}];
    expect(() => parseReviewLedger(orphanHistory)).toThrow(/history/);
  });
});

describe("remediationChurnTripwire", () => {
  function roundOf(origins: ("original" | "remediation")[], number: number): Review {
    return {
      summary: `round ${number}`,
      findings: origins.map((origin, index) => ({
        ...p2Finding,
        title: `finding ${number}-${index}`,
        origin,
      })),
    };
  }

  function ledgerOf(...rounds: Review[]): ReviewLedger {
    let ledger = createReviewLedger({branch: "f", baseRef: "master", baseSha: "b"});
    for (const [index, review] of rounds.entries()) {
      ledger = addReviewRound(ledger, {headSha: `h${index + 1}`, model: "m", reviewedAt: `t${index + 1}`, review});
    }
    return ledger;
  }

  test("arms when the last two completed rounds are both strictly majority remediation", () => {
    const state = remediationChurnTripwire(
      ledgerOf(
        roundOf(["original"], 1),
        roundOf(["remediation", "remediation", "original"], 2),
        roundOf(["remediation"], 3),
      ),
    );
    expect(state.armed).toBe(true);
    if (state.armed) {
      expect(state.rounds.map((round) => round.number)).toEqual([2, 3]);
      expect(state.rounds.map((round) => round.remediationCount)).toEqual([2, 1]);
      expect(state.rounds.map((round) => round.findingCount)).toEqual([3, 1]);
    }
  });

  test("stays disarmed when only one of the last two rounds is dominated", () => {
    expect(
      remediationChurnTripwire(
        ledgerOf(roundOf(["remediation"], 1), roundOf(["original", "remediation"], 2)),
      ).armed,
    ).toBe(false);
  });

  test("stays disarmed when the dominated rounds are not the two most recent", () => {
    expect(
      remediationChurnTripwire(
        ledgerOf(roundOf(["remediation"], 1), roundOf(["remediation"], 2), roundOf(["original"], 3)),
      ).armed,
    ).toBe(false);
  });

  test("treats exactly half remediation as not dominated and needs two completed rounds", () => {
    expect(
      remediationChurnTripwire(
        ledgerOf(roundOf(["remediation", "original"], 1), roundOf(["remediation"], 2)),
      ).armed,
    ).toBe(false);
    expect(remediationChurnTripwire(ledgerOf(roundOf(["remediation"], 1))).armed).toBe(false);
  });

  test("an empty round and origin-less findings never dominate", () => {
    let ledger = ledgerOf(roundOf(["remediation"], 1));
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "no origin", findings: [p2Finding]},
    });
    expect(remediationChurnTripwire(ledger).armed).toBe(false);
  });
});

describe("parseReviewLedger - persisted decision invariants", () => {
  function persistedLimitation(withOwner = false): any {
    const seed = withOwner ? seededLedger(finding) : seededLedger(p2Finding);
    return JSON.parse(
      JSON.stringify(
        recordDisposition(seed, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
          doc: "docs/limits.md",
          ...(withOwner ? {owner: true} : {}),
        }),
      ),
    );
  }

  test("rejects a limitation without a doc path", () => {
    const ledger = persistedLimitation();
    delete ledger.rounds[0].findings[0].disposition.doc;
    expect(() => parseReviewLedger(ledger)).toThrow(/doc/);
  });

  test("rejects a doc path on a non-limitation disposition", () => {
    const ledger = JSON.parse(
      JSON.stringify(recordDisposition(seededLedger(p2Finding), "E1-R1-F1", "accepted", "will fix")),
    );
    ledger.rounds[0].findings[0].disposition.doc = "docs/limits.md";
    expect(() => parseReviewLedger(ledger)).toThrow(/doc/);
  });

  test("rejects a traversal or non-normalized doc path", () => {
    const traversal = persistedLimitation();
    traversal.rounds[0].findings[0].disposition.doc = "../outside.md";
    expect(() => parseReviewLedger(traversal)).toThrow(/repository-relative/);
    const unnormalized = persistedLimitation();
    unnormalized.rounds[0].findings[0].disposition.doc = "./docs/limits.md";
    expect(() => parseReviewLedger(unnormalized)).toThrow(/normalized/);
  });

  test("rejects a P0/P1 limitation without owner attribution, live or in history", () => {
    const live = persistedLimitation(true);
    delete live.rounds[0].findings[0].disposition.owner;
    expect(() => parseReviewLedger(live)).toThrow(/owner/);

    const reversed = JSON.parse(
      JSON.stringify(
        recordDisposition(
          recordDisposition(seededLedger(finding), "E1-R1-F1", "accepted-as-limitation", "owner ruled", {
            doc: "docs/limits.md",
            owner: true,
          }),
          "E1-R1-F1",
          "accepted",
          "owner ruled: fix it",
          {owner: true},
        ),
      ),
    );
    delete reversed.rounds[0].findings[0].history[0].owner;
    expect(() => parseReviewLedger(reversed)).toThrow(/owner/);
  });
});

describe("supersedeLedgerBase and liveRounds", () => {
  test("keeps every round and decision while resetting the live window", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "will fix");
    const superseded = supersedeLedgerBase(ledger, {
      baseRef: "master",
      baseSha: "b2",
      patchIds: ["p2"],
      archivedAt: "t-archive",
    });
    expect(superseded.rounds).toHaveLength(1);
    expect(superseded.baseSha).toBe("b2");
    expect(superseded.patchIds).toEqual(["p2"]);
    expect(superseded.supersessions).toEqual([
      {afterRound: 1, baseRef: "master", baseSha: "b", archivedAt: "t-archive"},
    ]);
    expect(liveRounds(superseded)).toEqual([]);
    expect(openObligations(superseded)).toHaveLength(1);

    const resumed = addReviewRound(superseded, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "post-supersession", findings: []},
    });
    expect(resumed.rounds).toHaveLength(2);
    expect(resumed.rounds[1]).toMatchObject({number: 2, epoch: 2, logicalRound: 1});
    expect(liveRounds(resumed)).toHaveLength(1);
  });

  test("round-trips supersessions, decision history, step-back, doc, and owner through parse", () => {
    let ledger = seededLedger({...p2Finding, origin: "remediation"});
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "owner ruled: fix it", {owner: true});
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "second churn", findings: [{...p2Finding, title: "second churn", origin: "remediation"}]},
    });
    ledger = supersedeLedgerBase(ledger, {
      baseRef: "master",
      baseSha: "b2",
      patchIds: ["p2"],
      archivedAt: "t-archive",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h3",
      model: "m",
      reviewedAt: "t3",
      review: {summary: "with step-back", findings: []},
      stepBack: {
        path: "docs/step-back.md",
        triggerRounds: [1, 2],
        triggerRoundIds: ["E1-R1", "E1-R2"],
      },
    });
    const parsed = parseReviewLedger(JSON.parse(JSON.stringify(ledger)));
    expect(parsed).toEqual(ledger);
    expect(parsed.rounds[2].stepBack).toEqual({
      path: "docs/step-back.md",
      triggerRounds: [1, 2],
      triggerRoundIds: ["E1-R1", "E1-R2"],
    });
    expect(parsed.rounds[0].findings[0].history).toHaveLength(1);
  });

  test("labels a nonterminal documentation result from its persisted type", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "doc gap", findings: []},
      audit: auditWith([
        {findingId: "E1-R1-F1", status: "incomplete", evidence: "doc misses the crash path", type: "documentation"},
      ]),
    });
    expect(renderReviewLedger(ledger)).toContain("Documentation obligation E1-R1-F1: incomplete");
  });

  test("renders limitation, owner attribution, step-back, and supersession context", () => {
    let ledger = seededLedger(p2Finding);
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted-as-limitation", "below the bar", {
      doc: "docs/limits.md",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h2",
      model: "m",
      reviewedAt: "t2",
      review: {summary: "second", findings: []},
    });
    ledger = supersedeLedgerBase(ledger, {
      baseRef: "master",
      baseSha: "b2",
      archivedAt: "t-archive",
    });
    ledger = addReviewRound(ledger, {
      headSha: "h3",
      model: "m",
      reviewedAt: "t3",
      review: {summary: "post", findings: []},
      stepBack: {
        path: "docs/step-back.md",
        triggerRounds: [1, 2],
        triggerRoundIds: ["E1-R1", "E1-R2"],
      },
    });
    const md = renderReviewLedger(ledger);
    expect(md).toContain("**accepted-as-limitation**");
    expect(md).toContain("documented at: docs/limits.md");
    expect(md).toContain("Step-back note: docs/step-back.md");
    expect(md).toContain("triggered by rounds E1-R1, E1-R2");
    expect(md).toContain("Epoch 1 superseded after round 2");
    expect(md).toContain("## Round 1 (epoch 2)");
  });
});

describe("renderReviewLedger", () => {
  test("renders finding id, disposition, and an incomplete-attempt note", () => {
    let ledger = addReviewRound(createReviewLedger({ branch: "f", baseRef: "master", baseSha: "abc123" }), {
      headSha: "deadbeef",
      model: "m",
      reviewedAt: "t",
      review,
    });
    ledger = recordDisposition(ledger, "E1-R1-F1", "accepted", "fixing");
    ledger = { ...ledger, failures: [{ headSha: "cafe", model: "m", attemptedAt: "t0", reason: "timeout" }] };
    const md = renderReviewLedger(ledger);
    expect(md).toContain("### E1-R1-F1");
    // Separator changed with the renderer, not the assertion's meaning: the disposition
    // line now uses a plain hyphen, per the house rule against em dashes in new text.
    expect(md).toContain("**accepted** (causality: introduced) - fixing");
    expect(md).toContain("Incomplete attempts");
    expect(md).toContain("Round 2-a");
    expect(md).toContain("timeout");
  });
});

describe("review routing evidence", () => {
  const routing = {
    identity: {harness: "codex", model: "gpt-5.6-sol"},
    selection: {kind: "alternative" as const, index: 0, when: {harness: "codex"}},
    finalPasses: [{pass: "diff" as const, reviewer: "claude" as const, model: "opus", effort: "high"}],
    shadowPasses: [{pass: "adversarial" as const, reviewer: "claude" as const, model: "opus", effort: "high"}],
  };

  test("new ledgers bind an empty identity for the epoch while legacy ledgers remain readable", () => {
    const current = createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"});
    expect(current.routingVersion).toBe(1);
    expect(current.implementerIdentity).toEqual({});
    const legacy = {...current};
    delete legacy.routingVersion;
    delete legacy.implementerIdentity;
    expect(parseReviewLedger(JSON.parse(JSON.stringify(legacy)))).toEqual(legacy);
  });

  test("round-trips optional epoch identity and per-attempt routing evidence", () => {
    let ledger = createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"});
    ledger = {...ledger, implementerIdentity: routing.identity};
    ledger = recordReviewFailure(ledger, {
      headSha: "h1", model: "claude/opus", attemptedAt: "t1", reason: "timeout", routing,
    });
    ledger = addReviewRound(ledger, {
      headSha: "h1", model: "claude/opus", reviewedAt: "t2", review: {summary: "clean", findings: []}, routing,
    });
    expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);
    const markdown = renderReviewLedger(ledger);
    expect(markdown).toContain("Implementer identity: harness=codex, model=gpt-5.6-sol");
    expect(markdown).toContain("Routing: alternative 0");
    expect(markdown).toContain("diff=claude/opus/high");
  });

  test("a changed-base epoch clears only the active identity binding", () => {
    const ledger = {...createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"}), implementerIdentity: routing.identity};
    const next = supersedeLedgerBase(ledger, {baseRef: "new-base", baseSha: "new", archivedAt: "t2"});
    expect(next.implementerIdentity).toEqual({});
  });

  test("rejects malformed nested routing evidence without breaking legacy omission", () => {
    const legacy = createReviewLedger({branch: "feature", baseRef: "master", baseSha: "base"});
    expect(parseReviewLedger(JSON.parse(JSON.stringify(legacy)))).toEqual(legacy);
    const malformed = {...legacy, implementerIdentity: {harness: ""}};
    expect(() => parseReviewLedger(malformed)).toThrow(/implementerIdentity/);
  });
});

describe("round notes (C1)", () => {
  test("notes round-trip through the parser and render in their own section", () => {
    const ledger = addReviewRound(
      createReviewLedger({ branch: "feature", baseRef: "master", baseSha: "base" }),
      {
        headSha: "head",
        model: "codex",
        reviewedAt: "2026-08-23T12:00:00Z",
        review: { summary: "clean of P0/P1", findings: [] },
        notes: [
          { priority: "P2", title: "missing fixture", file: "src/a.ts", line: 4, pass: "diff" },
          { priority: "P3", title: "stale comment", detail: "wording", pass: "adversarial" },
        ],
      },
    );
    expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);
    const markdown = renderReviewLedger(ledger);
    expect(markdown).toContain("### Notes (non-blocking)");
    expect(markdown).toContain("- P2 [diff] missing fixture (src/a.ts:4)");
    expect(markdown).toContain("- P3 [adversarial] stale comment - wording");
  });

  test("a persisted note with a blocking priority fails closed", () => {
    const ledger = addReviewRound(
      createReviewLedger({ branch: "feature", baseRef: "master", baseSha: "base" }),
      {
        headSha: "head",
        model: "codex",
        reviewedAt: "2026-08-23T12:00:00Z",
        review: { summary: "clean", findings: [] },
      },
    );
    const raw = JSON.parse(JSON.stringify(ledger));
    raw.rounds[0].notes = [{ priority: "P1", title: "smuggled", pass: "diff" }];
    expect(() => parseReviewLedger(raw)).toThrow(/notes is present but invalid/);
  });
});

describe("owner-authorized round cap (C7)", () => {
  const base = () => createReviewLedger({ branch: "feature", baseRef: "master", baseSha: "base" });

  test("a recorded authorization raises the configured cap but never lowers it", () => {
    expect(effectiveMaxRounds(base(), 3)).toBe(3);
    expect(effectiveMaxRounds({ ...base(), maxRoundsOverride: 5 }, 3)).toBe(5);
    // A configuration that has since caught up wins on its own merit.
    expect(effectiveMaxRounds({ ...base(), maxRoundsOverride: 2 }, 4)).toBe(4);
  });

  test("a superseding patch series is reviewed against its configured cap again", () => {
    const raised = { ...base(), maxRoundsOverride: 5 };
    const superseded = supersedeLedgerBase(raised, {
      baseRef: "master",
      baseSha: "rebased",
      archivedAt: "2026-08-24T00:00:00Z",
    });
    expect(superseded.maxRoundsOverride).toBeUndefined();
    expect(effectiveMaxRounds(superseded, 3)).toBe(3);
  });

  test("the round-trip keeps the authorization and rejects a malformed one", () => {
    const ledger = { ...base(), maxRoundsOverride: 4 };
    expect(parseReviewLedger(JSON.parse(JSON.stringify(ledger))).maxRoundsOverride).toBe(4);
    expect(renderReviewLedger(ledger)).toContain("- Max rounds (owner-authorized): 4");
    const raw = JSON.parse(JSON.stringify(ledger));
    raw.maxRoundsOverride = 0;
    expect(() => parseReviewLedger(raw)).toThrow(/maxRoundsOverride must be an integer/);
  });
});
