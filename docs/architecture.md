# Architecture

## Instance boundary

The source repository is a template factory. Every generated reviewer clone is
permanently bound to one canonical application root and becomes that
application's `CODEX_HOME`. Its memories, sessions, skills, credentials, policy,
and bridge state are therefore isolated from unrelated repositories. Setup and
launch scripts treat an explicit project path as a consistency check and reject
rebinding.

The public npm package is a stateless bootstrapper, not a reviewer home. By
default it clones the Git tag matching the npm package version, creates a local
reviewer branch that tracks `origin/main`, and runs setup inside that clone. npm's
cache never stores application policy, credentials, sessions, or bridge state.

## Components

- **Claude hooks** send `SessionStart`, `UserPromptSubmit`, `PreToolUse` for
  `AskUserQuestion`, and `Stop` events.
- **Local broker** owns pairing state, checkpoint ordering, approval mode, and
  held Stop responses.
- **Codex app-server** owns persistent review threads and executes injected
  read-only review turns.
- **App-server proxy** multiplexes the broker and multiple interactive Codex terminals
  over the broker's single upstream app-server connection.
- **Codex MCP server** exposes status, mode, publish, cancel, off-mode handoff
  pulling, recovery, and one path-fixed application-policy writer to the
  interactive reviewer.
- **Application review-tools MCP server** exposes scanner evidence and a
  path-fixed, prompt-gated manifest writer before onboarding. After approval, a
  fresh session also exposes one dynamic tool per approved recipe.
- **Codex terminal** connects remotely to the broker-managed proxy so hook turns
  and user conversation share one visible thread and notification stream.
- **Reviewer CLI** owns cross-platform instance creation, setup, updates, process
  lifecycle, and terminal launching. PowerShell and Bash are thin adapters to the
  same dependency-free Node entrypoint.

## Routing and context

A normalized feature name selects one stored pair. Routing uses immutable Claude
session and Codex thread UUIDs, not terminal titles. The first Claude user prompt
is injected into the Codex thread once. The stable bridge protocol and composed
generic and local review policy are injected together and identified by their
combined SHA-256. They are injected again only when that context changes, the
thread is replaced, or app-server emits a `contextCompaction` item. Later
checkpoints contain only checkpoint-specific control data, a short read-only
reminder, and Claude's latest assistant message; Codex reads the current worktree
for authoritative state.

On Claude Code 2.1.145 and newer, Stop input also includes structured
`background_tasks`. The broker normalizes a bounded snapshot and marks a
checkpoint interim when at least one task remains. Codex still reviews work
already completed in parallel, but may call the checkpoint-bound
`review_bridge_defer_checkpoint` control tool when there is no actionable
feedback. A completed deferral releases the Stop without feedback, preserves
the armed mode, leaves once mode unconsumed, and does not change the unattended
round counter. Missing metadata degrades to the ordinary checkpoint path;
`session_crons` are deliberately ignored.

Even in off mode, the Stop hook receives the completed assistant handoff before
it immediately allows Claude to finish. The broker retains only the latest such
handoff. A pull-review starts a non-publishable advisory turn, while a pull-queue
creates an unheld checkpoint without changing the persistent mode. In off mode,
it waits for user publication or cancellation and published feedback is consumed
by the next prompt hook while interception remains off. Both wait behind
an active Codex turn, and a live checkpoint takes precedence over a queued pull
advisory.

The broker reserves a Claude UUID before launch, but `SessionStart` only proves
that Claude observed it. The session becomes resumable after `UserPromptSubmit`
or later durable conversation activity. Versioned state migration clears the
older false-positive flag for promptless startups, such as a CLI update that
closes the terminals before the first user message.

## Manual approval

The Stop endpoint flushes response headers immediately and sends JSON-compatible
whitespace every 30 seconds. The single event-driven request remains open until
publish or cancel without polling and without triggering Node's inactive HTTP
timeouts. Publication completes the response with JSON that the Claude hook
turns into either a blocking feedback reason or an allow decision.

If the connection genuinely disappears, the broker preserves the completed
review. A later publication reports `next-prompt` and attaches the feedback to
Claude's next `UserPromptSubmit`.

## Question advisories

