# Review workflows

The bridge keeps one Claude session and one persistent Codex thread paired to a
feature name. Use one feature name for one task, and create a new name for
unrelated work in the same application.

## CLI help

Use `just reviewer -- help` to list commands and `just reviewer -- watch --help` for command options and examples.

In a terminal, omit the feature from `just report`, `just watch` or
`just review-options --interim skip` to select a pair with Up/Down and Enter.
Esc or Ctrl+C cancels. Scripts, redirected output and JSON require a feature.

## The normal review loop

1. Give Claude the product or implementation task.
2. Claude produces a design, implementation, or verification handoff.
3. Its Stop hook starts a read-only review in the paired Codex thread.
4. Inspect the review and run `$bridge-publish` or `$bridge-cancel`.
5. Continue the workstream; manual mode remains armed for the next handoff.

Codex treats the worktree as authoritative. Claude's latest message is a handoff,
not a substitute for reading repository instructions, specifications, code,
tests, and diffs.

## Review modes

### Manual

Fresh installations default new workstreams to manual mode. An instance can
instead persist `manual`, `auto`, or `off` with `reviewer default-mode <mode>`
or by editing `defaultMode` in `bridge.local.json`. This affects only previously
unseen feature names; existing workstreams keep their stored modes. Default
automatic mode is unlimited.

In manual mode, every Claude Stop starts a review. Final handoffs remain held
until you make a decision:

- `$bridge-publish` sends the completed review, or your edited selection, to
  Claude.
- `$bridge-cancel` releases Claude without feedback.

Both decisions leave manual mode armed. A held Stop can remain open while you
read or discuss the review; the hook response streams without polling.

### Notification profiles

Run `just notifications` to see this instance's profile. Changes apply immediately.

| Command | Desktop alerts |
|---|---|
| `just notifications critical` | Standby, round limits, control errors, undelivered continuations and failed reviews (including pulls). Manual approvals and Claude questions stay silent. |
| `just notifications attention` | Default. Adds manual and once approvals, automatic decisions needing you, queued revisions and Claude question advice or its absence. |
| `just notifications all` | Also announces automatic recovery and successful pulled reviews. |
| `just notifications off` | Silence all alerts. |
| `just notifications on` | Restore the last enabled profile. |

Upgrades default to `attention` unless disabled or configured. Automatic passes,
unattended successes and silent interim deferrals stay quiet in every profile.
Filtering never releases a held review.

Alerts show the workstream, action and optional wait time. Windows (including
WSL via PowerShell), macOS `osascript` and Linux `notify-send` are best effort.
Failures are logged without affecting delivery. Clicks do not focus terminals.

### Approval reminders

`just reminders` shows this instance's interval and profile. Append a whole
number (1-1440 minutes), `off` to stop repeats or `default` to restore 10 minutes.
Each held review gets up to three reminders under its original alert category.
Dashboard details show the wait, count and next alert. Unmuting starts a full
interval. Manual and once counts survive restarts.

### Once

`$bridge-once` arms only the next review. After you publish or cancel that
checkpoint, the bridge returns to off mode.

### Automatic

`$bridge-auto` keeps automatic review armed with unlimited unattended rounds.
Pass a positive integer, such as `$bridge-auto 2`, to bound unattended revision
or continuation deliveries per cycle. Each checkpoint ends in one of four
outcomes:

- `pass` releases a complete and clean workflow;
- `pass_continue` resumes one concrete next action that the user already
  authorized;
- `revise` returns actionable findings to Claude;
- `needs_user` pauses for a decision or unavailable required validation.

The reviewer records unfinished work in `openItems` for every automatic
decision. The broker accepts `pass` only with an empty list. Open items appear
in `just report` alongside the decision.

