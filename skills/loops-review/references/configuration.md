# Review configuration, change classes, and scoped confirmation

Loaded from loops-review when you edit `loops.json → review`, or when a CLI message names
configuration, classes, alternatives, personas, profiles, or confirmation scope. Driving
an ordinary review never needs this file. Configuration is validated at load and fails
closed with a named error.

## Explicit Antigravity review

On Linux with a working local OS keyring login, append
`--reviewer antigravity --model gemini-4-neon-high` to `start` or `draft-start`.
Use the exact ID from `agy models`. Supported suffixes are `low`, `medium`, `high`
and `xhigh`. Omit `--effort` or match the suffix. Use an absolute `AGY_BIN` to
override the CLI on PATH. This needs no T3 provider, setup or automatic fallback.

Code review runs in the current worktree using the local CLI profile and
`--sandbox`. Use it only in trusted checkouts. The prompt requests read-only
inspection of the committed Git ranges. The CLI can still write files and
read local configuration. DCL rejects a changed HEAD or dirty worktree after
the pass, excluding ignored files and `.reviews/`. These checks cannot detect
changes to Git configuration, hooks or other refs, a branch switch at the same
commit, writes outside the repository or edits reverted before the check. Inspect any
unexpected changes before retrying. Caller citations are checked against
known paths, not proof that the reviewer read every file.

Drafts stay tool-free in a private home. A synthetic denied completion checks
the hook before sending draft content. The encoded request limit is 2 MiB.
Each invocation has five minutes, with separate limits of 30 seconds for model
discovery and 60 seconds for the draft denial probe. Incomplete results and
denied actions fail the attempt. No failed attempt consumes a completed round.

A code retry keeps the saved pass selections. A failed explicit draft pin survives
only for the same round and identical draft and intent. Supply a new reviewer and
model to switch the entire attempt. For fresh rounds omit the override to return
to configured routing. Draft status remains advisory.

## Schema

Set `loops.json → review` in the data repo:

```json
"review": {
  "reviewer": "claude",
  "model": "<optional model id>",
  "effort": "<optional effort>",
  "alternatives": [
    {"when": {"harness": "codex", "model": "gpt"}, "reviewer": "claude", "model": "opus", "effort": "high",
     "personas": {"confirmation": {"model": "sonnet"}}}
  ],
  "maxRounds": 5,
  "auditPasses": ["diff", "integration", "adversarial"],
  "metadataPaths": ["docs/landing-state.md"],
  "confirmation": "full",
  "classes": [
    {"name": "bookkeeping", "match": [".reviews/**", "BOARD.md"], "waivablePriorities": ["P3"]},
    {"name": "coordination-prose", "match": ["OUTBOX.md"], "waivablePriorities": ["P2", "P3"],
     "guidance": "Report only factual errors, broken references, and contradictions with reviewed behavior; no wording improvements."}
  ]
}
```

| Key | Meaning and default |
| --- | --- |
| `reviewer` | Installed `codex`, `claude`, `cursor`, `grok`, `opencode`, `kiro`, or `antigravity` CLI. `bun run setup` detects installed CLIs and offers configuration. |
| `model` | Required for Antigravity. Other adapters default to the CLI model. |
| `effort` | Optional; forwarded by every reviewer except Cursor and Antigravity (OpenCode receives it as `--variant`). Cursor does not support effort in alternative-selected tuples. |
| `alternatives` | Ordered reviewer replacements selected by literal, case-sensitive implementer identity prefixes; no match keeps the default tuple. |
| `maxRounds` | Positive integer; defaults to 3. |
| `auditPasses` | Non-empty subset of the three example passes; defaults to all three. |
| `metadataPaths` | Safe repo-relative exact paths or recursive `directory/**` patterns for landing bookkeeping; omit when none. |
| `classes` | Optional policy waivers (below). |
| `confirmation` | `"full"` by default; `"scoped"` narrows eligible confirmation rounds (below). |
| `severityFloor` | Optional (`"round-2-plus"` or `"all-rounds"`); may produce P2/P3 notes that need no decision or obligation (`residual_notes=n` in `status`). |
| `terminalRejection` | Optional; rejected P2/P3 findings need no clean confirmation round. Rejected P0/P1 still do. |
| `capExit` | Optional; `status` may pass at the cap with only P2/P3 residual obligations (loops-review `references/cap-and-escalation.md`). |
| `testBackedCapExit` | Optional, off by default; permits the test-backed cap exit (same reference). |