When Claude calls `AskUserQuestion`, its `PreToolUse` hook sends the structured
question and options to `/hook/question`, then immediately returns no decision
or updated input. Claude therefore presents its normal question UI and waits for
the user. The broker starts a separately labeled, read-only advisory turn in the
same persistent Codex thread. The user can discuss the recommendation in Codex
and submits the final answer personally in Claude.

Question advisories never enter checkpoint or publication state. Claude's
`tool_use_id` deduplicates hook retries. If Codex already has an active turn,
the advisory remains in a per-feature queue and is dispatched by the next
app-server `turn/completed` event without polling. A later Claude Stop proves
the question has already been answered, so queued advice is discarded and an
in-flight advisory is interrupted in favor of the newer review checkpoint.

## Concurrency

One broker and one upstream app-server connection serve multiple feature pairs.
Each `/pair/codex` response supplies an opaque, process-lifetime proxy URL bound
to that feature's thread. The proxy keeps one terminal connection per feature;
reconnecting one feature replaces only its own connection. Paired terminals
cannot resume another thread or start/fork a thread outside their stored pair.
JSON-RPC responses return to their originating connection generation. Thread
notifications and interactive requests route by thread ID; account-wide
notifications are shared. Unscoped interactive requests fail with a protocol
error instead of selecting an arbitrary reviewer. `serverRequest/resolved`
notifications translate request IDs back to the owning terminal's namespace.

Connection-scoped search, file-watch, process, and MCP subscription identifiers
are namespaced per terminal and translated on notifications. Terminal exit
removes its routing state, rejects unanswered upstream interactive requests,
and sends bounded cleanup requests for its active resources. It does not
cancel broker-owned reviews or release their approval gates. Heartbeats reclaim
peers that disappear without closing; replacement and shutdown detach state
immediately and bound the socket close handshake to one second. Upstream exit
closes every downstream connection and the proxy listener.
Broker shutdown waits for the bounded resource cleanup requests before closing
the upstream transport and terminating the managed app-server.

Launcher locks under `runtime/launches/` prevent duplicate participants for the
same normalized feature and role across terminal backends. They are released on
normal launcher completion or startup failure; an owner that was forcibly killed
is recovered on the next launch. A lock created more than one minute before the
estimated current system boot is recovered even if its recorded PID now belongs
to an unrelated process. `reviewer pairs` reports stored features and
their live reviewer connection states. `stop` remains instance-wide.

Named work leases coordinate paired Claude, solo, and approved reviewer workloads
within this broker. Paired Claude uses its launcher generation. Solo and reviewer
commands register a process owner, and reviewers have a separate identity within
the feature. Per-name admission honors queued exclusives.
Pair grants and their watch events are saved together before acknowledgement. Restart
reconciles expired grants and missing owners before accepting acquisitions.
Waiters are connection-scoped and requeue after restart. Managed commands retain
a cleanup hold on expiry or owner exit until their wrapper confirms cleanup,
or an operator explicitly releases the lease ID after verifying it is safe.
Checkpoints include a bounded snapshot of broker-recorded lease evidence.

One unpublished checkpoint may be current per feature. A newer Claude Stop:

1. installs a monotonically numbered checkpoint;
2. releases the obsolete Stop without feedback;
3. interrupts an obsolete in-flight Codex turn;
4. starts a new review in the same Codex thread.

Publish and cancel require the latest checkpoint UUID. Stale decisions are
rejected rather than silently applied to newer work.

Broker startup is serialized with an atomic runtime lock. A caller first checks
the loopback health endpoint, waits for an active startup, and recovers a lock
whose owner exited, whose owner metadata remained incomplete for more than a
minute, or that was created more than one minute before the estimated current
system boot. Shutdown is an authenticated
broker request rather than a platform-specific PID kill. It releases held Stop
hooks without feedback, terminates the managed Codex app-server, removes the
endpoint file, and exits.

