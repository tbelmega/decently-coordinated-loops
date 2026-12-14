---
name: loops-dispatch
description: Use when the owner asks you to set yourself up for dispatch duty or periodic dispatch; configures this session as a recurring unattended-pickup dispatcher, and inspects or stops one that is already running
---

# Dispatch duty

A **dispatcher** is a long-lived session holding a recurring job that fires the
loops-pickup prompt on a cadence, so unattended work proceeds without the owner
starting each round by hand. This skill performs that setup; loops-pickup defines
what each firing actually does.

Triggers: "set yourself up for dispatch duty", "start periodic dispatch", "what
dispatch is running", "stop dispatch".

Scope: this configures **the current session** as a dispatcher. It does not assign
roles across a roster of harnesses or coordinate other machines.

## 1. Check the harness can do this at all

Dispatch needs a recurring scheduler that fires the pickup prompt for this session.
Use only what your harness genuinely provides; never simulate a scheduler by sleeping,
polling in a loop, or promising to "remember" to wake up. A harness without one
cannot hold dispatch duty: say so plainly and stop, so the owner can put the duty on
a harness that can.

Claude Code provides session-bound cron (`CronCreate`/`CronList`/`CronDelete`) that
re-enters this conversation. Grok Build provides an interval scheduler
(`scheduler_create`/`scheduler_list`/`scheduler_delete`, wrapped by `/loop`); each
firing runs as a detached background subagent that cannot see this conversation, so
the prompt from section 4 must stand entirely on its own, and it has no interval
under 60 seconds. OpenCode and Kiro CLI provide no scheduler, so they cannot hold
dispatch duty.

## 2. Resolve the tuning before registering

In precedence order, lowest first:

1. `loops-pickup/references/periodic-dispatch.md` - the default mechanics and
   failure modes (it stays with loops-pickup; house rules point at it by path).
2. `HOUSE-RULES.md → Dispatch` in the data repo - the instance's cadence, usage-limit
   handling, and stagger policy. **Read it every time; never schedule from memory.**
3. The owner's invocation (a one-off frequency, a stagger offset, or a restriction to
   a single project) overrides the house rules for this session.

If house rules leave `Dispatch` empty or `TODO`, do not invent a cadence. Ask the
owner for one, and offer to record the answer there so the next setup resolves it.

## 3. Express the cadence

