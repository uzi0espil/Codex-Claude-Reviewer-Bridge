# Claude-Codex Review Bridge

**Give Claude Code an independent Codex reviewer while you stay in control of
what gets sent back.**

The bridge pauses completed Claude Code handoffs, asks a persistent Codex thread
to inspect the real worktree read-only, and lets you publish, edit, or discard
the findings. It also sends Claude's structured `AskUserQuestion` prompts to
Codex for a second opinion while Claude waits for you to answer. Each application
gets its own isolated reviewer home, so policies, memories, credentials, and
sessions never mix between projects.

[![CI](https://github.com/uzi0espil/Codex-Claude-Reviewer-Bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/uzi0espil/Codex-Claude-Reviewer-Bridge/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/claude-codex-review-bridge)](https://www.npmjs.com/package/claude-codex-review-bridge)
[![GitHub release](https://img.shields.io/github/v/release/uzi0espil/Codex-Claude-Reviewer-Bridge)](https://github.com/uzi0espil/Codex-Claude-Reviewer-Bridge/releases)
[![License](https://img.shields.io/github/license/uzi0espil/Codex-Claude-Reviewer-Bridge)](LICENSE)
![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)

[Getting started](docs/bootstrap-an-application.md) ·
[Review workflows](docs/review-workflows.md) ·
[Architecture](docs/architecture.md) ·
[Security](.github/SECURITY.md) ·
[Contributing](.github/CONTRIBUTING.md)

## Why use a separate reviewer?

An agent reviewing its own work can repeat the assumptions that caused a defect.
Copying handoffs into a second chat loses project context, while a fully
automatic agent loop can act before you have evaluated its advice.

The bridge gives you:

- **Independent review.** Codex checks Claude's handoff against repository
  instructions, specifications, code, tests, and the current diff.
- **Persistent context.** One Codex thread follows each workstream instead of
  starting from a pasted summary every time.
- **Human-controlled feedback.** Manual mode holds Claude until you publish or
  cancel the review; automatic mode is explicit and can be unlimited or bounded.
- **A second opinion on decisions.** When Claude asks a structured question,
  Codex reviews the choices and advises you; only you answer Claude.
- **Project isolation.** Every application has a sibling reviewer with its own
  Codex home, policy, credentials, state, memories, and sessions.
- **Evidence-driven checks.** Reviews can use live web research, optional
  Playwright browser inspection, and user-approved validation tools discovered
  from the application's actual languages, manifests, CI, scripts, and Compose
  configuration.

## How it works

Manual mode adds two independent checkpoints to the normal Claude workflow:
advice when Claude needs your decision, and a review gate when Claude considers
its work complete.

```mermaid
sequenceDiagram
    actor U as You
    participant C as Claude Code
    participant B as Local bridge
    participant R as Codex reviewer

    U->>C: Describe the task
    opt Claude needs a decision
        C->>B: AskUserQuestion with choices
        B-->>R: Request an independent opinion
        R-->>U: Recommend an option with reasoning
        Note over U,C: Claude still waits for your answer
        U->>C: Answer in Claude's question UI
    end

    C->>B: Stop with a completed handoff
    Note over C,B: Claude is held at the manual review gate
    B->>R: Review the handoff and current worktree
    R->>R: Inspect instructions, diff, code, and tests
    R-->>U: Present findings in the Codex terminal

    alt Publish all or edited findings
        U->>R: $bridge-publish
        R->>B: Publish the latest checkpoint
        B-->>C: Deliver approved review feedback
        C->>C: Challenge or adapt the findings
    else Discard the review
        U->>R: $bridge-cancel
        R->>B: Cancel the latest checkpoint
        B-->>C: Release without feedback
    end
```

In the diagram, `opt` marks an optional interaction and `alt` groups mutually
exclusive outcomes.

Question advice never answers Claude automatically: Claude remains in its own
question UI until you personally choose. Likewise, a completed review does not
return to Claude until you explicitly publish it; you may edit the findings or
cancel them entirely.

## Quick start

You need Git, Node.js 22 or newer, and the `claude` and `codex` CLIs. PowerShell
5.1+ and Bash are supported. [`just`](https://just.systems/) 1.52+ is optional.

### 1. Create a reviewer for your application

On Windows:

```powershell
npx --yes claude-codex-review-bridge@latest create `
  --project-root 'C:\dev\MyApp'
```

On macOS or Linux:

```bash
npx --yes claude-codex-review-bridge@latest create \
  --project-root /home/me/dev/MyApp
```

The first interactive installation offers a terminal choice. Pass
`--terminal herdr` to use the Herdr desktop app through `hc`, or
`--terminal auto` for the system terminal. Each instance remembers its choice;
`just terminal herdr` changes it later. If Herdr becomes unavailable, pairing
warns and falls back to the system terminal. See
[terminal selection](docs/bootstrap-an-application.md#choose-a-terminal-for-this-instance).

The default destination is a sibling directory:

```text
dev/
|-- MyApp/
`-- MyApp-reviewer/
```

The npx command is only a bootstrapper. It clones the matching published release
into the sibling reviewer, binds and tests it, authenticates its dedicated Codex
home, and opens guided workflows for a private application review policy and a
curated validation-tool manifest. Detection is advisory; no discovered command
becomes executable until you approve the complete manifest. No reviewer state
remains in the npm cache. Keep the reviewer beside the application, never inside
it.

During tool initialization, you also choose how readiness is established. The
safe default performs static checks and leaves container commands marked as
needing a runtime probe. You may explicitly trust runtime prerequisites globally
or approve fixed, bounded probes for selected tools. Readiness reports preserve
whether each result came from static evidence, user trust, or an executed probe.

### 2. Start a workstream

Run this from the generated reviewer:

```powershell
.\scripts\powershell\reviewer.ps1 start-pair --feature 'api-retry'
```

```bash
./scripts/shell/reviewer.sh start-pair --feature api-retry
```

To create an isolated Claude-managed Git worktree and bind both terminals to it,
reuse the feature name on the pair command:

```powershell
just pair api-retry --wt
```

```bash
./scripts/shell/reviewer.sh start-pair --feature api-retry --with-worktree
```

`--with-worktree` and `--wt` use the feature name as the worktree name.
Use `--worktree <name>` for a different name; it takes precedence over either shorthand.

Claude creates the worktree, and Codex waits for Claude's authenticated
`SessionStart` path before opening its thread. Codex uses that path as its
working root and additional project directory; bridge-injected turns and
approved validation recipes also execute against the worktree. Reuse the same
feature and worktree name to resume the pair. A feature cannot later switch
between the main checkout and a worktree, or move to a different worktree.

Worktrees inherit repository trust, preserving explicit denials.

Several feature pairs can run concurrently in the same reviewer instance:

```sh
just server
just pair api-retry --wt
just pair checkout-ui --wt
just pairs
```

Each feature has its own Claude session, Codex thread, and reviewer connection.
Use distinct feature names and separate worktrees for concurrent implementation;
features launched without `--wt` share the main checkout's files. A second launch
of an already-running participant is rejected. Close that participant before
resuming the same feature. Exiting a Codex terminal cleans up its connection,
pending interactive requests, searches, file watches, and processes without
disconnecting other features. Broken connections are reclaimed by heartbeat.
`just pairs` lists stored features and their reviewer connection states;
`just stop` shuts down the entire instance and all its reviewer connections.

Claude sessions with saved conversation history resume even when the bridge
missed their hooks while unavailable. Startup metadata alone does not mark an
unused session as resumable.

The launcher opens two terminals—or prints their commands when a graphical
terminal is unavailable—one for Claude and one for Codex. Work normally in
Claude. If Claude uses `AskUserQuestion`, its question and choices appear in
Codex for advice while Claude waits for your answer. When Claude finishes,
inspect the read-only review in Codex and choose:

- `$bridge-publish` to send the findings to Claude;
- `$bridge-cancel` to release Claude without feedback.

See [Getting started](docs/bootstrap-an-application.md) for custom destinations,
private template forks, the factory-checkout alternative, authentication
recovery, terminal fallbacks, validation, and updates.

## Choose a review mode

New workstreams use the reviewer instance's default mode, which is `manual` on
new and upgraded installations. Change that default without invoking either
agent:

```bash
./scripts/shell/reviewer.sh default-mode auto
```

On Windows, use `.\scripts\powershell\reviewer.ps1 default-mode auto`. The
accepted defaults are `manual`, `auto`, and `off`; default `auto` uses unlimited
unattended rounds. The setting is stored as `defaultMode` in
`bridge.local.json`, so it can also be edited directly. It applies only when a
previously unseen feature name is first paired; existing workstreams keep their
current mode.

Desktop notifications are enabled by default for completed reviews and other
events that need your attention. Disable or re-enable them with
`reviewer notifications off|on` through either platform wrapper, or with
`just notifications off|on`. Notifications show the workstream name and a
generic next action, never review findings, prompts, or Claude's question text.
They use Windows notifications, macOS `osascript`, or `notify-send` on Linux;
WSL uses Windows notifications when PowerShell interop is available. Delivery is
best-effort and never blocks the bridge. Notification clicks do not focus a
terminal because there is no portable native activation path.

Manage related repositories and worktrees through the reviewer CLI:

```powershell
.\scripts\powershell\reviewer.ps1 folders add E:/dev/related E:/dev/related-wt/feature
.\scripts\powershell\reviewer.ps1 folders list
.\scripts\powershell\reviewer.ps1 tools --project-root E:/dev/related
.\scripts\powershell\reviewer.ps1 permissions
```

`folders remove <path ...>` removes access and its configured tool server without
deleting stored approvals. Folder changes preserve custom model, trust, and
Windows settings; setup and updates preserve the folder list. Each folder gets
its own MCP tool server and separately approved catalog. Run `tools --project-root
<folder>` to identify and approve that folder's commands, including an explicitly
registered worktree. The primary repository keeps its existing manifest; related
folders store manifests and detection below ignored `runtime/review-tools/<id>/`.
Restart the bridge and reconnect Codex after changing folders or approved tools.
Adding a folder does not mark the related project as trusted. Configure its
`projects.<path>.trust_level` separately only when its project-local Codex
configuration, hooks, and rules should be trusted.

`permissions` shows the effective injected review policy and approved tool counts
per folder. Interactive setup uses `on-request`; bridge-injected reviews explicitly
use `never`, meaning no shell escalation prompts. This does not prohibit approved
MCP validation tools: their fixed Git, Docker, Python, and other recipes execute
through the host runner outside the read-only shell sandbox. It does not grant
arbitrary shell commands either. A Docker pipe denial from the shell and a missing
approved Docker recipe are different failures. Check the matching folder's tool
catalog and doctor, and update that catalog when required capabilities are absent.

Every MCP server generated by the reviewer CLI auto-approves its complete tool
surface, with explicit `prompt` overrides for sensitive write operations. This
keeps injected reviews from depending on unavailable interactive prompts when a
server adds tools. Playwright remains optional through `--skip-playwright`.

Change the current workstream's mode from its paired Codex thread:

| Mode | Command | Behavior |
| --- | --- | --- |
| Manual | `$bridge-manual` | Review every Claude Stop; final handoffs wait for your publish or cancel decision. |
| Once | `$bridge-once` | Review the next substantive Stop, then turn interception off after your decision. |
| Automatic | `$bridge-auto [rounds]` | Allow automatic review, revision, or already-authorized continuation rounds, optionally bounded per cycle. |
| Standby | `$bridge-standby` | Keep auto armed and collect Claude context without reviews or feedback. |
| Resume | `$bridge-resume` | Catch up from standby and review the latest handoff. |
| Off | `$bridge-off` | Disable Stop interception and question advice. |

When Claude stops while a background command or subagent is still running,
the bridge marks the checkpoint as interim. Codex can report an actionable
problem in work that is already complete, but otherwise defers the checkpoint
silently: Claude receives no redundant instruction to keep waiting, the mode
stays armed, and no automatic round is consumed. This uses structured Stop-hook
metadata available in Claude Code 2.1.145 and newer; older clients retain the
normal review-every-Stop behavior.

For a pair running in auto mode, opt in to skipping those review turns with
`just review-options api-retry --interim skip`. The first final Stop gets a
review with the captured interim handoffs as context. This delays findings on
completed parallel work until the final Stop. Use `--interim review` to restore
the default.

Start a pair with `just pair api-retry --auto-delivery` to try queued automatic
revisions through Claude Code Channels. Confirm the local development channel
at Claude startup. This preview option works with an organization that enables
Channels. See [automatic delivery](docs/review-workflows.md#automatic-delivery-of-queued-revisions).

Interrupting an active Codex checkpoint releases Claude without publishing the
partial review. Manual and automatic modes remain armed; once mode is consumed
as it would be by an explicit cancellation. Unexpected reviewer failures still
fail open and switch interception off. Those failures generate a notification,
as do completed question advisories, pull reviews, manual or once decisions,
and automatic reviews that pause or require a user prompt. Unattended automatic
progress and silently deferred interim reviews do not notify.

Run `just doctor [feature]` in a regular terminal to check reviewer setup,
broker health, and optional pair status. Use `$bridge-status` for detailed
routing and checkpoint state. The live report
contains every checkpoint created for the feature during the current bridge
server session, regardless of mode, without invoking either model:

```text
just report api-retry
just watch api-retry --json --until paused
```

`just watch` prints the current pair state and follows future transitions,
including queued feedback, user pauses, and broker restarts.

### Coordinate timing-sensitive work

Use the same name for all participating workloads. CPU-heavy jobs take shared
leases and timed jobs take exclusive leases. A waiting exclusive blocks later
shared requests. Names are case-insensitive and local to the broker.

```text
just lock run machine-load --feature api-retry --mode exclusive --ttl 20 --wait -- node benchmark.mjs
just lock run machine-load --holder solo:index-worker --wait -- node verify.mjs
just lock acquire machine-load --feature search-index --mode shared --wait
just lock status
just pairs
just lock release machine-load --feature search-index --lease-id <id-from-acquire>
```

In a paired Claude session, run `node` with
`REVIEW_BRIDGE_HOME/scripts/reviewer.mjs` and the arguments starting at `lock`.
This runs the workload from the application directory and infers `--feature`.
Use foreground commands that manage their own container or detached work.
For unpaired commands, run the same launcher from the application directory
with `--holder solo:<name>`. Solo runs default to shared mode.

An approved reviewer recipe can request a shared lease with
`bridgeWorkLease: { feature, name, ttlMinutes? }`. Use the exact paired feature
and agreed lease name. The recipe waits up to 30 seconds. Release a blocking
Claude workload lease before asking its paired reviewer to run the recipe.
An interrupted Compose recipe can keep its lease for cleanup until an operator
confirms the container workload stopped.

TTL starts at grant and defaults to 30 minutes (range 1–1440). A manual grant
ends at expiry or Claude launcher exit. Finish the work before releasing it.
`lock run` logs broker grant/release times to stderr (with `--json`, as JSON
objects alongside workload stderr; stdout is preserved) and sets
`REVIEW_BRIDGE_LEASE_ID`.
`lock run` stops the foreground workload on lease loss and holds the lock
through cleanup. If `cleanup-required` persists, verify the workload stopped
before releasing its ID. Restart restores unexpired grants and cleanup holds.
`just watch` reports restored pair leases. Solo holds appear in `just lock status`
and can be released with their original `--holder` and lease ID after cleanup.

The initial prompt's first meaningful line appears as the report subject, and
Codex responses are included by default. Add `--full` to include the complete
initial request and the Claude handoff captured for every checkpoint. The
in-memory checkpoint history is discarded when the bridge server stops.

While the bridge is off, it retains only Claude's latest completed assistant
handoff. Use `$bridge-pull-review` for a one-off Codex opinion that stays between
you and the reviewer, or use
`$bridge-pull-queue` to process that handoff through the checkpoint flow. Because
the off-mode Stop has already completed, queued feedback reaches Claude on your
next submitted prompt. Off mode stays off through review, publication,
cancellation, and delivery; already-armed automatic mode continues normally.

Use standby when you intend to resume auto later. It preserves prompts, handoffs,
structured questions, and available answers in private runtime storage, including
across broker restarts. Resume preserves the round counter and limit and reviews
the latest handoff using earlier events as context. It does not restart Claude.
Confirmed usage exhaustion enters standby automatically; a future quota reset
time allows bounded automatic retries. Otherwise resume manually after capacity
returns. Status shows the reason, backlog, and retry deadline. Re-run setup after
updating to install the question-answer hook.

See [Review workflows](docs/review-workflows.md) for all bridge skills,
automatic controls, question advisories, live reporting, and recovery.

## What stays under your control

- Hook-injected Codex reviews select the read-only `bridge-review` permission
  profile and never request approval to modify the application.
- Generated native Windows configuration selects Codex's `unelevated` sandbox
  fallback, so read-only commands work without administrator-approved sandbox
  setup. WSL, macOS, and Linux continue to use their native sandbox backends.
- Manual publication is bound to the latest checkpoint, preventing stale
  feedback from being sent to newer work.
- The broker listens on an ephemeral loopback port protected by a random bearer
  token stored in ignored runtime state.
- The application-specific policy stays in the ignored reviewer file
  `review-policy.local.md`; it is not added to the application or public factory.
- Scanner recommendations and approved application tools stay in ignored
  reviewer files. The fixed manifest writer is prompt-gated and approved tools
  use argv execution without shell interpolation.
- Readiness policy is user-approved in the same manifest. Trusted readiness
  cannot suppress structural failures, and runtime probes are fixed capabilities
  rather than arbitrary shell access.
- Interactive implementation access is a separate, explicit permission profile
  and does not weaken injected reviews.

This is workflow isolation, not an operating-system security boundary. Claude
and Codex still run as the same operating-system user. Read the
[architecture](docs/architecture.md) and [security policy](.github/SECURITY.md)
before relying on the bridge for sensitive work.

> [!NOTE]
> The bridge uses Codex's experimental remote app-server protocol. Checkpoint
> reports are held only in broker memory and are unavailable after the server
> stops.

## Documentation

- [Getting started](docs/bootstrap-an-application.md) — create, validate, and
  update an isolated reviewer.
- [Review workflows](docs/review-workflows.md) — modes, skills, reports,
  question advice, and recovery.
- [Architecture](docs/architecture.md) — routing, concurrency, persistence, and
  security boundaries.
- [Contributing](.github/CONTRIBUTING.md) — development checks and release
  process.
- [Security](.github/SECURITY.md) — supported versions and private vulnerability
  reporting.

## Help and feedback

Use [GitHub Issues](https://github.com/uzi0espil/Codex-Claude-Reviewer-Bridge/issues)
for bugs and feature requests. Report security vulnerabilities through
[private vulnerability reporting](https://github.com/uzi0espil/Codex-Claude-Reviewer-Bridge/security/advisories/new),
not a public issue.

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE).