Boot estimate: `Date.now() - os.uptime() * 1000`; lock time: `createdAt` or mtime.
Large clock jumps can misclassify locks. Same-boot PID reuse and Fast Startup
remain uncovered. Windows uptime
[includes sleep and hibernation](https://learn.microsoft.com/en-us/windows/win32/sysinfo/windows-time).

## Modes

Auto has an independent activity state: active, standby, or catching-up.
`StandbyController` owns context capture, recovery generations, and bounded retry
timers. Standby invalidates and releases any held checkpoint before interrupting
its broker-owned turn. Dispatch/decision guards prevent late results and old
feedback from publishing. Interactive turns are not cancelled.

`ContextJournal` appends private ordered records under `runtime/context/`, fsyncs
before hook acknowledgment, and splits large events into 12,000-character parts.
Auto captures prompts, Stops, structured questions, and available PostToolUse
question results. Reliable tool-use IDs deduplicate per session and event kind.
No full-transcript parsing is introduced. A persisted high-water mark and
thread-specific acknowledgment cursor detect missing history; torn/invalid
records block recovery while originals remain available for repair.

Resume injects bounded historical batches and creates one fresh unheld checkpoint
for the latest unreviewed handoff. Context acknowledgment follows successful
injection, separately from review completion. Stable IDs and replay labels
tolerate a crash after upstream acceptance but before local acknowledgment;
delivery is at least once. Replacement threads receive retained history from
the beginning. New events during catch-up remain pending; reviews omitting
newly captured context are superseded before feedback is sent.

Structured `usageLimitExceeded` errors from broker-owned operations enter standby
without consuming a round. `account/rateLimits/read` supplies future Unix-second
`resetsAt` values from exhausted default-Codex quota windows when available.
Retry deadlines/attempts survive restart; timers check transition generations.
The first automatic retry requires a known reset time. If a scheduled attempt
hits the limit again without a usable reset, bounded backoff continues until
five scheduled attempts have failed. Manual standby and mode changes cancel
retries. Startup converts lost auto checkpoints and interrupted catch-up into
standby for explicit recovery. Reports remain ephemeral; the journal is durable.

- `manual`: every Stop is reviewed and held for human approval; remains armed.
- `once`: the next Stop is reviewed; a user decision turns the bridge off.
- `auto`: persistent automatic review, unlimited by default or optionally
  bounded to a configured number of unattended feedback or continuation
  deliveries per cycle. A control-only MCP tool records pass,
  `pass_continue`, revise, or needs-user while the reviewer response remains
  normal Markdown. Human publish or cancel decisions reset the round counter
  without disarming auto mode.
- `off`: Stop interception and question advice are bypassed, any held Stop is
  released, and the latest bypassed assistant handoff remains available for
  explicit pulling.

App-server `turn/completed` status distinguishes user interruption from
failure. An interrupted active review follows checkpoint cancellation semantics:
partial output is not published, the Stop is released, the automatic counter is
reset, persistent modes stay armed, and once turns off. Failed or empty turns
switch the mode off except confirmed auto usage exhaustion, which enters standby. Broker-initiated
interruptions of superseded turns do not match the current checkpoint and are
ignored.

The ignored per-instance `bridge.local.json` stores `defaultMode` as `manual`,
`auto`, or `off`; a missing value is treated as `manual`. The broker reads it
when either participant first pairs a previously unseen feature, so direct
configuration edits take effect without a broker restart. The selected value is
then persisted on the feature pair and later default changes do not rewrite it.
For each desktop alert the broker rereads `desktopNotifications` (default true)
and `notificationProfile` (default `attention`). Disabling retains the profile.
Delivery is bounded, excludes review text and cannot affect review decisions.

On `pass`, the Stop hook allows Claude to finish and supplies only a fixed
one-line `systemMessage`; it never places the Codex report or response headline
in Claude's hook output. The broker keeps a per-feature checkpoint ledger in
memory for its complete process lifetime. Every manual, once, or automatic
checkpoint enters the ledger immediately and its entry is updated through
review, delivery, cancellation, deferral, interruption, supersession, mode-off
release, or failure.
`reviewer report` requests a Markdown rendering through the authenticated local
broker API and does not start a model turn. The default rendering omits the full
initial request and Claude handoffs but shows a subject derived from the first
meaningful line of the initial request; `--full` includes the complete request
and handoffs. The proxy
intercepts the terminal's duplicate initialization, remaps bidirectional
JSON-RPC request IDs, and forwards upstream notifications to the terminal while
the broker consumes the same events. The report is never used as Stop feedback,
queued Claude context, or an injected second Codex history item. Only `once`
disarms itself after a user decision; `manual` and `auto` remain armed until
explicitly switched off.

Explicit force-publication uses a separate persisted `explicitClaudeMessage`
slot (ID, feedback, publication time, and originating Codex thread). It requires
manual or active auto mode, no pending checkpoint or queued feedback, and idle,
passed, or waiting-claude status. New Stop checkpoints only supersede automatic
`queuedClaudeContext`; the explicit slot survives. The prompt hook combines both
queues, labels explicit feedback with its time and provenance, and consumes it
once when a user prompt arrives. Standby/catch-up pause explicit delivery without
deleting it. Mode-off clears it and returns its ID; exact-ID discard can remove
it in any activity state without touching a checkpoint or automatic feedback.
Publication and discard leave automatic counters and limits unchanged.

`pass_continue` is distinct from final `pass`. It is valid only when the current
review gate is clean and the next concrete action was already authorized by the
user. The report remains out of band; the Stop hook receives only a bounded
continuation instruction and blocks the Stop so Claude resumes. The instruction
explicitly forbids treating Codex as new authorization or expanding scope. A
continuation increments the same unattended round counter as revise feedback;
the next clean, workflow-complete checkpoint resets it on final `pass`.

The paired Codex TUI is launched with `--no-alt-screen`. Broker-started app-server
turns therefore remain in terminal scrollback even if a later turn redraws the
interface; this does not inject another model-visible item.

Herdr startup gives each reviewer instance one shared server terminal in a
separate `review-bridge` space. The startup lock covers discovery and creation;
the terminal has an instance-scoped name, no parent, and `--outlive-parent`.
It runs the broker directly, with shell recovery disabled after desktop
adoption. Pair startup waits for server health before creating agent terminals.
The same path handles startup requested inside an existing hc terminal. Failure
to launch independently never falls back to a child broker inside that terminal.
Non-herdr startup retains the detached process path. Existing healthy servers
are reused. If a live Herdr terminal holds the server name but fails the broker
process check, startup prints its address and recovery commands. Endpoint metadata records
`herdrTerminal` when available, and `just pairs` displays the server owner.

Use `just pair <feature> --browser-host app.home.arpa --browser-spki <base64>`
to map one private name to loopback and pin a SHA-256 SPKI hash in that
pair's Playwright MCP. Both options are optional and replace the saved
settings when supplied. Close the reviewer before changing them or using
`--clear-browser-options`. `just pairs` prints the effective flags.

The opt-in `node scripts/herdr-server-live-smoke.mjs` checks the real Windows/hc
lifetime boundary using an isolated reviewer and two remote pair clients. It
kills the starter terminals and verifies the same broker PID and surviving
connection, then removes its terminals, server space, and test home.

An optional pair-level `--worktree <name>` (or `--with-worktree` / `--wt` to
reuse `--feature`, with an explicit worktree name taking precedence) is forwarded to Claude only for the
first launch. Codex does not create a second worktree. Instead, its launcher
waits for Claude's `SessionStart`, and the broker verifies the reported `cwd`
has the same Git common directory as the instance's bound repository. That
authenticated path becomes the immutable project root for the feature. Codex
uses it for `-C` and for the app-server `cwd` and `runtimeWorkspaceRoots` on
thread start/resume and every injected turn. Remote Codex sessions do not accept
the local CLI's `--add-dir` option, so workspace access is configured entirely
through those app-server fields.
Approved primary-repository validation recipes may receive the same path as
`projectRoot`; the review-tools server accepts it only while it is the active,
authenticated worktree of a stored pair, then resolves all recipe paths and
working directories against it.

Related folders have separate review-tools MCP servers, selected by a stable path
hash and a `REVIEW_TOOLS_PROJECT_ROOT` environment value. The server validates
that the root is registered in `bridge.local.json`. Primary tool storage remains
backward compatible; related detection, manifests, and readiness caches live in
`runtime/review-tools/<id>/`. Folder registration alone grants no validation
recipes. Removing a folder removes its configured server; execution checks the
current manifest revision so a running server cannot execute stale approvals.

All hook-injected Codex turns use `approvalPolicy: never` and explicitly select
the read-only `bridge-review` permission profile. Live web search remains enabled
for research. Interactive write access is a separate explicit permission profile;
each later injected turn reselects `bridge-review`, so interactive implementation
work does not weaken checkpoint reviews.

Every MCP server generated by the reviewer CLI auto-approves its complete tool
surface. Sensitive write operations use explicit `prompt` overrides. Tests
enforce this invariant across the generated server set, so new server tools do
not silently depend on an unavailable prompt during injected reviews. Playwright
remains optional.

Setup scans the bound repository for language manifests, package scripts, common
task runners, Compose configuration, CI, and validation-like scripts. It extracts
GitHub Actions run steps into a non-executable structured inventory, classifying
validation gates separately from setup and support evidence. The ignored
`review-tools.detected.json` output is evidence only and is never loaded as an
executable manifest. `$bridge-init-tools` checks repository instructions and CI,
asks runner authorization separately from readiness, maps every requirement to
tools or an explicitly accepted gap, and preflights the complete proposal before
preview. The fixed writer validates its schema, detection revision, coverage,
runner policy, and immutable project binding, requires the previously observed
SHA-256, supplies the actual approval timestamp, and atomically replaces only
ignored `review-tools.local.json`. Version-1 manifests remain readable; all new
writes use version 2. Its MCP approval mode is `prompt`; all other tool
server capabilities are harmless until the approved manifest exists.

Approved runners use fixed argv execution with `shell: false`, bounded typed
inputs, repository-path validation, output caps, timeouts, and one active command
at a time. Host, Compose, existing-service execution, and staged-service
execution are language-neutral. Staged execution copies only an approved source
subtree to a unique container scratch directory, retrieves only declared
artifacts into ignored reviewer runtime storage, and attempts cleanup. Manifest
approval is standing authorization for those exact capabilities, not for an
arbitrary shell or implementation changes.

Staged recipes that opt into Git history copy current tracked files and
non-ignored untracked files at their repository-relative paths, alongside a
self-contained object pack for `HEAD` and explicitly requested base commits.
The staged repository uses a fresh index and detached `HEAD`. This lets linked
worktrees supply history without sharing host Git metadata with the service.

The manifest records runner authorization independently from readiness. Static mode performs no runtime command
and is the backward-compatible default. Trusted mode records the user's explicit
acceptance of runtime prerequisites after structural validation. Per-tool probe
mode executes only a fixed approved host or Compose runner and caches its result
under ignored reviewer runtime state for the approved duration. Doctor output
preserves the evidence basis, and no readiness mode can override an invalid
binding, missing path, Compose file, or host executable.

On native Windows, generated reviewer configuration selects the `unelevated`
sandbox implementation. This avoids making administrator-approved elevated
sandbox setup a hidden prerequisite for automatic reviews while retaining
restricted-token and ACL-based filesystem boundaries. Operators may configure
the stronger elevated sandbox after completing its one-time system setup.

## Persistence and privacy

Ignored `runtime/state.json` contains pair identifiers, pending checkpoints,
question-advisory routing metadata, the latest off-mode assistant handoff and
its pull state, and queued feedback. Session reports, including their Claude
handoffs and Codex responses, exist only in broker memory and are discarded on
shutdown; legacy files under ignored `reviews/` are not read or deleted.
`runtime/endpoint.json` contains the ephemeral loopback URL,
bearer token, reviewer proxy URL, and broker PID. Both app-server sockets bind
only to loopback. The bridge never reads or stores Claude's full transcript
path. Pulling cannot recover handoffs that occurred before a bridge version with
capture support was installed.

The generated Claude settings deny normal Claude tools access to the reviewer
home. This reduces accidental prompt discovery but is not an operating-system
sandbox: both processes run under the same user account.

The tracked `review-policy.md` is the generic baseline. An approved,
application-specific `review-policy.local.md` is ignored and merged after it.
The policy writer accepts no path, uses an expected SHA-256 to reject stale
updates, and is configured to prompt for user approval. It never writes the
application repository.

Scanner recommendations in `review-tools.detected.json` and approved recipes in
`review-tools.local.json` are also ignored and application-bound. Validation
artifacts are kept below ignored `runtime/review-tools/`. No manifest contains
credentials; approved runners inherit the reviewer's runtime environment when a
tool legitimately needs existing developer authentication.