House-rule cadences are usually **intervals anchored at setup time** ("every N hours
from the moment of scheduling"). Cron is wall-clock and has no interval primitive, so
convert: take the current hour `h` and emit **exactly `ceil(24 / N)` hours**,
`(h + k*N) mod 24` for `k = 0 … ceil(24/N) - 1`.

```
every 5 hours, set up at 14:23  →  ceil(24/5) = 5 hours
                                →  14, 19, 0, 5, 10
                                →  "23 14,19,0,5,10 * * *"
```

The term count matters: don't step until the values repeat. When `N` does not divide
24 the sequence only repeats after 24 terms; stepping by 5 from 14 walks through
every hour of the day, which would schedule **hourly**, not five-hourly.

### Check the wrap gap before registering

An hour-list repeats daily, so when `24 % N != 0` the final gap of the day is shorter
than the rest: `wrap = 24 - N * (ceil(24/N) - 1)`. Compute it every time; it degrades
badly as `N` approaches 24, and the failure is silent.

| `N` | fires | wrap gap | |
| --- | --- | --- | --- |
| 5 | 5×/day | 4h | fine: 80% of the interval, disclose and proceed |
| 10 | 3×/day | 4h | thin: ask first |
| 23 | 2×/day | **1h** | two firings an hour apart; never register this silently |

Rule: proceed when the wrap gap is at least **half of `N`**, and say the number out
loud in the confirmation. Below half, stop and put the choice to the owner: a
rounded cadence that divides 24, an interval-capable scheduler if the harness has
one, or a firing that no-ops unless `N` hours have actually elapsed since the last
pickup. Do not quietly register the compressed schedule.

**Above 24 hours the conversion doesn't hold at all.** A daily hour-list cannot
express a cadence of a day or longer: "every 48 hours" collapses to a single hour
firing *every* 24. For `N >= 24`, use day-stepping if the harness's cron supports it,
or stop and ask. Registering a job that fires twice as often as authorized is worse
than not registering one.

Three adjustments:

- **Pick an off-minute.** Not `:00` or `:30`; every scheduler on the planet fires
  there. Reuse the setup minute, or nudge a few minutes off.
- **Nudge it earlier, never later.** The hour list includes the setup hour, so a
  minute later in the current hour fires almost immediately: registering at 14:23 with
  `26 14,19,…` fires in three minutes, not in `N` hours. Choosing a minute at or
  before the current one puts the first firing a full interval out.
- **Apply a stagger offset** only if house rules ask for one. Some instances
  explicitly waive staggering; don't add it unasked.

An immediate first pickup is a legitimate thing to want; the owner asking for
dispatch duty often wants work starting now. Make it a decision, not an accident:
either start that first pickup deliberately and say so, or keep the first firing a
full `N` hours out.

Exactness is approximate by nature: jobs fire only while the session is idle, so a
pickup still running at the next fire time pushes it out. Don't design around
precision the mechanism doesn't have.

## 4. Compose the pickup prompt

Start from this prompt. Every firing must re-derive its
state from the board, so the prompt carries no context from this conversation beyond
the standing restrictions:

> Periodic dispatch: pick up the next available piece of work per the loops-pickup
> skill. You are running unattended: complete the full prior-obligation sweep,
> then perform substantive eligible work in this firing; preflight bookkeeping does
> not complete the wakeup, and only substantial work in progress inherited from the
> previous turn may itself be the substantive outcome. Deliver a change for review
> or refinement per the protocol, babysit any review you open, and resolve landing
> and development-deployment authority from the house rules; never make other
> deployments. Before going idle, publish all durable item and board state, then use
> the harness-supported compaction mechanism described by the dispatcher setup.

If the owner restricted the session to one project, name it in the prompt as a hard
constraint; loops-pickup must then consider only that project's items and treat
everything else as out of scope, even when a higher-priority item exists elsewhere.

### Compact after each firing

Claude Code's `/compact` is a prompt command, not a command the model can invoke as
the final action inside its current response. The recurring pickup prompt therefore
instructs each firing to use `CronCreate` after its work is durable: schedule a
**one-shot** prompt containing exactly `/compact` for the next minute, then finish
the current turn. Scheduled prompts run between turns; if the pickup is still
finishing when the minute arrives, the command waits until that response ends.

Never schedule compaction before updating, committing, and pushing the item/board
state needed to re-hydrate the next firing. Do not create a second recurring job for
compaction; one one-shot per completed firing preserves the required ordering. If
the harness cannot schedule or invoke compaction, say so during setup and omit the
claim that each firing compacts; never simulate support it does not have. Grok's
firings run in detached subagents with their own context, so a Grok dispatcher
omits the compaction step: the dispatcher conversation does not grow per firing.

## 5. Register, then confirm concretely

Register the job, then tell the owner in plain terms:

- the cadence, and the **actual clock times** it will fire (not just the expression)
- the project restriction, if any
- **that the schedule dies with this session:** closing the window silently kills
  dispatch; nothing is written to disk and nothing inherits it
- **the expiry date**, when the harness expires recurring jobs (Claude Code: 7 days,
  after which the job fires one final time and is deleted; Grok Build: 7 days)

The last two are the failure modes that actually bite, and they are invisible unless
you say them out loud. Re-run this skill in a fresh session to renew.

## 6. Inspecting and stopping

- **"What dispatch is running?"** - list the harness's jobs and report cadence, next
  fire time, and expiry. If none, say so; do not infer from this conversation's
  history that a job still exists.
- **"Stop dispatch"** - delete the job and confirm which one. A dispatcher that
  cannot be stopped on request is a bug in the setup.
- **On a hard usage-limit warning mid-run** - finish or park the current item safely
  per loops-pickup, then stop the recurring job and log that you did, rather than
  letting later firings fail against an exhausted budget.

## Central dispatch

Next to this session-timer dispatch, a data repo can run **central dispatch**: the
dispatch program (`bun run dispatch`, no model inside) that a timer on one control host
runs. Each tick claims eligible items the way a session claims work and starts each one
as a job on a **worker**, a host listed in `loops.json → dispatch.workers`; the job
follows loops-pickup → Dispatched item. Absent or `enabled: false`, it starts nothing.

- **Workers and slots are the only capacity.** Each worker takes at most `slots` jobs of
  any kind at once (`kinds` narrows which), and only in a tick where it answers SSH. A
  worker that does not answer keeps every claim it holds and gets nothing new. The control
  host runs no job unless it is listed as a worker itself (an entry without `ssh`).
- **Optional worker roster.** To restrict every dispatch checkout on a controller account,
  create `~/.config/dcl/worker-roster.json` there, for example
  `{"path":"/etc/dispatch/hosts","flags":{"ready":"require","offline":"deny","limited":"ignore"}}`.
  The absolute path names a local text file. Each active line is an SSH destination
  (`local` for the controller), a unique worker host and optional comma-separated flags,
  separated by whitespace, e.g. `agent@worker-a worker-a ready,limited`. Blank lines and
  comments from `#` to end of line are skipped. A host must match its exact destination, carry
  every required flag and no denied flag. Declare even ignored flags. Duplicate hosts or
  destinations, unknown flags, unreadable rosters and malformed policies stop worker
  operations. Set `dispatch.requireWorkerRoster: true` in `loops.json` after updating the
  controller to refuse worker operations if the policy file itself is missing. Otherwise
  a missing policy leaves the normal worker list in effect. An installed policy always applies.
  The roster can only restrict that list. Comment out a host to prevent probes and hold
  saved claims without contacting it (including in plan and status). Restore its line to
  resume observation. Already launched jobs are not stopped. Standalone pipeline watches
  do not use workers.
- **The kind of work picks the executor** (`dispatch.executors`). Each of `build`,
  `verify` and `merge` takes a T3 thread (`{"type":"t3","lane":"…"}`), Claude Code
  (`{"type":"claude-cli","lane":"claude"}`) or Codex (`{"type":"codex-cli","model":"…"}`).
  Claude uses the named lane's slot and model with `claude -p --permission-mode auto`.
  Choose a Claude model for that lane. Only T3 uses the lane's provider. The worker's
  DCL launcher supervises CLI jobs and keeps private status and logs under
  `~/.local/state/dcl/jobs/`. A stopped item job can resume once by session ID.
  All executors receive the same work message. No executor substitutes for another.
- **Where a start goes:** among workers that take the kind, answer, have the project's
  repository, a ready executor and a free slot (and, for a build in a slotted project, an
  idle worktree slot there), the one with the most free slots, ties in configuration
  order. A merge goes only to the worker named in the item's `execution.host`, and runs
  in the recorded worktree (else the project's primary checkout there) once Git confirms
  it exists; without a recorded host a merge is not dispatched.
- **Commands run through the worker's login shell** (`ssh -o BatchMode=yes <ssh>
  '<shell> -lc ...'`), so `t3`, `claude`, `codex` and `bun` resolve as in a terminal there;
  `t3Bin`, `claudeBin`, `codexBin`, `dclHome` and `shell` per worker override, as command names or
  absolute or `~/` paths. Each worker resolves them itself (symlinks included) before
  running anything and refuses one that lands inside a project repository, any Git work
  tree holding a `BOARD.md` (a data repo), or a root listed in the worker's own
  `~/.config/dcl/guard-roots` (one path per line, `~/` allowed). That file is required on
  every host that runs dispatch commands, the control host included: list the directories
  the host keeps its checkouts in, which no board edit can move. A host without it, or
  with an empty one, refuses every command, as does a host without `realpath` (it must
  follow symlinks); plan shows such a worker as unreachable with a `dcl-guard` reason.
- **Scheduled hunts** (kind `hunt`): for a project with a `loops.json → hunt.<project>`
  block, `enabled: true` and a hunt state file (`hunt/<project>.json`, written by
  `/loops-hunt setup`), a tick uses the block's `lane`. With `dispatch.huntExecutor` set
  to `claude-cli` it starts a Claude job. With `t3` (the default) it starts a thread
  titled `Hunt <project> [<token>]`. The work message runs `/loops-hunt <project>` and names
  the permanent slot dispatch gave it: the worker's first slot of the lane that no board
  item records as its `execution.worktree`. A slot an interrupted firing left dirty or
  unintegrated still counts, since each firing resets its slot. The lane must be a
  configured dispatch lane that no executor uses as its slot tool (a `codex-cli` executor
  uses `codex`; `executors` has no `hunt` entry), and whose name no session uses as its
  slot tool, so its permanent slots belong to the hunt alone; a shared lane, or a worker
  without such a slot of the lane for the project, starts no hunt. It claims and writes no
  board item. It is due `everyHours` after the last start dispatch recorded in its state
  file, longer while it backs off after empty firings, back to `everyHours` once the
  integration branch moved (read in the control host's checkout, else on a worker that has
  the project); one per project at a time; ordered after `verify` and `merge`, before
  `build`; it takes a worker slot and a lane slot like a build and counts toward every
  limit. A worker takes hunts only when its `kinds` lists `hunt` (the default is build,
  verify, merge). The work message goes out only in the starting tick, once,
  after that tick fetched the data repo again and found the hunt still enabled, nothing
  paused, and its lane, worker route and project path unchanged; a later tick ends a hunt
  thread that has no work yet, and a stopped hunt job or thread is dropped, never
  continued or parked.
- **Weekly hunt summary** (optional, see loops-hunt): the first eligible tick from Monday
  09:00 Europe/Berlin through Sunday combines opted-in projects per Slack channel for the
  previous Monday through Sunday. Paused and excluded projects are skipped. Counts use
  completed ledger runs. The report checks item heads and dedicated `[#123]` commit
  trailers on the fetched integration branch, never infers deployment, and changes no
  board or hunt data. A local receipt beside dispatch state skips completed deliveries.
  After an uncertain send the bot looks for its channel/week marker before posting again.
- **Pipeline watch** (optional, `loops.json → pipeline.<project>`): after the revival step
  and before claiming, each tick runs the `statusCommand` of every enabled project whose
  `everyMinutes` (default 10) have passed since its last check, through the control host's
  login shell with `timeoutSeconds` (default 30), never for a paused or excluded project or a
  paused dispatch. The command prints the status contract (`tools/pipeline/pipeline-contract.ts`,
  version 1: per pipeline its latest run's `name`, `runId`, `branch`, `state`, `sha`, and for
  a red run `failedPhase`, `summary`, `logUrl`, `claimedBy`); a failing command or invalid
  output is one `WARN`. Nothing from that output is ever run. Each new red run (pipeline +
  `runId`) that nobody else claimed becomes one item `<project>-pipeline-red-<pipeline>-<short sha>`
  (`idea`, `autonomy: auto`, `spec: waived`), which the `build` kind picks up in the same
  tick; a later red run of the same pipeline and failed phase only adds a line to that
  item's log while it is open, another phase gets its own item. An item no agent has started
  is dropped when a green run of its pipeline contains every red commit it stands for
  (ancestry in the project's checkout on the control host, fetching `origin` when a commit
  is missing; when that fails nothing is dropped). Before every external action (the status
  command, each claim command, each post) the tick fetches the data repo again and goes on
  only while the project is unpaused, not excluded, and its whole `pipeline` block unchanged;
  its writes check the same on the tree they fetched. Its
  commits end in `(pipeline watch)` and start no quiet period. After filing, `claimCommand` runs once per new
  item with `{pipeline}`, `{sha}`, `{run}` and `{item}` shell-quoted. An item stays watched
  until it is `tested` (or later), dropped or gone; once `merged` it takes no more red runs,
  so a red run after the merge files a new item. With `slack` (`channel` ID, `tokenFile`),
  each item gets one thread: `detected` opens it when the item is filed ("Pipeline failure
  detected, agent is investigating." with the run's facts); replies follow, each at most
  once: `fixing` when the item's `## Pipeline handling` says `decision: fixing` (naming
  `execution.host`/slot, else the assignee), `handoff` when the item is `blocked` (also shown
  in the channel, with the agent's hand-off summary, else the item's `next-step`), `fixed` at
  `tested` (it names a green run only when the current status has one that contains the fix,
  else it says the fix was verified on one), `resolved` when the watch drops it. Each event is recorded `pending` with its text
  in `pipeline/<project>.json` first, then posted (the bot's own messages, in the thread for a
  reply, are searched for the marker line first, so an uncertain post is not repeated), then
  recorded `posted`; a failed post is retried next check, and a reply waits until its thread
  is known. Before posting, anything shaped like a secret (cloud key IDs, Slack and GitHub
  tokens, bearer tokens, `password=`/`secret=`/`token=`/API key values, private key blocks,
  credentials in URLs) becomes `[redacted]`; a text longer than one message goes out as at
  most three replies, then is cut with "(summary shortened)". Of the status command's
  `summary` only one line is posted. `cli-dispatch.ts watch --host <name>` runs only this step,
  under the tick's lock, fetch and authorization rules, and starts, probes and records no
  dispatch work, so a short timer can run it between ticks. What counts as low-risk is the
  owner's `HOUSE-RULES.md → Pipeline watch`, which loops-pickup applies to these items.
- **Snooze and revival.** When a dispatched item's run ends with the item in its claimed
  state or back in the one before the claim (a hold, such as a `verify` waiting for a
  deploy), cleanup writes `snoozed-until` = now + `dispatch.snoozeDays` (1 to 3650, default
  7); when it ends `blocked`, or dispatch parks it, also `snoozed-from`: the item's state
  before the claim. An advance clears both. A snooze field the owner changed during the run
  is left as the owner set it; sending a continue writes no snooze. No item is dispatched
  while its `snoozed-until` is in the future or its frontmatter is malformed; a claim that
  dispatch has to end on a malformed item keeps its slot, with a `WARN` each tick, until
  the owner corrects the field. A blocked item is never claimed directly: each tick, before it claims,
  a revival step returns every blocked item that has `snoozed-from`, and whose
  `snoozed-until` is past or absent, to that state, with `next-actor: agent`, no
  `awaiting`, a fresh `next-step` and a log line. A block without `snoozed-from` (set by
  hand, or older than this feature) always waits for the owner. Excluded or paused
  projects, a paused dispatch, and `dropped` items are left alone. A revived item is
  planned as usual in the same tick (supervised builds still wait for the owner). Keep an
  item parked with a far `snoozed-until`, or drop it (deleting both snooze fields).
- **Activity journal.** Every claim, revival and run outcome (advanced, hold, parked,
  interrupted, released, or a hunt's completed) is appended to `dispatch-journal.jsonl` in
  the data repo, in the commit of the board change it belongs to, or in a journal commit at
  the end of the tick. Best effort: a journal that cannot be written is reported as
  `WARN journal` and dispatch goes on. `tools/cli-dispatch-report.ts --since <24h|10d|date>`
  reports any window from it (loops-queues → What central dispatch did).
- **Status by Slack (optional).** `loops.json → dispatch.slack` (`user`: the owner's Slack
  user ID; `tokenFile`: a mode 600 file on the control host with the token of a bot that has
  `chat:write` and its Messages tab on) names who gets a direct message after every run:
  what needs them, moved, was snoozed, revived or started, problems, and failed runs. For it
  the timer runs `tools/cli-dispatch-slack.ts tick --host <name>`, which runs the tick, stops
  it after 25 minutes, and exits with its code; a failed message is only a `WARN slack`.
  `cli-dispatch-slack.ts test` sends a test message. Only the block on the clone's upstream
  branch, as last fetched, counts. Update the control host's DCL before adding the block: an
  older one refuses the unknown key.
- **Entries from before workers** (no `worker` in the state file) run on the control host:
  they are observed until they end, and parked for the owner where they would otherwise
  get work or a continue.

Commands:

- `plan --host <name>` - each worker's probe, what a tick would start where, and why every
  other item would not; changes nothing and never pulls.
- `tick --host <name> [--init]` - observe dispatched threads and jobs, clean up, revive
  expired blocked items, claim, start. Runs in a clone of the data repo dedicated to the program; `--init` once, and
  again only after checking each worker for threads whose title ends with a claim tag
  such as `[d-1a2b3c4d]`, and for CLI job status files, when the state file was lost.
- `status` - dispatched items and running hunts with worker, executor, phase, thread id or job log path,
  item state; worker cooldowns; pause flags.
- `pause [--project <name>] [--note <text>]`, `resume [--project <name>]` - the committed
  `dispatch-control.json`, so a pause can come from any checkout that can push.

**Adding a worker** is a configuration change: give it the project repositories, a DCL
clone outside every project repository (its `tools/dispatch-job.ts` is the launcher; set
the entry's `dclHome`, or export `DCL_HOME` in the worker's login shell, since the
installer does not), `bun`, and the executables its kinds need (`codex`, `claude`, or `t3` with a running T3 Code server). Update the controller and workers before enabling Claude CLI. Confirm the worker login can run the selected model unattended. Add its entry and check
`plan`; then run one supervised `tick` and confirm the job's outcome on the board before
the timer runs unattended. A worker whose job fails for a missing prerequisite (secrets,
credentials, browsers) is removed or its `kinds` narrowed until it is provisioned.

Arming a session timer is unchanged, and "dispatch duty" keeps meaning this skill's
session timer unless the owner says otherwise. Where both run, the pushed claim decides
races; worker slots count only the program's own jobs.