```mermaid
sequenceDiagram
    actor U as You
    participant C as Claude Code
    participant B as Local bridge
    participant R as Codex reviewer

    U->>R: $bridge-auto
    R->>B: Arm automatic mode

    loop Until pass or user decision (optional per-cycle unattended limit)
        C->>B: Stop with a completed handoff
        B->>R: Start a read-only review
        R->>R: Inspect the handoff and current worktree
        R-->>U: Show the Markdown review
        R->>B: Record the checkpoint decision
        B->>B: Update the live session report

        alt pass
            B-->>C: Allow Stop with a fixed success status
        else pass_continue
            B-->>C: Continue only the already-authorized next action
            C->>C: Continue the workflow
        else revise
            B-->>C: Return actionable findings
            C->>C: Challenge or adapt, then revise
        else needs_user or unattended limit
            Note over U,C: Claude remains held for your decision
            U->>R: Publish, edit, or cancel
            R->>B: Resolve the latest checkpoint
            B-->>C: Deliver feedback or release without it
        end
    end
```

Here, `loop` marks the part that can repeat and `alt` shows the mutually
exclusive decision outcomes.

Revision and continuation share the configured unattended-round counter. With
no argument the counter is unlimited; a positive integer limits how many such
deliveries may occur before the bridge pauses for the user. The bridge cannot
use continuation to create authorization or broaden the task. A final pass or a
human publish or cancel decision resets the unattended counter without
disarming automatic mode.

### Standby and resume

`$bridge-standby` puts armed auto reviews on standby. Claude continues, held Stops
are released without feedback, and the bridge collects prompts, completed
handoffs, structured questions, and available answers. Reviews, question advice,
and queued feedback stop. Repeating standby is safe and changes usage-limit
standby into manual standby, cancelling retries.

`$bridge-resume` delivers captured context chronologically to the paired Codex
thread, then creates one fresh review of the latest handoff against the current
worktree. Large events are split into bounded batches; originals are retained.
Earlier handoffs are history, so obsolete fixes are not replayed as separate
reviews. Catch-up consumes no round and preserves the auto counter and limit.

Resume is asynchronous. `$bridge-status` reports activity, reason, backlog
counts, journal size, capture gaps, and retry deadline. Resume does not submit a
Claude prompt: unheld revisions attach to your next prompt and unheld
continuations require the usual publish/cancel decision. Empty or prompt-only
backlogs re-arm auto without inventing a checkpoint.

Confirmed Codex usage exhaustion enters standby with the failed handoff and auto
settings preserved. Future reset times from exhausted windows in the default
Codex bucket schedule recovery; when both windows are exhausted, the later reset
is used. Failed scheduled attempts have an exponential backoff floor (one minute
through fifteen minutes, plus jitter) and stop after five consecutive attempts.
An unknown, stale, or unrelated-bucket reset requires manual resume on initial
exhaustion. After a scheduled retry hits the limit again, the bridge uses
backoff alone if no usable reset is available. Temporary
throttling, login errors, empty responses, and unknown failures keep the existing
generic fail-open behavior rather than being classified as usage exhaustion.

The journal covers successfully received hooks while the broker is available,
not Claude's full transcript. Prompt and Stop payloads lack reliable retry IDs,
so identical text remains distinct. Questions/answers deduplicate by session and
tool-use ID when available. A targeted `PostToolUse` hook captures question
results; answers are never submitted back to Claude's UI. Re-run setup after
updating to install that hook.

Interrupted catch-up and lost broker-owned auto checkpoints return to standby
after restart for explicit recovery. Missing/corrupt history blocks resume and
surfaces a gap. Private history lives in `runtime/context/<feature>.jsonl`,
separate from ephemeral reports, and is not automatically evicted. For cleanup,
stop the broker, archive as needed, and remove a retired feature's journal and
matching `runtime/state.json` pair entry together. This permanently removes its
pairing/history. Never remove a live journal alone: cursors protect against
silent loss. Use a new feature name for fresh work.

