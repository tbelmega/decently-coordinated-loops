# Confirmation round composition: invariant inventory

This note records the step-back analysis for how `start` composes a confirmation round:
which personas run, over which manifest, and with which coverage requirement. The
enforcement unit is the round planning in `tools/review/cli-review.ts` (from the scoped
eligibility check to the pass dispatch) and the base-delta handling ahead of it.

## Full invariant list

### Coverage

- In every round, every hunk of the manifest selected for that round is covered
  completely by at least one pass. A full round's manifest is the item range plus any
  base delta; a scoped round's is the remediation range.
- An epoch's first round runs the configured round-1 personas, each with complete
  coverage of the full manifest.
- A full confirmation round after an epoch's first runs the personas scheduled for the
  round plus the round-1 ones (the full-range set) with complete coverage, beside the
  confirmation persona.
- The confirmation persona's coverage is `reported` (it lists what it inspected) only when
  a full-range pass in the same round requires complete coverage. Otherwise it covers the
  full manifest completely itself.
- With no persona but confirmation, confirmation covers the full manifest completely.
- A base-delta round without obligations leaves the diff persona out of the full-range
  set, unless no other persona would remain.

### Ranges

- The full-range set and the confirmation persona read the same manifest in a full
  confirmation round. No range is derived from earlier rounds' HEADs.
- A scoped round runs only the obligation-classifying pass on the remediation range,
  recorded as `remediation-range`.
- A scoped-eligible round widened back to full (a P0 obligation, or a fix delta larger
  than the previous round's range) is recorded as `full-widened`. With a full-range set it
  runs that set on the full manifest and confirmation on the scoped-eligibility fix delta;
  with no persona but confirmation, confirmation covers the full manifest completely.
- Reported coverage may name part of a path that exists only in a fix delta (a file the
  fix restored to the base), never a hunk outside that delta; a delta path without
  textual hunks (a binary or mode change) is covered by naming it. Complete coverage
  still needs the whole delta.

### Base delta and attempts

- A patch-equivalent rebase makes the next round a base-delta round whose manifest
  includes the upstream delta from the old base to the new one.
- A retry reuses its failed attempt's saved pass tuples. A pass the attempt did not run,
  under a reviewer alternative, refuses with an error naming the `--reviewer` and
  `--model` flags that route it; an alternative is recorded only by position and an edited
  alternatives list could route it elsewhere silently.

- A configured subscription fallback changes only the exhausted pass and records the
  attempted replacement before launch. That replacement is the saved retry tuple.
  Explicit flags disable switching. Contributor permission is rechecked even on retries.

## Decision

**Removed**, twice: the derived confirmation range, then the failed-attempt recovery added along the way.

The family that kept failing was a narrowed confirmation range derived from the epoch's
last reviewed HEAD. It interacted with rebases, archived epochs, same-HEAD rejections,
and failed retries; three consecutive review rounds each found a new path where the
derived range was wrong. On the owner's ruling it was removed: confirmation now reads the
same manifest as the full-range set, and only the widened round keeps its narrowing, whose
range comes from the scoped-eligibility check that predates this work.

Recovery of failed attempts stays as it was before this work and is out of this unit's
scope: a base-delta attempt that fails after the ledger base advanced, and a ledger
write that fails partway. A rollback added for the first drew a new remediation finding
in each of four rounds, every one about a failure boundary rather than round composition,
so on the owner's ruling it was removed again and moved to its own work item, where the
alternative of advancing the base only together with the recorded round can be designed
whole. That design (the base advancing with the round) has since shipped; its rules are in
`review-ledger-invariants.md` under review epochs, rounds, and attempts.

## Open remediation obligations covered

- E3-R2-F1: a diff persona scheduled for the current round counts as a full-range
  companion candidate.
- E3-R2-F2, and the earlier rollback obligations E2-R1-F1, E2-R2-F1, E3-R1-F1 and
  E3-R1-F3: the recovery code they concern is removed and tracked on its own item.