Apply configured exceptions only.

The keys above may be overridden under `projects.<name>.review`: fields merge, but lists
replace wholesale (an override of `classes` or `alternatives` supplies its complete set;
`alternatives: []` disables inherited alternatives). The project is resolved by matching
the reviewed checkout to `projects.*.repo`, never by item slug. Profile definitions
(`review.profiles`) are global-only; a project may select one with `review.profile`. The
CLI refuses a mid-review profile change; supersede the base to change it.

Alternatives combine fields inside one `when` with AND, use separate entries for OR, and
stop at the first match. `when` accepts non-empty `harness`, `model`, and `effort`
prefixes. A selected alternative replaces reviewer, model, and effort across every active
persona; omitted model or effort uses the selected adapter's default. Its optional
`personas` map, keyed by pass name (`diff`, `integration`, `adversarial`, `confirmation`),
overrides that tuple for the named pass only, field by field. `--reviewer`, `--model`, and
`--effort` override the final selection field by field for one run.

A retry of a failed attempt reuses that attempt's saved pass tuples, so a configuration
edit does not change its reviewer; explicit reviewer, model, or effort flags still
override and are recorded as intentional changes. A new logical round resolves the
current alternatives again.

### Subscription exhaustion

Optional on a matched alternative, for both code and draft review:

```json
{
  "when": {"model": "writer-"},
  "reviewer": "claude",
  "model": "primary",
  "effort": "medium",
  "personas": {"confirmation": {"model": "confirmation-model", "effort": "high"}},
  "onQuotaExhausted": {
    "reviewer": "opencode",
    "model": "opencode-go/standard-model",
    "effort": "high",
    "contributor": {
      "projects": ["daybook"],
      "reviewer": "opencode",
      "model": "opencode-go/example-contributor"
    }
  }
}
```

Replace the example IDs with installed models. The first matching alternative alone can
authorize a switch. An explicit reviewer, model or effort flag pins the selection. A
Claude first-party subscription error with the structured `usage_limit_reached` code, or an
Antigravity provider diagnostic explicitly reporting usage-limit exhaustion, can switch a primary pass on usage exhaustion.
Antigravity alternatives may use a Claude `onQuotaExhausted` tuple with optional `personas`
model and effort overrides. An explicit Antigravity sign-in failure also uses that
configured Claude fallback and records `login_unavailable`. This does not grant
fallback to pinned reviewers. Generic rate limits do not authorize a switch.

For inherited Claude alternatives, set global `review.claudeFallback` to
`{"reviewer":"antigravity","model":"gemini-4-neon-high"}` to opt into a single
Neon fallback. A project alternatives list replaces inherited routes. An explicit
route fallback takes precedence. Older readers keep the Claude primary and ignore
the new global field. Upgrade the runner before relying on automatic fallback.
An individual Claude alternative may instead use the same target directly in
`onQuotaExhausted` on updated readers. Only confirmed subscription exhaustion
or the structured Claude CLI logged-out result (`no_credential`) can switch
Claude to Neon. Login failure cannot switch Claude to OpenCode. On platforms
without Neon support the fallback cannot complete the review.
Separately, on macOS, an unpinned Antigravity selection uses its configured Claude fallback because
the Neon adapter requires Linux; switch evidence records `unsupported_platform`. Generic throttling, invalid output and coverage failures still fail.
An eligible Antigravity pass retries one timed-out review immediately with the same inputs.
A second consecutive review deadline switches to its configured Claude fallback and records
`consecutive_timeouts`. Model discovery and isolation probe timeouts still fail.
One switch per affected pass keeps the same inputs and round. A fallback failure ends the
attempt. Evidence names both selections. A code retry keeps the last attempted tuple and
any unspent saved eligibility. A fresh logical round resolves the configured primary again.

