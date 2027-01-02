# Human review layout

Use when rewriting a draft for whole-document review, including before finalization.
Keep exploration free-form. Use only sections that help this reader decide or implement.
Leave the implementation guidance tail for finalization.

```md
Status: Draft - not for implementation

# <Topic>

## Review summary
<!-- Write last. Lead with who benefits and how. State what this builds and what it deliberately does not do. -->

## Decisions and assumptions requiring review
<!-- Include agent-made judgments, their rationale, and reversibility. -->

## Scope boundary
### This iteration
### Deferred scope summary
<!-- Summarize the canonical ledger near the end; no extra effort toward these extensions. -->
### Out of scope
<!-- No reasoning or implementation now; no judgment about future desirability. -->
### Prohibited outcomes
<!-- State what must be prevented and why; cover it in acceptance criteria. -->

## Risks and failure modes

## Acceptance criteria and high-level workflow

<!-- Retain any selected links under their own Product context heading. -->

## Implementation detail
<!-- Architecture, placement, data flow, errors, testing, and other implementer detail. -->

## Deferred scope
<!-- Canonical ledger: what, why, reconsideration condition, intended fit if known.
     Omit when nothing is deferred. -->

## Implementation guidance
```