Off cancels retries and retains an unfinished standby backlog. Changing modes
does not replay it; re-arming auto with unfinished recovery requires resume.
Off-mode activity still retains only the latest handoff and is not appended to
the auto journal.

### Background work and interim Stops

Claude Code 2.1.145 and newer includes its in-flight background commands,
subagents, monitors, workflows, teammates, cloud sessions, and MCP tasks in the
Stop-hook input. The bridge marks such a Stop as interim and asks Codex to
inspect any completed parallel work that is already reviewable:

- actionable material findings follow the normal manual, once, or automatic
  delivery flow;
- a required choice follows the normal needs-user flow;
- otherwise Codex records a silent deferral, and Claude receives no feedback
  whose only purpose is to tell it to keep waiting.

Deferral keeps the selected mode armed, does not consume once mode, and neither
increments nor resets the automatic round counter. Scheduled cron wakeups are
not treated as background work because recurring schedules must not suppress a
final review indefinitely. If an older Claude Code version omits the structured
background-task field, the bridge preserves the normal review behavior.

`just review-options <feature> --interim skip` saves an opt-in setting for the
pair. In active auto mode, an interim Stop is journaled and released without
starting a checkpoint review. Claude Code displays which background tasks
caused the skip. The bridge attaches the latest skip notice to the next user
prompt alongside any queued review feedback. The first final Stop uses the usual
held review and receives the recorded events as context. Findings on completed parallel
work may therefore wait for the final Stop. Manual and usage-limit standby
still follow their existing resume rules. Use `--interim review` to restore
the default.

While skips continue, `just pairs` shows their count and elapsed time.
The broker emits one `interim-stalled` event per streak with the latest task
labels after three skips or ten minutes, whichever comes first. The timer
can fire after a single skipped Stop. Configure the thresholds per pair with
`just review-options <feature> --interim-stall-skips <count> --interim-stall-minutes <minutes>`.
Set either threshold to `0` to disable it. Use
`just watch <feature> --until interim-stalled` to wait for the alert.
A reviewable Stop or a different Claude session clears the streak.

When a Stop is skipped or the bridge delivers feedback directly to a held
Stop, it expects another Claude handoff. If no progress is observed for ten
minutes, the broker emits one `pair-idle` event and `just pairs` shows when the
wait started. An idle alert signals missing progress and can also appear during
a long-running turn. A new Claude prompt or checkpoint clears the wait.
Standby, completed workflows, and checkpoints waiting for the user are excluded.
Use `just review-options <feature> --idle-minutes <minutes>` to change the
threshold or set it to `0` to disable alerts.

`just watch <feature> --until pair-idle,needs_user,pass` exits on the first
match. Use `--json` for scripts. These three matches also recognize the
corresponding state in the initial snapshot.

### Automatic delivery of queued revisions

Launch or reopen a pair with `just pair <feature> --auto-delivery` and confirm
the local development channel in Claude Code at startup. Claude Code Channels
are in research preview and Team and Enterprise organizations must enable them.
The option applies to that Claude launch and defaults to off.

In auto mode, the channel can start a new Claude turn for a queued revision
after the bridge observes the session is ready. It sends the revision as a
Claude event without typing into the composer. Held Stops keep their existing
direct delivery. Manual publications and unheld continuations keep their
existing user delivery workflow.

The watch feed shows `feedback-dispatch-claimed` when the broker reserves an
automatic send and `feedback-delivered` with `delivery: claude-channel` when
the bridge finds the matching Claude event in the session transcript. A claim
survives broker restart and prevents automatic replay. If a claim remains
unconfirmed, check the Claude transcript. To return remaining feedback to the
manual prompt path, run `just review-options <feature> --delivery next-prompt`.
The broker checks the transcript once more before releasing the claim. Readiness
is based on Claude hooks, so a human turn can still race a channel event.

### Watch pair transitions