Contributor endpoints allow training on review data. Omit `contributor` to disable this
route. Listing a project declares its committed and proposed code shareable. Drafts always
use the ordinary fallback. Implementation and confirmation require a unique registered
checkout and an exact blob match in the published integration tree for every supplementary
document, prior note, serialized obligation and guidance entry. Keep the local
`refs/remotes/origin/<integration-branch>` current. A private item alone ordinarily rules
out Contributor. Missing proof, unsupported trees (including symlinks), an unavailable
isolated view or missing Go credentials select the ordinary fallback before launch.
The isolated reviewer reads only materialized committed files and prepared diffs, with
portable context labels, a fresh home and only the Go account. A pinned Contributor pass
fails if no longer eligible. There is no third attempt or automatic billing change.

## Contributor as the first reviewer

Only with explicit consent for training on the project's committed tree and proposed
diffs, set `projects.<id>.contributorPrimary` to the exact
`opencode-go/<model>-contributor` ID. Set that project's `review.alternatives` to
one Claude entry with a model and optional effort, without persona overrides or
another fallback. Its `when` selects which implementations use Contributor first.
Removing the project field restores the Claude route. Older clients use Claude.

This opt-in works without a remote. The isolated view omits the tracker item and
its reference. Supplementary inputs must match committed blobs at the reviewed
head. Drafts, unsafe snapshots, missing credentials and failed Contributor calls
use the configured Claude reviewer once in the same round. The private reviewer
receives the original context. A rejected verdict during coverage validation still
fails the attempt. Explicit pins get no automatic switch.

## Change classes and policy authority

Classes waive eligible findings, never files or whole review ranges. With no configured
class, every finding needs a decision and every changed file is reviewed.
`waivablePriorities` lists the waivable priorities; optional `guidance` steers the reviewer
but enforces nothing. Priority belongs to the independent reviewer.

**Draw classes by function, never by extension.** Ask: *would an error change what a
person or machine does next?* If yes, the surface takes full review: code, scripts,
machine-read config, and executable prose such as runbooks, specs, skills, and procedures.
Only record-keeping output is waivable: review evidence, derived boards, logs. Never put
`**/*.md` or `docs/**` in a class, and never put a rule file (`AGENTS.md`, `CLAUDE.md`,
`skills/<name>/SKILL.md`) in one: their prose directs action. The configuration validator
does not refuse these, so this rule is yours to keep.

`waived-by-policy` needs `--class <name>`, a file anchor matching that class, and a
priority it permits; when several classes match, every match must waive that priority.
The CLI refuses otherwise. A waiver says this surface does not warrant another round at
this priority; it does not say the finding is wrong.

Pass the same `--data-repo` (or `LOOPS_DATA_REPO`) used at `start`; `waived-by-policy`
and `delegated-follow-up` require it. The first round binds policy authority to the
canonical data-repo root and resolved project, permanently. `disposition` and `status`
refuse waivers from another repo or project, or with missing authority, and revalidate
every waiver against the resolved configuration at every gate: narrowing or removing a
class invalidates earlier waivers. Apply the owner's configured waiver authority; never
invent your own.

## Scoped confirmation

`review.confirmation: "full"` keeps every confirmation round's review on the whole range.
With legacy `auditPasses`, every configured pass reruns over it. Under personas, every
full confirmation round after an epoch's first runs the round-1 personas over the whole
range (and any base delta), each required to cover every hunk, beside the confirmation
persona, which reads the same range and reports coverage of what it inspected. The
full-range set is the personas scheduled for the round plus the round-1 ones; a
base-delta round without obligations leaves the diff persona out of it unless no other
persona remains.
With no persona but confirmation, confirmation covers the whole range completely itself.
A scoped-eligible round widened back to full (below) runs the same way, except that
confirmation, beside the full-range set, reads only the fix delta.
`"scoped"` applies only when the previous round has every finding decided, only
remediation obligations remain, and there is a fix delta; the CLI then runs only the
obligation-classifying pass on that delta, skipping integration and adversarial passes,
and records `scope: "remediation-range"`. It no longer looks for regressions outside the
fix delta: never claim coverage the round did not obtain. Under personas, an eligible
round widens back to full, recorded as `scope: "full-widened"`, when an open obligation
is P0 or the fix delta touches more files than the previous round reviewed.
