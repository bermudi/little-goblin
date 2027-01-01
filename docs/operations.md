# Operations

Running the bot week to week: the service, the logs, backups, and what to
do when something's off.

## The service

One Bun process, managed as a systemd user unit. It restarts on failure
(5-second delay, never gives up — a phone-only operator can't run
`reset-failed`), starts on boot, and stops gracefully on `SIGTERM`.
One process may use a home at a time; the service enforces this with
`state/goblin.pid`.

```sh
systemctl --user status goblin    # is it alive?
systemctl --user restart goblin   # approved restart only; see Deploying
journalctl --user -u goblin -f    # live logs
```

On prod, restarting/deploying Goblin, installing/reloading units, or
replacing the served client requires bermudi's OK. The commands here are an
operator runbook, not permission to run them during source verification.
The live client is `app/dist` *inside the running release*, resolved per
request; `bun run app:build` in a checkout only builds a local artifact and
changes nothing served. A client change reaches prod only as a release
(design/deploy.md), so client and backend always move together.

Use Settings for routine configuration. Direct `goblin.json5` edits are for
bootstrap/recovery and advanced blocks without UI controls; validate them
with [Doctor](#diagnostics-and-first-start-acceptance) from the intended
checkout before an approved restart. Settings saves apply live where
supported; boot-pinned settings (such as
`telegram.apiRoot` and `appToken`) still need a restart. A save validates the
result through the config schema, then rewrites the file as one canonical
JSON5 object with defaults materialized: comments and key order do not
survive, and a config with unknown keys (or malformed JSON5) is refused
rather than overwritten. The mini app sends the version it loaded
(`If-Match`); a stale page's save is refused, never merged over newer bytes.

Telegram attaches *after* the app channel and core services stand (token
resolve, `getMe`, seam attach, inbox replay, polling). If an attempt fails
— bad token, unreachable Bot API — the service stays up with the Telegram
channel **degraded**: `/app` and `/api/app/*` keep serving, every Telegram
seam answers unavailable, and the mini-app door refuses. The attach retries
with backoff (up to every 5 minutes) until it lands, so a locked wallet
that opens later needs no restart. A `getUpdates` dying mid-run is
different: the channel detaches and does not retry. Repair the credential
or config, then do an approved restart to reattach.

Before deploying a revision with stricter validation, run Doctor from that
revision against the existing home: unknown fields must be corrected
explicitly, not dropped during a save. Reopen Settings after any file edit.

`scripts/install.sh` is **fresh-only**, not an update or repair command. It
must refuse any existing installed Goblin target, even a stopped one, before
dependency sync or other mutations. Existing-target reinstall/repair and unit
refresh are separate, explicitly authorized operator actions. Source changes
do not refresh installed units. Prod updates use [Deploying](#deploying).

If the optional memory stack is installed, it takes care of itself: it
starts on boot with goblin, and a 5-minute timer (`goblin-memory-watch.timer`)
restarts the API if its health probe reports the container unhealthy. Stopping
the stack by hand is deliberate — nothing will start it again until you do.
With local embeddings opted in, `goblin-embed-relay` and
`goblin-embed-pin.timer` are part of the stack — `systemctl --user status
goblin-embed-pin` is the embed-path health check.
When the retention chain cannot reach the service for a continuous hour,
the bot says so **once** in the affected topic and keeps queueing locally;
nothing is lost while it is down. `/memory status` reports detail on demand.

Shutdown is graceful with a 10-second budget: in-flight replies are cut off
cleanly (the chat shows `⏹ superseded`), buffered-but-unsent messages are
still recorded in history, then the process exits. A crash mid-reply leaves
the same shape minus the flush — your message is in history, so the next
turn just answers it. The bot never auto-retries after a crash: replaying
half-run tool calls would be worse than asking again.

## Interrupted turns

A crash mid-turn leaves the run `interrupted` in the turn journal. Boot
sends one notice per interrupted run, and the turn's progress lands in
history as a system event (the "interrupted rail") — tool calls that ran
are recorded as evidence, never replayed. That is the whole story: there
is no `/resume`, no decide/skip workflow, and nothing re-runs on its own.

To continue, send a new message in that conversation — it starts an
ordinary fresh turn. Tool effects from the dead turn may already have
happened, so check current state before asking for the same action again;
a repeated effectful call collides with the recorded execution only inside
a continuation (overflow/fallback), where the recovery guard refuses it
with a labeled `[turn-journal conflict]` naming the historical call ids.
Safe reads (`history_search`, `memory_search`) just observe
fresh state.

## Diagnostics and first-start acceptance

Older running code and logs may still contain parser fragments. Keep raw logs
private and share safe Doctor reports.

Run Doctor from the intended checkout with the explicit target
`GOBLIN_HOME` and the **service's PATH**, not an assumed login-shell PATH:

```sh
# From the chosen checkout; set PATH to the target service PATH first.
GOBLIN_HOME="$HOME/goblin" bun --no-install run src/doctor.ts --phase installed
# Add --json for a structured report; installed is the default phase.
```

Do not dump a service environment to discover the home or credentials. Confirm
checkout/home identity explicitly: a feature checkout without dependencies or
assets is not proof prod is broken. Bootstrap creates the home `doctor`
symlink pointing to checkout `scripts/doctor`, delegating to Doctor with default phase
installed. Existing installations receive that bootstrap change only on an
approved backend rollout, not by running diagnosis.

Doctor is detection, not repair: safe metadata, findings and manual remedies.
It does not resolve arbitrary credential commands, provision, warm/unlock,
build assets, download ASR artifacts, start units, launch agents, or make a
paid generation test. Local reference presence does not prove provider access.
Read-only DB inspection must not migrate/checkpoint or change main/WAL data;
SQLite may still create an incidental SHM coordination file.
Configured synthetic embedding probes can load/cache the configured model
and affect ordinary runtime counters; they retain no facts in a memory bank.

Fresh install follows this order, not an update sequence:

1. Cheap prerequisites/input checks and existing-target refusal.
2. Frozen dependencies, then confirm explicit provisioning is already complete.
3. `bun --no-install run src/doctor.ts --phase preflight [--json]` from the checkout with
   target home/service PATH. Preflight skips boot-created paths/DB, units and
   not-yet-built assets; it does not call an untouched checkout healthy.
4. App build, then dedicated `scripts/check-app-assets.ts`, invoking shared
   `checkAppAssets(checkout)`, before unit validation/install/enable.
5. After the approved start, bounded `scripts/check-startup.ts` acceptance:
   current-invocation boot-complete (`goblin up`) evidence, plus `long polling
   started` while `telegram.enabled` is on, plus actual loopback `/app/` HTML and
   referenced local assets.
   An old ready line, active status, timeout, restart or missing evidence
   cannot pass. Only safe event metadata/failure categories are reported,
   never raw journal bodies. The coordinator's lifecycle events must
   remain observable even at warn/error; ordinary logs retain their threshold.
6. Installed Doctor checks, then the operator's explicit Telegram reply and
   app-conversation handshake. Public HTTPS and configured optional features
   need their own acceptance; local startup checks do not prove them.

See [Setup](setup.md) for provisioning, capability dependencies and the full
fresh-install runbook. No failure grants permission to auto-repair/restart or
to re-run the installer over an existing target.
SIGINT/SIGTERM stop installer-owned subprocess groups and later phases, not
already accepted systemd jobs/services. No automatic rollback is authorized.

## Key snapshots

Provider auth command records use `!pass-keys get goblin-dev NAME`.
`get` is a pure local read from an encrypted Secret Service/KWallet
snapshot: no Pass/network fallback, login or foreground warm. MCP keeps
`scripts/mcp` → `pass-keys run goblin-mcp-dev -- …`, injecting its separate
local snapshot into the child environment and directly execing (no output
proxy). Both profiles share the dedicated `goblin-dev` agent, narrow
item-level viewer grants and OS-store bootstrap PAT named `goblin-dev`;
no `~/goblin/pass-cli.env` is needed in the target setup.

```sh
pass-keys status goblin-dev       # local age/availability; no values
pass-keys status goblin-mcp-dev
journalctl --user -u goblin-keys
```

`goblin-keys.service` runs explicit `pass-keys warm` sync sequentially
for both profiles at boot, retrying failures every 60 s; its persistent
timer runs at 06:30 and 18:30 and catches missed runs. `warm` always
refreshes from Pass, even with an existing snapshot. Goblin retains
`Wants=goblin-keys.service` but does not order startup after it, so remote
sync is not on the foreground path. Initial snapshots (including an empty
MCP profile) must be provisioned before relying on offline startup.

A failed sync keeps the last-good snapshot usable. Age is information,
not expiry: use `status` and the journal to notice stale data. Missing or
invalid snapshots/keys or a locked/unavailable wallet fail loud instead
of fetching remotely. Persistent wallet snapshots survive reboot if
unlocked; a user service's linger setting does not unlock the wallet.
**PAM auto-unlock is unverified**, so do not promise unattended cold-boot
access until the wallet's actual unlock path has been checked.

An operator may run `pass-keys warm goblin-dev` (and `goblin-mcp-dev` as
needed) after fixing bootstrap/profile/grant issues. Never print a value
to debug, fall back to the owner session, or remove a last-good snapshot
just because sync failed. A rotation can leave old local keys until a
successful sync; upstream rotation/revocation is what invalidates access.

Migration of the bootstrap PAT, live profiles and `auth.jsonl` is a
separate process-only operator action, not performed by source edits or
Goblin deployment. Existing Goblin loads auth at boot and memoizes
successful values: changing command refs or rotating a resolved key
requires its approved restart, even after sync succeeds. The changed
unit sources must also be installed/reloaded separately with approval;
editing `deploy/` alone does not alter installed units. The pass-cli task
skill is seeded write-if-absent, so an existing workspace copy needs a
separately reviewed operator update; it is not overwritten by deployment.
The task session renews itself through `pass-keys login goblin-task`.
The key form discards pass-keys output, so Goblin's log shows a failed
renewal only as `login-failed` (with its exit code), `login-spawn-failed`
or `login-timed-out`. The cause can be a missing or old `pass-keys`, its
config, a dead token or a locked wallet: rerun the login as in
[setup](setup.md#enable-api-key-requests-in-the-app-operator-action) to
see the error.

### Android notifications

The `little-goblin` Firebase project must allow the service account to
send messages through FCM HTTP v1. The operator stores its service-account
JSON in the `goblin-dev` Pass snapshot and adds this command record to
`auth.jsonl` (replace `FCM_ITEM_NAME` with the actual item name):

```json
{"name":"goblin-fcm-service-account","value":"!pass-keys get goblin-dev FCM_ITEM_NAME"}
```

The auth record name stays fixed; the Pass item name can be different.
Goblin resolves the record on the first send. With no record it logs
that Android sending is off and leaves Web Push and Telegram alone.
The APK uses a separate file; see
[Android notifications](../apk/README.md#android-notifications).

## Deploying

Prod is bermudi-desktop: `goblin.service` runs from `~/goblin-releases/live`, a symlink to
one complete release directory named by commit, plus the local memory stack
(Podman). With bermudi's OK, one command:

```sh
bun scripts/release.ts
```

That builds the current commit if no release for it exists, gates on a
typecheck *inside the release* against that release's own dependency tree,
flips `live` with one rename, restarts, and verifies. Running it IS the
restart OK. The rest of the surface:

```sh
bun scripts/release.ts --status          # live, running, kept, unit match
bun scripts/release.ts --build-only      # build + gate, touch nothing live
bun scripts/release.ts --rev <rev>       # deploy a specific commit
bun scripts/release.ts --rollback <rev>  # flip back to a kept release
bun scripts/release.ts --now             # with rollout/rollback: skip the idle wait
```

A rollout does not restart over a running turn: after the flip it polls the
loopback `/api/runtime/busy` endpoint of the running release and restarts
once no lane is busy (a turn in flight, queued work, or a compaction).
`--now` skips that wait when the restart cannot wait.

Invariants and the reasoning behind the layout are in
[design/deploy.md](../design/deploy.md). In short: a release directory that
exists is complete (builds assemble under `.staging.` and are renamed into
place only after every gate passes), the unit is the single source of truth
for where the code lives and which bun runs it, and a release is a commit, so
uncommitted and untracked files in the checkout cannot be deployed even by
accident. Rolling back rebuilds nothing: the previous release is still intact
and its own dependencies and client are still there.

Deployment is local: it never pushes, fetches, or pulls Git refs.
Publishing to GitHub is a separate, explicitly approved action. This keeps
`origin/main` as a review baseline for local changes:

```sh
coderabbit review --base origin/main
```

Each deploy annotates `goblin.log` itself — `deploy restarting goblin`
just before the restart, `deploy restart accepted — goblin live at
deployed rev` only once acceptance, the journal scan and the memory probe
have all passed — so a deploy-initiated restart is distinguishable from a
spontaneous one, and a rollout that started but never finished is visible as
a `restarting` line with no `accepted` after it.

### Retiring projects

Before rolling out the first release without Projects, run the read-only
preview from that release. Pass `--to-bot` once for each project ID named
by the operator; every other project goes to Little Goblin:

```sh
bun scripts/retire-projects.ts --database "$DB" --to-bot "$PROJECT_ID" --dry-run
```

Review the entire output with the operator, by ID. It says which bot will
own each project, which chat and note IDs move, what is archived or kept out
of memory, the working directory, and where instructions go. The output can
contain private names and paths: do not put it in GitHub.

Only after approval of the mapping and the maintenance window, drain and stop
the old service. Leave it stopped during the migration. Use the same arguments
with `--apply "$APPROVAL"` in place of `--dry-run`; `APPROVAL` is the hash from
the reviewed output. If the plan changed, get a fresh preview and approval.
The command takes and checks a SQLite backup in a private directory beside
the database before it changes rows, then prints the backup path. It commits
all changes together. A successful repeat changes nothing. The new release
refuses to boot with unretired projects.

Keep the backup until the operator accepts the rollout. A code rollback alone
does not restore projects or their bindings. With the service stopped, preserve
the migrated database and its sidecars and ask the operator before restoring
the backup, since restoring it drops writes made after retirement.

### Post-deploy proof (new surfaces)

After a deploy that changes these surfaces, run each check against the live
app. Keep the relevant
`goblin.log` lines as evidence:

1. **Native `agent`:** In the app, ask Goblin to complete a small task that
   requires a child agent. See the child result in chat and a `tool call`
   line with `"tool":"agent"` in `goblin.log`.
2. **Screenshot round trip:** Ask for a screenshot in the app. See the image
   delivered in chat and an `app media delivered` line in `goblin.log`.
   Telegram alternative: expect a `file delivered` line (debug level).
3. **`delegate`:** Ask Goblin to delegate a trivial task to a configured
   harness. See the named hc terminal and the completion notice back in
   chat. Check the `tool call` line with `"tool":"delegate"` and the related
   `hc rpc` lines in `goblin.log`.
4. **`watch`:** Ask Goblin to watch a time two minutes away. See a
   `[watch #<id> fired]` turn in chat and a `watch fired` line in `goblin.log`.

The gate is `bun run typecheck` inside the release; the full suite gates
merges via `.github/workflows/ci.yml`, not deploys. After the restart it
requires 75 s startup acceptance (`scripts/check-startup.ts --watch`, the
installer's grammar): the lifecycle events in the new invocation's journal,
`/app/` HTML and its local assets served on loopback, and no crash-restart
within the budget — a bare is-active poll closes before slow boot failures
(e.g. a timed-out provider handshake) show. It then scans the fresh journal
for error lines, probes the memory API when the stack is installed, and
prints the deployed hash plus the one-line rollback. A failed acceptance
leaves the flip in place and exits non-zero: whether to roll back is the
operator's decision, taken with `--rollback`.

Two things a rollout deliberately does not do. It never deletes a release —
retention is `trash` on old directories under `~/goblin-releases/`, and
`--status` lists what is kept (a second release costs only megabytes; bun
hardlinks the dependency store). And it never hides a flip that was not
restarted: `--status` reads `/proc/<pid>/cwd` and prints `(restart pending)`.

Skill seeds vs. live skills: `deploy/skills/<name>/SKILL.md` is the
source of truth for the seeded copy; `ensureHomeLayout` installs it on
first boot. A skill that *advertises a backend tool* the release does
not ship must NOT be synced into the live
workspace ahead of the release that ships the tool. After the approved
`bun scripts/release.ts` rollout verifies the new backend, explicitly
sync the changed seed to its installed workspace copy as part of that
rollout. The script does not update existing installed skills.

After a state-viewer rollout, verify data access in the authenticated PWA:
open `/app/skills`, `/app/files`, and `/app/log`; click an installed or
proposed skill's `SKILL.md` and an extra file, and preview/download an
attachment. Check successful responses for all six API tails (`skills`,
`skills/file`, `attachments`, `attachments/file`, `identity`, `log`) under
`/api/app/`. Page-shell loading alone does not prove the API works.
An unauthenticated 401 in bearer mode proves only the auth gate:
authentication runs before routing, so nonexistent tails return 401 too.
Use the existing authenticated browser session; never paste bearer
tokens or raw private state into an agent transcript.

**Skill-provenance backfill (one-time, 2026-10-16).** The
`skill_sources` table ships empty; skills proposed before the deploy
predate it. After the rollout, run once:

```sh
bun scripts/backfill-skill-sources.ts
```

It parses `goblin.log`'s `reviewer review done` lines (7 records at
the time of writing) into the table, idempotently. `--dry` prints
what would be recorded. Then verify the thread panel on a known
generating conversation (e.g. the `open-source-check` spin-off):
header action → sheet lists the skill with the right state.

lithium ran prod until 2026-10-09; its goblin stack is torn down and its
state was merged here. Archives: `~/goblin-migration-20261008/`
(snapshots, DB bundle, memory dump).

The final memory probe distinguishes missing Podman or an absent container
from a failed probe. An installed API must report `healthy`; Podman,
inspection, and unhealthy-status failures retain diagnostics and fail the
deployment command rather than reporting success.

The memory stack is **not** auto-deployed: a `deploy/memory/` change
prints a note instead. Its assets are installed per-box — `python3
deploy/memory/install.py` re-runs the asset refresh (`start.py` /
`healthcheck.py` re-copied; installed quadlets never overwritten —
they're operator-editable). Quadlet changes apply by hand: edit the
installed file in `~/.config/containers/systemd/`, then
`systemctl --user daemon-reload`, `podman rm -f goblin-memory-api`,
`systemctl --user restart goblin-memory-api` — the `podman rm` is what
recreates the container under the new spec. Pod topology changes
(`goblin-memory.pod`, the `Pod=` lines, the published port) are bigger:
stop both members, `podman pod rm -f goblin-memory`, daemon-reload, then
start `goblin-memory-api` — the pod and its containers come back under
the new spec.

## Program proposals

Programs are standing authority, so goblin never activates one on its own
say-so. Grant-shaped tool calls — `create`, any charter text change, a new
trigger kind (a cron where none existed, a new or changed mail filter, a
hook where none existed) — write a durable `program_proposals` row and post
an approval card to the requesting chat. The card carries the *complete*
candidate — for a create, the whole draft; for an update, the resulting
configuration merged onto the live row — chunked but never truncated, with
the buttons on the last chunk: **you approve exactly what you saw**. Direct
edits stay direct: rescheduling an existing cron, renaming, lateness,
toggling, deleting, removing a trigger (the last one still refuses),
rotating an existing hook.

Tapping **Approve** is one SQLite transaction: the proposal re-validates
against the live program's immutable base fingerprint (id, address,
charter, triggers, enabled — *not* run or mail-cursor accounting, so a
landed fire never stales a proposal), activates through the store's own
create/update, and stamps the decision. A tap on a stale, superseded,
deleted-target or already-decided proposal refuses with the reason and
changes nothing; a repeated tap can never activate twice. **Reject** stamps
the proposal dead — proposal history is append-only and never deleted.

Failure modes are deliberately loud, never silently retried:

- **The card couldn't post** (Telegram down): the proposal stays pending
  and the bot reports it — ask goblin to *review* the proposal (or say
  "re-send the approval") and the same proposal id re-posts.
- **`publicUrl` unset on a hook request**: the approve tap refuses and the
  proposal stays pending — add `publicUrl` to `goblin.json5`, restart, tap again.
- **Hook URL DM fails after approval**: the grant already landed — the card
  says so; ask goblin to rotate the hook to resend the URL.
- **The program changed mid-review**: the tap refuses "changed since this
  proposal" — reject it and ask again so the new card shows the real base.
- **A newer proposal exists**: the older pending proposal for the same
  program reads superseded; only the newest can activate.

Programs that predate proposals are grandfathered: they activate nothing,
ask nothing, and need no reauthorization — a health check counts
`program_proposals` among expected boot tables, and the table appearing is
the only upgrade artifact. Inspect pending state straight in SQLite:
`sqlite3 ~/goblin/state/goblin.sqlite "select id, kind, state, created_at
from program_proposals where state = 'pending'"`.

## Logs

Keep raw logs private. Prefer safe Doctor findings when sharing diagnostics;
do not paste arbitrary incident excerpts into agent context. Shared CONFIG/AUTH
source fixes construct safe parser errors, but do not sanitize old logs or
arbitrary external errors. Startup acceptance consumes only allowlisted
event metadata, not a raw log dump.

Every line is JSON, on stdout (→ the journal) and appended to
`~/goblin/state/goblin.log` (the durable copy — same content, survives
journal rotation). The log level comes from config (`debug` | `info` |
`warn` | `error`).

At 32 MiB the file becomes `goblin.log.1` and a new `goblin.log` starts.
Four old files stay (`.1` is the newest); the oldest goes at the next change
(decided by the operator, 2026-12-27: rotate by size, keep a few old files).
Only the process that holds the home lock moves files; a second process that is
refused adds its one line.
The limits are `LOG_ROTATION` in [`src/log.ts`](../src/log.ts). The app's log
page and the scripts here read the old files too. Follow the live file with
`tail -F`, not `tail -f`, so the follow survives a change.

The rule the codebase holds itself to: a screenshot of weird behavior plus
the log file must fully reconstruct what the process did. Every arrival,
every send, every model and tool call, every settings change and error path
emits a line. If you're puzzled and the log doesn't explain it, that's a
logging bug — say so in chat and the bot can add the line (it owns this
codebase too).

Useful patterns:

```sh
# everything for one conversation, old files included
grep -h '"conversation":"topic:<chat>:<thread>"' ~/goblin/state/goblin.log*
# errors only
grep -h '"level":"error"' ~/goblin/state/goblin.log*
```

## Cache telemetry

Every physical model call is correlated: `model call` opens a fresh
`callId` (with the route key and truncated head/request/settings
hashes), and `model call usage` — or `model call failed` — closes it
with the usage split (`inputTokens`, `cacheReadTokens`,
`cacheWriteTokens`, `outputTokens`) plus `idleMs` and `prefixRelation`
carried over from the start observation. The same rows persist in
`state/goblin.sqlite` `model_cache_calls`. A row's per-message
`prompt_hashes` are dropped once a later completed call of the same
conversation, route and purpose replaces it, so the table does not grow
with the square of a chat's length; `shared_messages` still records how
far each call matched the one before it. `rewrite` means the prompt
lineage changed (a compaction, a settings or tool-surface change — or
drift worth a look); `first`/`same`/`append` are structural facts like
it, not proof of cache warmth, expiry or a provider bug. Expiry-based
pruning exists but is opt-in and gated on this telemetry — see
`cachePruning` below.

```sh
# aggregate usage receipts from a log file (the optional count selects
# the most recent parseable usage receipts, not lines)
bun scripts/cache-report.ts ~/goblin/state/goblin.log 200
# settled calls for one conversation
sqlite3 ~/goblin/state/goblin.sqlite \
  "SELECT started_ms, status, idle_ms, prefix_relation, shared_messages, cache_read, input_tokens FROM model_cache_calls WHERE conversation_id = 'app/example' ORDER BY started_ms DESC LIMIT 200;"
```

Doctor's `cache.contracts` finding maps the configured models to their
reviewed contract metadata and warns when a duration is unpublished or
unknown, or when the review metadata is overdue. The bounded re-check
of the public contract sources is manual and network-only — public
docs over https, no credentials:

```sh
bun scripts/check-cache-contracts.ts    # one JSON report on stdout; exit 1 on changed/unavailable/overdue
```

It fetches each pinned source URL (15 s per source including redirects,
≤1 MiB, Accept: text/markdown, at most five https hops) and reports
`unchanged`/`changed`/`unavailable` per source — `unknown` where no
fragments are pinned. `changed` means a pinned fragment drifted:
review `src/agent/cache-contracts.ts` and have the contract owner
re-pin it; the script never edits policy. Its limit matters: fragment
matching detects a pinned clause disappearing, not every semantic
addition or rewording elsewhere on the page — an `unchanged` verdict is
not proof the contract still reads the same.

### `cachePruning` — persisted tool-result pruning (opt-in)

Hand-edited only. When the block exists, goblin replaces old large
textual tool outputs **in the model-facing view** with a stored marker
(`event_projections` rows); the `events` rows keep the original bytes
forever, and the marker prints a `history_search` context address
(`toolCallId` + `offset`) that pages the original back in 8000-char
slices. A committed marker replays byte-identically on every later read
and restart — deleting the config never restores or rewrites a committed
row, it only stops new pruning. New batches commit only between turns.

```json5
cachePruning: {
  minimumInputTokens: 40000,   // last completed call on this route must report at least this
  keepRecentExchanges: 4,      // user exchanges counted from the tail that stay verbatim (min 2)
  minimumResultChars: 20000,   // a textual tool result must be at least this large to be replaced
  retainHeadChars: 400,        // leading code points kept inside the marker
  retainTailChars: 400,        // trailing code points kept; head+tail must be < minimumResultChars
  profiles: [
    {
      model: "zai/glm-5.3-flash", // the ref this profile was reviewed for (matching is on hashes; a different ref logs one warning)
      routeKey: "<64-hex>",    // sha256 of the JSON route identity — copy from the log's routeKey
      settingsHash: "<64-hex>",// sha256 of the call settings surface — copy from the log
      idleAfterMs: 3600000,    // presumed cache expiry: prune only when idle this long
      reviewedAt: "2026-10-15T00:00:00.000Z",
      validUntil: "2026-11-15T00:00:00.000Z",  // must follow reviewedAt
      evidence: "empirical",   // or "documented-expiry" — only where the contract registry supports it
    },
  ],
}
```

The `routeKey`/`settingsHash` values come from the `model call` log lines
(full 64-hex digests are stored on `model_cache_calls` rows). A profile
matches only the exact route+settings pair it was measured on; changing
thinking level or providers silently selects no profile and disables
pruning. Findings that suspend new batches — committed rows always keep
replaying — are logged once each: `cache pruning profile expired`,
`documented cache expiry unsupported for this route`, and `cache policy
contradicted — pruning suspended` (an unchanged-prefix call inside the
assumed window reported zero cache reads — the presumed expiry is wrong;
lower `idleAfterMs` or drop the profile).

The review loop for keeping profiles honest:

```sh
bun scripts/cache-report.ts ~/goblin/state/goblin.log 200   # observed idle/cache_read receipts
bun scripts/check-cache-contracts.ts                      # public contract sources still read the same
```

Re-run `check-cache-contracts` before extending a `documented-expiry`
profile's `validUntil`; `empirical` profiles are re-derived from
`cache-report` output, never treated as provider guarantees.

Committed markers inspect like any other table:

```sh
# what is projected in one conversation, and under which policy stamps
sqlite3 ~/goblin/state/goblin.sqlite \
  "SELECT seq, tool_call_id, substr(route_key,1,12), substr(settings_hash,1,12), created_at FROM event_projections WHERE conversation_id = 'app/example' ORDER BY seq;"
```

## Desktop image

The desktop pool (design/agents.md → The desktop pool) runs
`goblin-desk-*` containers from `localhost/goblin-desktop:2`, enabled by
a top-level `desktops` config block. Goblin
never builds or pulls images — a missing image errors with the build
line. Build from the repo root:

```sh
podman build -t localhost/goblin-desktop:2 deploy/desktop
```

The image pins the cua-driver release by sha256; bump `CUA_VERSION`
and `CUA_SHA256` in the Containerfile together.

Tag `:2` adds `x11vnc` and `socat` for the app's live view
(design/agents.md → Live view and operator control). Before deploying
a release with the `:2` default, build `:2`, or new desktops fail with
the build line. A desktop keeps the image it was created from: a
desktop made from `:1` still works for the agent, but its live view
closes with "This desktop's image has no live view". Destroy it and create it
again to move it to `:2`; its screen contents and logins are lost.

Desktop containers carry one capability the sandboxes do not:
`CAP_SYS_CHROOT` on top of the five wall caps, so Chromium can run
its own layer-1 sandbox as the `desk` user (operator ruling —
sandboxes keep exactly the five). The live drift check
(`GOBLIN_DESKTOP_LIVE=1`) verifies both halves: `CapEff 0x400cb`
inside the desktop and `chrome://sandbox`'s real status read back
from the page, with the screenshot and tree dump preserved under
`/tmp/goblin-desktop-evidence/`.

## Claude Code engine drift check

The claude-code engine pins the SDK's event stream as structural types
(`src/agent/claude-code/translate.ts`); after a `claude-agent-sdk`
upgrade, re-pin against the real subscription:

```sh
GOBLIN_CLAUDE_CODE_LIVE=1 GOBLIN_CLAUDE_CODE_AUTH_FILE=<path-to-auth.jsonl> \
  bun test src/agent/claude-code/live.test.ts
```

The check resolves the `claude-code` record through the given auth
file (path only in the environment, never a token) and runs one real
text-only query plus one tool round-trip through the bridge. Red means
the pinned interface moved: run one probe session, re-pin the shapes,
fix the adapter — the same rule as the t3 and gws checks. It spends
subscription quota; run it after upgrades, not on a schedule.

## Backups

Goblin's own state is under `~/goblin/`:

| What | Where | Notes |
|---|---|---|
| Conversations + history | `state/goblin.sqlite` | SQLite, WAL mode — snapshot with `scripts/backup-state.sh` (see below) |
| Settings | `goblin.json5` | plain text — the backup script copies it beside each DB snapshot |
| Secrets | `auth.jsonl` | guard this copy like the original — plain `cp` while readable |
| Identity, notes, skills, attachments | `workspace/` | plain files |

The state database snapshot is manual, not scheduled:

```sh
scripts/backup-state.sh        # snapshot + keep the newest 10
scripts/backup-state.sh 30     # snapshot + keep the newest 30
```

It runs sqlite3's `.backup` — the online-safe copy that reads the live
WAL consistently without checkpointing or mutating the source —
`quick_check`s the result, names it `state/backups/goblin-<UTC>.sqlite`,
copies `goblin.json5` beside it, and prunes only its own stamp-shaped
files to the newest *keep* (hand-named backups are never touched). Run
it before risky operations and as often as feels useful; the DB is a few
megabytes, so a snapshot is instant.

Never `cp` `goblin.sqlite` or its `-wal`/`-shm` sidecars while the bot
runs — a raw copy can split a WAL commit mid-flight and restore nothing.
A `.backup` file is a complete standalone database: no sidecars needed.
WAL checkpointing is left to SQLite's autocheckpoint; a manual
`PRAGMA wal_checkpoint(TRUNCATE)` or `VACUUM` rewrites state and belongs
only to a stopped service — neither is routine maintenance.

To restore: stop the service, move the live `goblin.sqlite*` files aside,
copy the chosen backup to `state/goblin.sqlite` (make sure no stale
`-wal`/`-shm` sidecars remain), restore `goblin.json5` alongside it if
needed, start, and watch the boot log.

Strays observed in `state/` (audit, 2026-10-12): `goblin.db` (0 bytes, an
earlier database name) and `goblin.sqlite.pre-requeue.bak` (a one-off
manual snapshot), plus the dated `pre-legacy-purge` set already under
`state/backups/`. None are live; archive or delete them by hand if you
want them gone — nothing removes them automatically.

Pass-keys bootstrap credentials and encrypted profile snapshots live in
the persistent OS wallet, outside `~/goblin/`. Include the wallet's
supported encrypted backup/recovery path in the operator plan; do not
export plaintext secrets into workspace files or logs. Offline recovery
needs an available, unlocked snapshot; remote re-sync also needs the
scoped agent/bootstrap to remain valid.

Optional long-term memory lives in Hindsight/PostgreSQL, separately from
Goblin's SQLite conversation state; include the separate
[memory backup/recovery plan](memory.md) when enabled.

The checkout itself (`little-goblin/`) holds no conversation state — it is
re-cloneable, but installed units and home shims still refer to its path, and
`app/dist` must be rebuilt and published through an approved rollout.

Peeking at history directly is fine (read-only!): the `conversations` table
holds one row per topic/chat, `events` holds the messages as JSON. But
treat the database as the bot's memory, not an editing surface — write to
it only while the bot is stopped, if ever.

## Troubleshooting

| Symptom | Check |
|---|---|
| Service crash-loops or won't start | Run installed Doctor with the intended checkout/home/service PATH; inspect journal privately if needed. Older deployed code/logs can still contain parser fragments — do not share raw errors |
| `insecure permissions … chmod 600` | `chmod 600 ~/goblin/auth.jsonl` — group/world-readable secrets are refused, not warned about |
| `no secret named "…"` | `auth.jsonl` needs `telegram`, every configured provider `auth` name (Codex uses its own OAuth file), configured optional auth refs, and every search/fetch step's name (blank = the kind's own record — see `authDefaults` in `src/config-schema.ts`); create/edit privately with mode 0600 |
| Secret command fails | For `pass-keys`, check `status goblin-dev` and `journalctl --user -u goblin-keys`; check wallet unlock/availability and snapshot/key presence first. Fix bootstrap/profile/item grants and explicitly `pass-keys warm goblin-dev` as needed. `get` never fetches remotely on a miss. Don't print values. Auth edits/rotated resolved keys need an approved Goblin restart; service `PATH` covers `~/bin` and `~/.local/bin` |
| Key sync fails but the bot still works | Last-good snapshots remain usable; `pass-keys status` reports age/availability. Repair the background sync without deleting snapshots or bypassing the scoped agent |
| Keys unavailable after reboot | Persistent snapshots need an available, unlocked wallet. Linger is not wallet unlock; PAM auto-unlock is unverified. Foreground reads fail loud rather than waiting for Pass |
| Bot runs but never answers | your user id in `operators`? The log names refusals and drops with the id. DM `@userinfobot` to confirm yours |
| Settings button missing/stale | Set `publicUrl` in Settings; saves apply it without restart. Bootstrap/recovery file edits need validation and an approved restart |
| Mini app won't load / `load failed: 401` | open it from the Telegram menu button (not a bare browser tab); logins older than a day expire — close and reopen |
| `config would remove your own telegram user id` | the save you're attempting drops your id from `operators` — fix the field, save again |
| Voice notes the model "can't hear" | `transcription` unset, or its provider was down — the log says which; the file itself is still in `attachments/` |
| `/memory` says degraded — blocked retention(s) | a retention failed permanently (e.g. provider credit ran out). `/memory` lists the short doc id + error; `/memory retry` resends with a fresh operation id (replays of the old one are dead server-side), `/memory dismiss` drops it (kept for audit). The app's Memory page shows the same status and has buttons for both. The affected topic got one notice when it first blocked |
| `/app/` answers 500 / "app client not built" | The client is a build artifact: absent on a fresh clone, and inside a release it means that release's build never finished (a complete release always has one — design/deploy.md). In a checkout, `bun run app:build` then re-check assets; on prod, deploy the commit instead of building in place |
| `/app/` asks for a token you didn't expect | the server is in bearer mode — `appToken` is set in `goblin.json5`; paste the value of the `auth.jsonl` record it names. Never had a token? `appToken` was probably just added — it's boot-pinned, so a running process ignores the change until restart |
| `/app/` shows "The stored token stopped working" | the `auth.jsonl` record's value rotated (rotation needs a goblin restart to take) — the app's own "Paste a new token" door clears it |
| All speech synthesis suddenly fails | the Edge endpoint is unofficial and drifts — check the log, then update the bot |
| `ffmpeg` warnings at boot | install `ffmpeg` — voice features and large-file transcription need it |
| Thinking levels look wrong for a model | capability catalogs (models.dev, OpenRouter) refresh daily and are cached in `state/` — a failed fetch warns and falls back safely; it heals itself |
| `sandbox disabled with N tracked container(s) still standing` | the `sandbox` block was removed/emptied — the tool is off, so no call ever runs the idle sweep and the containers keep running. Remove them by hand: `podman rm -f <names>` (the warning lists them; `podman ps -a --filter label=goblin.sandbox=1` catches any row-less strays too). Stale rows left behind are inert while the block stays absent — if you'd rather they not seed a recreate on re-enable, `DELETE FROM sandboxes` on the stopped service clears them |

Can't pin it down? Share safe Doctor findings. If an incident
needs logs, inspect the relevant `state/goblin.log` excerpt privately and review
it for credentials before sharing; never paste auth/config values, parser
fragments or an unreviewed raw log dump.