`just watch <feature>` prints a snapshot and follows transitions for an
existing pair. Use `--json` for one JSON object per line and `--until paused`
to exit after a future pause. Other event names include `review-finished`,
`feedback-queued`, `feedback-delivered`, `standby-entered`, and
`broker-restarted`. A finished review can be followed by a pause or by queued
feedback. A delivery event records the bridge returning feedback through a hook.

The watch reconnects after broker downtime and replays missed transitions.
Each pair retains its last 256 events across restarts, with no prompt or review
text in the feed. If the cursor falls outside that history, the watch reports
the gap, fetches a fresh snapshot, and continues. With `--json`, the notice has
type `history-gap` and includes the previous cursor as `previousCursor`.
After recovery, `--until` still waits for a future matching transition.

### Live checkpoint report

Reviewer responses remain ordinary Markdown in the Codex terminal. The broker
also keeps an in-memory, per-feature report of every checkpoint created during
its current process, across manual, once, and automatic mode. Pending entries
are updated in place when they complete, are published, cancelled, deferred,
interrupted, superseded, fail, or are released by switching the bridge off. Question
advisories, pulled review-only advisories, and off-mode captures are not
checkpoints and do not appear.

Print the report without adding another model turn:

```text
just report your-feature-name
```

Without Just:

```powershell
.\scripts\powershell\reviewer.ps1 report --feature 'your-feature-name'
```

```bash
./scripts/shell/reviewer.sh report --feature your-feature-name
```

The default report shows a subject derived from the first meaningful line of
the initial request and includes complete Codex responses, but hides the rest
of that request and the Claude handoffs. Pass `--full` to either platform
command, or run `just report your-feature-name --full`, to include the complete
initial request and those handoffs. Checkpoint history is available only while
the bridge server is running and is discarded on shutdown. Changing modes does
not reset it; the initial request remains the paired workstream context.

### Off

`$bridge-off` disables Stop interception and structured-question advice. If a
Stop is currently held, turning the bridge off releases it without feedback.
The bridge retains only the latest completed assistant handoff it bypasses so
that it can be pulled later; it does not retain or parse Claude's transcript.

## Pull a handoff missed while off

Use `$bridge-pull-review` for a one-off, read-only opinion in Codex. It works
without changing off mode, creates no checkpoint or automatic decision, and
cannot publish or queue feedback for Claude.

Use `$bridge-pull-queue` when the result should re-enter Claude's workflow. It
creates a one-off checkpoint without changing the persistent mode. Off, manual,
and once produce the usual publish-or-cancel checkpoint. In off mode, review,
publication, cancellation, and delivery all leave interception off; cancellation
queues no feedback. Auto
uses its existing pass, revise, continuation, and needs-user decisions and round
limit. The pulled checkpoint is not connected to a held Stop, so revision
feedback or an approved continuation is attached to Claude's next
user-submitted prompt. After that prompt, normal automatic interception can
continue unattended if already armed. New off-mode handoffs update the capture
without replacing the pending pulled checkpoint or its queued feedback.

Each command can process a captured handoff once, independently: a review-only
pull does not prevent one later queue pull of the same handoff. A newer off-mode
Stop replaces the captured handoff and makes both commands available again.
Structured questions and partial turns are not pull candidates.

## Bridge commands

| Command | Purpose |
| --- | --- |
| `$bridge-init-policy` | Create or refresh the private application review policy. |
| `$bridge-init-tools` | Curate and approve application-specific validation tools. |
| `$bridge-manual` | Review every completed Claude handoff with human approval. |
| `$bridge-once` | Review only the next completed handoff. |
| `$bridge-auto [rounds]` | Arm unlimited automatic review, or bound unattended deliveries per cycle with a positive integer. |
| `$bridge-standby` | Keep auto armed and collect context without review feedback. |
| `$bridge-resume` | Catch up context and review the latest handoff. |
| `$bridge-off` | Disable interception and question advice. |
| `$bridge-pull-review` | Review the latest off-mode handoff for the user only. |
| `$bridge-pull-queue` | Review the latest off-mode handoff for next-prompt feedback without changing mode. |
| `$bridge-status` | Show mode, pairing, pending checkpoint, and recovery state. |
| `$bridge-publish` | Publish the latest completed checkpoint review. |
| `$bridge-cancel` | Release the latest checkpoint without feedback. |
| `$bridge-force-publish` | Queue explicit feedback in manual or active auto mode with no pending checkpoint. |
| `$bridge-discard-message` | Remove the exact queued explicit message without affecting checkpoints. |

Published feedback is advisory. Claude is instructed to challenge or adapt it
against project evidence rather than accept it blindly.

## Structured question advice

When Claude calls `AskUserQuestion`, the bridge mirrors the structured question
and choices into the same Codex thread for read-only advice. Claude continues to
wait in its own question UI. Discuss the recommendation in Codex, then personally
submit the final selection to Claude.

Question advisories are not checkpoints and cannot be published. If Codex is
busy, advice is queued; a later Claude Stop discards obsolete queued advice and
prioritizes the newer review.

## Checkpoints and newer handoffs

Only one unpublished checkpoint can be current for a feature. If Claude finishes
again while a review is pending, the newer checkpoint wins: the bridge releases
the obsolete Stop, interrupts the obsolete review, and reassesses the current
worktree. Publish and cancel operations require the exact latest checkpoint, so
stale decisions are rejected.

## Status and recovery

`just dashboard` refreshes every two seconds and reconnects automatically.
Use arrows to select or scroll, Enter for details, R for checkpoint metadata,
D for diagnostics, Esc to return and Q to quit. Redirect for one snapshot.

Run `just doctor [feature]` to check setup, broker health and optional pair
state without starting agents. Failures exit 1. Warnings include recovery advice
and preserve success. Use `$bridge-status` in Codex for routing IDs and queues.

Add `--json` to `just doctor [feature]`, `just pairs` or `just report <feature>`
for checks, pair summaries or checkpoint metadata. JSON reports include the
initial request, handoffs and responses only with `--full`.


Interrupting the active Codex review cancels only that checkpoint and releases
Claude without publishing partial output. It resets the current automatic
round cycle while leaving manual or automatic mode armed; once mode turns off.
Confirmed auto usage exhaustion enters standby with the handoff preserved. Other
failed or empty reviewer turns still fail open and disarm the bridge.

Normal checkpoint publication uses `$bridge-publish`. Use `$bridge-force-publish`
for explicit interactive feedback when no checkpoint is pending, including after
an automatic pass, continuation, deferral, cancellation, or a manually pasted
handoff. It accepts manual or active auto mode with status idle, passed, or
waiting-claude, and preserves the selected mode, round count, and round limit.
An existing feedback queue must be delivered or explicitly removed first.

One explicit message can be queued at a time. It survives newer Claude handoffs
and broker restarts and is attached once to Claude's next user-submitted prompt;
it does not interrupt a running Claude turn. If automatic feedback is also queued
later, both are delivered, with the explicit message labeled by publication time
and assessed against the latest work. Standby and catch-up preserve the explicit
message but pause its delivery; resume first before publishing another message.
Status shows its ID, time, short preview, and delivery state. Use
`$bridge-discard-message` to remove that exact message. Switching the bridge off
also discards it and reports its ID. Checkpoint cancellation does not remove it.

After building, `node scripts/force-publish-live-smoke.mjs` uses real Claude and
Codex capacity in a disposable instance to test queued feedback across Stop and
restart, delivery and discard. Logs stay in ignored `runtime/force-publish-live-*`.
The temporary Codex login copy is removed on exit.

For broker-level diagnosis, inspect ignored `runtime/bridge.log`. See
[Architecture](architecture.md) for routing, concurrency, persistence, and the
security model.
