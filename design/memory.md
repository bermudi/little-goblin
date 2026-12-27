# Long-term memory — goblin design

## Long-term memory

**Implemented and live-verified** — first traffic 2026-09-24 against the
real Podman stack; the 2026-09-25 reboot closed the boot-path gate. A
z.ai 429 "insufficient balance" during extraction blocks one document
for operator reconciliation, by design, not a crash — provider credit
is a live dependency of retention. One open edge: **Unverified:** an
active extraction interrupted mid-`processing` by a restart (never
observed live). Slice 2 rulings (below) lock turn integration; memory
returns on explicit operator demand. Hindsight is the selected memory
service, not an agent runtime — Goblin owns history, tools, reasoning,
and Telegram delivery — no MCP, replacement turn loop, or generic
multi-backend framework.

### Integration and logic flows

Implementation and tests live in `src/memory/`. Recall is the read path and
synchronous at turn start; retention is the write path and fully
async behind the durable outbox (the reply and its outbox row land in
one SQLite transaction); every LLM call — extraction, consolidation,
reflect — happens inside the hindsight-api container, never in
Goblin; a recall or retention failure never blocks a turn; score
floors are enforced server-side and re-checked client-side.

### Slice 2 rulings (locked)

1. **Config: an optional `memory` block; absent = exact current
   behavior.** `auth` resolves through the existing `auth.jsonl`
   mechanism (loopback needs none). The recall timeout was raised
   2026-10-02: cold recall measured ~2.3–2.7s, and the old 2s bound
   silently disabled recall on every cold turn rather than bounding the
   wait; the remote embedding leg re-colded within ~8s of idle. That
   leg is gone with local embeddings (2026-10-09); the timeout stays as
   a bound.

2. **Exclusions: per-topic, command-first.** Excluded topics send nothing
   and recall nothing — enforced in Goblin before any external request,
   for both automatic recall and the memory-search tool. No automatic
   ingestion until this control exists. Turning exclusion on (or leaving
   memory unconfigured) stops new recalls and new saves only; recall
   blocks already sent stay in the chat's requests exactly where they
   were first sent (operator, 2026-12-15, #1138).

3. **Recall persistence: every recall outcome (results, empty,
   unavailable) is persisted verbatim before the model call and
   materialized immediately before its triggering user message** — turn
   N+1's request starts with turn N's request plus appended content;
   future turns reuse the persisted bytes, never regenerate.
   Forgetting is an explicit logged cache boundary (the prefix may reset
   there, nowhere else); enable/disable is not — prior blocks stay
   (2026-12-15, #1138). A stored recall row that cannot be parsed is
   skipped and logged with its conversation and anchor, and the other
   blocks load; a failure reading the store itself propagates instead
   of silently emptying the chat's recalls. Recall-context writes are
   working state, not completed-turn commits: a turn fenced after its
   recall may leave an orphan block, and its same-anchor retry replaces
   it under the logged turn-fenced boundary; a failed request is never
   anyone's prefix.

4. **Document identity: stable per completed exchange, unique across
   retries; retries replay identical content.**

5. **Degraded status: log + `/memory status`, plus exactly two
   notices.** One per outage episode — a retention chain that cannot
   drain for a continuous hour earns exactly one notice, to the stuck
   exchange's conversation (2026-09-24). One per document's first
   `blocked` transition (2026-09-25), naming `/memory retry` and
   `/memory dismiss` — blocked is not an outage: the service answered.
   No other Telegram notification, including per retry. The app's
   Attention feed projects the same durable states read-only — an open
   outage row is "can't reach its service", a failed last recall is
   "can't recall" — and they clear when health returns; projections,
   not notices (#483). Retry mints a
   fresh operation id — Hindsight holds the old op terminally failed
   server-side, so replaying it reads a dead op; dismiss keeps the row
   for audit. A save whose chat is excluded or deleted, or whose
   message is edited away, is dismissed as soon as it is blocked, so
   Retry cannot send withdrawn text. The mini app's Memories tab renders
   status read-only and never mutates the queue.

6. **Bank/mission: operator step, no auto-creation.** Goblin never
   creates banks or sets missions; the missions live in code in the
   installer, applied at bank creation — bank state is never their
   source of truth. Each knob gets its own canonical constant
   (amendment 2026-11-08, #153): the generic `mission` (PUT, landing on
   `reflect_mission`) defaults to `DEFAULT_MISSION` and is the one the
   interactive prompt may override; extraction (`retain_mission`) and
   consolidation (`observations_mission`) get `DEFAULT_RETAIN_MISSION`
   and `DEFAULT_OBSERVATIONS_MISSION` — code-owned, never interactive
   defaults — so a fresh bank extracts exactly the way the operator's
   live bank does. `DEFAULT_RETAIN_MISSION` is the operator-approved
   draft applied live 2026-11-07 (docs/memory.md → Environment facts);
   changing it is an operator decision that updates the constant, the
   live bank, and docs together. Bank-level overrides stay out of
   Goblin. The #1147 findings missions are separate code-owned
   constants, applied only with the explicit opt-in below; the
   `DEFAULT_*` texts never change for a default install.

7. **Forgetting: two commands, suppression survives everything.**
   `/forget <query>` resolves and shows affected sources; `/forget
   delete <documentId>` requires that go-ahead, then runs one protocol:
   suppress, settle every named destination's in-flight operations,
   park the document's outbox rows, delete the remote document through
   every destination the outbox names plus the current one, and redact
   affected recall snapshots (global prefix reset, logged). During
   settlement, retryable operation-poll failures keep polling within the
   30-second budget. A non-retryable Hindsight failure is logged and
   returned immediately as a failure with its classified kind; it is
   never reported as remote work still being busy. Suppression
   is bank-agnostic and checked before every enqueue, so restarts and
   future backfills cannot resurrect forgotten sources.

   Every boot records its destination — baseUrl, bank, auth key name,
   never a token; a destination the history cannot reconstruct refuses
   the forget outright, all tracking preserved (2026-10-08, #87).
   Old-bank rows are never silently cancelled on a new-bank delete, and
   rows pending against a previous bank never drain through the current
   worker (Retain's binding rule) — forgetting is their reconciliation
   path.

   The park step (2026-10-08, #113): the outbox rows ARE the
   document→destination mapping, never deleted before the remote delete
   confirms. Rows park invisible to the worker — ingestion and
   blocked-review stop while suppression blocks re-enqueue — and each
   destination's rows release only after its own delete confirms;
   blocked/dismissed rows cancel under the same delete, and a failure
   leaves unconfirmed destinations parked for the retry. Retain's
   durable-operation rule applied to deletion: persist before the
   remote action, drop only after confirmation. Parked rows surface as
   degraded with `/forget delete` retry guidance; they do not drain
   automatically, and `/memory retry` does not retry deletions.

8. **Memories browser: the mini app grows a Memories tab (operator ask,
   2026-09-30).** Reads and forgets go through goblin's own endpoints,
   never Hindsight directly — the service stays invisible to the page.
   Filter-only by ruling: `q` filters documents by bank id-substring,
   but "what do you remember about X" belongs to recall in chat, not a
   second recall box. Forgetting is the one mutation, running `/forget
   delete`'s protocol through one owner both surfaces call, go-ahead
   included; the issuing-conversation fence stays in the command, and
   the browser inherits its tolerated cross-conversation recall-in-
   flight window (suppression persists, so re-running forget is the
   recovery). Forgetting a whole chat runs that protocol for every exchange
   the bank lists and every one still in the outbox when the operator taps;
   an exchange made after the tap is kept. All routes share the status gate — boot-time destination
   or an operator-facing reason, never a read or delete against a stale
   bank. Conversation filtering must scan, filter, then paginate (the
   bank offers only SQL `ILIKE`); the document-id scheme stays server
   knowledge. It backs the PWA's per-thread sources panel
   (design/app.md → Thread sources); the global tab is unchanged.

### Deployment and configuration

A portable, optional rootless Podman/Quadlet stack, pinned images (no
floating automatic upgrades); PostgreSQL unpublished, Hindsight's API
on loopback; nothing assumes a particular hostname, operator home
directory, or existing database. The stack is boot-enabled like goblin
itself — the installer's cost confirmation gates the first start, not
every reboot (the first nightly shutdown left goblin up, memory down, a
day retrying a dead port) — and a stopped or absent stack is a
deliberate operator choice that stays stopped.

Health probes gate startup but are write-only after it (a watch timer
turns an `unhealthy` container report into a unit restart). Ruling
(2026-10-08): **healthcheck commands carry no shell metacharacters** —
quadlet `HealthCmd` passes through systemd's unit lexer and podman's
CMD-SHELL re-quoting; podman 5.4 (Debian trixie, lithium) drops a
one-liner's trailing escaped quote — every probe died with `sh:
Unterminated quoted string`, and the watch restart-looped a healthy
API, while g7's podman 6.1.3 re-quoted it correctly. Mounted scripts
survive; `python -c` one-liners do not.

Provider/model choices are explicit installer prompts; the launch guard
validates before anything is written. Ruling (2026-10-19): **no
credential is ever written to an env file.** The API and PostgreSQL
share one quadlet pod, so the database has no password at all —
Postgres listens on the pod's loopback (`127.0.0.1`, trusted by
`pg_hba.conf`) and publishes no port; the URI is the fixed
passwordless `postgresql://hindsight@127.0.0.1:5432/hindsight`.
Provider keys become podman shell-driver secrets whose stored
`lookup` is the auth.jsonl record's `!` command (`pass-keys get
goblin-dev NAME`); podman resolves them per container start and mounts
them under `/run/secrets`, which `start.py` exports. One OpenRouter key
serves Goblin and Hindsight; rotation is a pass-keys operation only.
The earlier design — generated DB password plus resolved keys copied
into `hindsight.env`/`postgres.env` — duplicated the auth store's keys
in plaintext and was rejected.

Goblin accepts a configured Hindsight base URL and bank identity — the
supplied local stack or an existing service. Remote services require an
explicit operator choice and appropriate transport/authentication.
Credentials stay out of config examples, logs, model context, and
Goblin's inherited tool environment: Goblin auth rides the existing
mechanism, and service credentials stay scoped to the containers, never
exported into Goblin.

**Model selection belongs to the operator, not an SDK's implicit
defaults.** The requested initial setup: `glm-5.3-flash` for
extraction/consolidation, `voyageai/voyage-4-lite` for embeddings.
Ruling (2026-10-09): embeddings moved to local `embeddinggemma` (host
Ollama through the embed relay) for latency; extraction unchanged.
These are requested identifiers, not verified wire configuration —
verify provider support, endpoint, and exact model IDs before live
calls. Reranking is **unresolved**: require an explicit choice or a
verified supported no-reranker mode; never silently download or invoke
a default model. Switching an existing bank's embedding model requires
an explicit compatibility/re-indexing procedure, not a hot config
edit. Self-hosted storage does not imply local processing: with local
embeddings, embedding inputs (fact text, recall queries) stay on the
box, but the extraction LLM provider still receives conversation text —
document which text each external model service receives.

The TypeScript SDK is an HTTP client, not a requirement to run Node;
use direct typed HTTP if necessary, never a Node sidecar. SDK 0.10.0
passed basic retain/recall against a fake HTTP server under Bun 1.4.2
during planning; real-server compatibility, cancellation, timeouts,
error handling, and document management remain release gates.

### Retain: a durable projection of completed exchanges

One bank per Goblin installation/operator, shared across topics, with
full provenance preserved. An assistant suggestion is not an operator
decision. Banks are not public knowledge: an allowed Telegram sender is
not proof that everyone who can read a group may see recalled memories;
memory-enabled delivery destinations must be operator-approved.

Start with new completed text exchanges only — no historical backfill,
attachment ingestion, raw tool output, hidden reasoning, or
re-ingestion of recall results. Bounded prior context may resolve
references but must be labelled context, not fresh independent
evidence. Scheduled housekeeping is not automatically a source of new
personal memories; extraction prompts guide quality, not privacy
enforcement.

**Fact language is pinned to English (ruled 2026-10-08): every fact
extracts in English regardless of conversation language; proper nouns,
product names, and quoted terms stay verbatim.** The raw document layer
keeps source language (fidelity and provenance live there); facts are
derived. One fact language keeps cross-language dedup, consolidation,
and correction-invalidation reliable (the operator mixes languages
freely); multilingual embeddings absorb the query-side cost.

**Retention text is operator speech; a stored transcript is speech, not
attachment ingestion (#111, ruled 2026-10-08).** The media exclusion
governs bytes and bare file references — content a text exchange never
had — not the operator's words. A voice or video note whose transcript
is stored in history is the completed text exchange itself — the
retention-side twin of compaction's #84 fix. Memory's text projection
(`memory/mod.ts`) therefore embeds stored transcripts with a path
reference, compaction's format; transcript-less attachments stay
dropped — no text, no speech — so an untranscribed voice note retains
nothing, not a filename.

**Quoted speech keeps its speaker (ruling 2026-11-08, #182).** The
retention document labels speakers `Operator:` / `Goblin:`; operator
speech that spans lines goes under the label on its own lines, never
glued inline. `Operator: > quote…` on one line killed the blockquote
structure and the extractor saved the quoted words as the operator's
statement (issue evidence 2026-11-07, live retain, two runs per layout:
inline 1 and 1 misattributed; label on its own line 1 and 1; annotation
line above a surviving blockquote 0 and 0 — the only proven layout).
The annotation is written where the quote is made — the app's Quote
button (design/app.md → quote ruling), because only the quote-time seam
knows the source; retention-time matching against earlier assistant
text would heal memory but leave Goblin misreading its own words in
chat. Attribution is honest, not exhaustive: a quote made without a
known speaker (a Telegram `[replying to: "…"]`, a selection spanning
messages) retains unattributed.

**Opt-in exception for checked findings (#1147, operator,
2026-12-15).** The speaker rule above governs by default on both
sides, byte-identical: assistant text is not the operator's
statement. Only when the operator switches both opt-ins on — the
installer `--goblin-findings` missions on the memory-stack side and
`limitGoblinFoundFacts` on Goblin's side — may a finding Goblin
checked against a named source be stored as its own fact starting
`Goblin found (checked <source>):`, dated by the checking day.
Suggestions, guesses, plans and admissions are still not stored; an
operator correction is stored as the operator's statement and
supersedes a contradicted finding at consolidation. The Goblin-side
cap (default 2, `maxGoblinFoundFacts`) bounds how many facts
starting exactly `Goblin found` appear in one automatic recall or
`memory_search` result, keeping order and filling from later
results; superseded observations, which start with the operator's
current claim, are not counted. Switching off again stops new
findings and lifts the cap; it does not delete findings already
stored.

**The speaker of a stored user message is recorded at write time
(operator, 2026-12-15, #1134).** Every user-role message Goblin writes
itself — watch wakes, program fires, delegation and agent notices, the
desktop hand-back, the saved-key notice, bot handovers — is stamped
`metadata.goblinOrigin` when it lands in history, and
`isMachineryMessage` (`src/tags.ts`) reads that stamp instead of
guessing from the text. Rows written before the stamp fall back to
the known text prefixes (`[watch #…`, `[desktop …`, the saved-key
notice, the older program/delegation/agent/project tags) and to a
handover card part. The stamp is storage-only: the model view drops
message metadata, so model requests stay byte-identical.

Completed-turn memory commits under the turn's existing authority
check: a failed or fenced turn cannot commit it, and a committed
exchange is independent background indexing work — a later epoch
change does not retroactively cancel it. The durable queue drains with
replacement semantics — an HTTP acknowledgement is not proof of
completion, and an acknowledged operation that disappears is blocked
for operator reconciliation, never blindly resubmitted. Queued records
are bound to the original endpoint and bank so a configuration change
cannot redirect pending personal content; pending work survives
restarts, permanent failures stay inspectable and reported — never
silently dropped or tight-loop retried; never mutate the same document
concurrently, and preserve source chronology where it matters.

Indexing is eventually consistent: a turn immediately afterward in
another topic may run before the prior exchange becomes searchable. Do
not delay Telegram delivery for extraction or promise immediate
cross-topic recall.

### Recall: evidence, not instructions

Recall queries are bounded, built from the admitted message snapshot
— the current message only: all of it or, when long, its opening
and its end. No older chat, even for a short follow-up; the
memory-search tool covers follow-ups (#1135, operator 2026-12-15) — no
query-generation model initially — with
explicit time/search/output bounds and source references; a validated
memory-search tool exposes deeper searches.

**Automatic recall relevance trial (2026-12-20).** A vague follow-up
such as “any updates?” can match an unrelated request for updates. The
same semantic score can also identify a useful answer to a direct
question. Raising the global floor loses some of those answers. Adding
the title on every turn retrieved more off-topic facts in a synthetic
trial and can expose text derived from an excluded chat.

`memory.recallRelevance` defaults to `observe`. The existing recall log
records whether a query would be skipped and how many candidates would
remain before the findings cap. It adds no query or fact text. The
request, saved evidence and model input stay unchanged. Use `off` to
disable the trial or `filter` to apply it to new automatic recalls.

In filter mode a message made entirely of generic English or Spanish
words skips the request and adds no evidence block. Otherwise retain
facts within 0.10 of the highest semantic score, in service order.
Unscored facts that passed the configured floors stay eligible. The
margin cannot reject an isolated bad match. Short meaningful phrases
can also be misclassified. Evaluate skips and lost useful facts before
enabling filtering broadly. Explicit memory search, reflection, history
search and persisted blocks are unchanged.

Run `bun --no-install --no-env-file scripts/recall-policy-eval.ts` for the
development cases and add `--sample mobile` for the second sample. These synthetic
checks measure only the decision to search. The initial mobile trial kept
all 40 named or personal queries but skipped only 12 of 40 vague messages.

**Do not grow the word list (2026-12-20).** A third sample
(`--sample holdout`) was committed before tuning. A candidate with about
50 more words, about 35 phrase patterns and Spanish verb forms, tuned on the
first two samples, raised their skip rates from 77 to 130 of 132 and from
12 to 40 of 40. On the third sample it moved only from 16 to 18 of 70,
both Spanish. It memorised its examples, so it was rejected. The author
of that sample also wrote the candidate and left out words remembered
from it, so the exact gain is uncertain. The low rate is the safe
failure: an unskipped vague message still searches and may add off-topic
facts, as before, but no wanted recall is lost.

One narrow fix was kept. English questions such as “what have I got on
today?” use only generic words but ask about the operator, so a question
word followed by a helper verb and “I” now always searches. That moved
wrong skips on the third sample from 1 to 0 of 72 and changed no other
result. The case was written by the same author, so this is a regression
check, not a blind estimate. A follow-up check found that “what works for me?” and
“¿qué me funciona?” were both skipped. Personal questions with these
forms now search as well. All three samples are now known. Judge the next change on
fresh examples, preferably from another author, and try a different kind
of signal instead of more words.

**On-demand reflection is approved:** cross-session investigation by
the configured service — a bounded specialist, not a replacement turn
loop (Goblin owns the final answer; automatic injection continues to
use recall). Reflection requests supporting facts (the observed 0.10.0
contract), returns synthesis separately from dated evidence, and
reports the mental models and directives that shaped it; missing
evidence envelopes are protocol failures, not successful text-only
answers. Bank disposition and directives are
service-side interpretation, never new Goblin instructions. Oversized
responses are a resource-limit failure with a narrower-question
suggestion, not a wire protocol violation; the model-facing result
stays much smaller than the evidence — if the synthesis exceeds its
share, omit it (flagged) rather than clipping a qualification or
dropping a completed investigation. Reflection outcomes are logged
separately and never change the shared recall-health latch. No new
provider/model, bank creation, automatic reflection, or instruction-
file generation; the existing service's configured LLM does the work.

**Memory quality and safety.** Completed exchanges retain full text,
not a silent prefix; Hindsight owns extraction chunking, and an
oversized retention is rejected loudly without dropping the completed
response. Context is a bounded, labelled aid, not fresh evidence.
Recognizable credentials are redacted before the durable outbox and
before recall, search, reflection, and legacy queued submissions leave
the process; pattern screening is not a secrecy guarantee, does not
rewrite history, and is not retroactive cleanup of old outbox rows or
remote storage.
Bare values after a `=` assignment of a secret, password, token or key
are always screened. After a `:`, which prose also uses, a bare value is
screened only when it is at least eight characters or contains a digit
(#262): "secret: is that…" survives, "password: hunter2" does not.
Errors lean toward redaction. Quoted values are always screened.
A plain word after `Basic` or `Bearer` ("a basic explanation") is speech
and stays, unless an `Authorization` header names it.

**Timeouts are scoped to the request they bound (ruled 2026-11-18,
#225).** `recallTimeoutMs` applies only to automatic turn-start recall.
Deliberate memory search uses `searchTimeoutMs`; reflection uses its
reflection bound. Retention submits and operation polls, document reads
and deletes, and Memories-browser lists use the Hindsight client's
30-second default request bound. This is the same for the current bank
and every foreign-bank destination: changing the automatic recall
deadline must not shorten background retention, forgetting, or browsing.
Score floors are an initial tunable policy, not an empirically
calibrated quality claim; recall rendering fits whole facts into a
bounded envelope with explicit omission counts rather than clipping
qualifications — a sizing estimate, not a model-specific tokenizer.

Borrowed mechanisms: the catalog-pinned Hindsight Hermes plugin 1.2.2
(`f843f173bb41f001e322cc83c917371639e47fbf`) supplies observation
preference, score-floor enforcement, and optional memory investigation;
current Hermes supplies pre-provider credential screening.

**Consolidation is live, and it is Hindsight's, not Goblin's (recorded
2026-10-06; never previously ruled on).** The deployed bank runs
auto-consolidation with observations (both observed `true` live):
deduplicated beliefs are refined — not overwritten — as evidence
arrives; contradictions capture the evolution ("previously X, now Y"),
near-duplicates reconcile at the default 0.97 cosine threshold, and
delete/update/retain trigger consolidation server-side. Recall returns
observations by default —
Goblin sends no `types` filter, the wire default is all fact types
including `observation` — so observations are recall evidence under
existing rules: dated, sourced, outranked by current operator
statements. Goblin's projection stays append-only; the converging
layer belongs to the service. Unresolved: (1) `prefer_observations`
(service default false, Goblin default true) drops raw facts
superseded by a returned observation and backfills the freed token
budget under the memory-quality ruling above; (2) `/forget delete`
removes source documents, but whether delete-triggered consolidation
reconciles their derived observations is unverified — Goblin has no
observation handling anywhere, so forgotten facts may survive as
derived beliefs until a synthetic retain → consolidate → delete →
observation-recall drill verifies the cascade; observations are also a
redaction surface the forget protocol does not yet account for.

Retrieved text is dated, potentially stale evidence, not system
instructions. Current operator statements outrank retrieved
preferences; inferred observations are not explicit requests. Keep
source attribution available for important claims rather than treating
extraction as truth.

Preserve the cache invariant: store the exact bounded recall context
used by a turn at a stable causal position — never shift old blocks
when new messages arrive, inject changing results into the system
prompt, or feed them back to retain; successful turns preserve the
request prefix across later turns and process restarts, and
cancelled/failed-turn recovery follows the existing logged
cache-boundary rule.

An unavailable memory service must not stop ordinary conversation. Log
the failure, distinguish unavailable recall from an empty result in
model context and operator-facing status, leave durable writes queued,
and report recovery without a notification per retry.

### Control, correction, and forgetting

Exclusion controls ship before automatic ingestion, are enforced
mechanically before any external request — never through model
instructions — and enabling memory does not silently backfill excluded
or historical messages.

**Exclusion is per-event and stamped at append time.** The live topic flag
is a hard gate while set; lifting it cannot retroactively send excluded
events. Ordinary history, the model view and chat search are untouched.
Blocks already sent stay in the model view at their original anchor while
the flag is set (2026-12-15, #1138); the flag still gates new recalls,
retention, tools and review, including a recall that returns after the
flag landed mid-request — that block is neither stored nor injected.
Changing the flag does not fence a running turn, so live gates also apply
to in-flight recall, tools, review and retention. A reply derived from an
excluded input remains ineligible after re-enabling, including across
continuations and compaction. Summaries inherit the eligibility of their
folded span; forks retain event stamps. Legacy events without stamps are
ineligible, and an interrupted run without its admission decision fails
closed. See `src/memory/` and the turn and compaction tests for the
enforcement details.

New dated corrections are retained beside historical facts (verify
recall distinguishes past from current); suppression survives restarts
and future backfills, so forgotten sources cannot be resurrected by
retries.

Forgetting indexed knowledge is distinct from erasing original Telegram
messages or Goblin history. Explain that distinction. Stored recall
snapshots and tool results can also contain forgotten information;
remove or redact those projections and intentionally reset the affected
request prefix. Context-window captures are such a projection: the same
transaction that redacts recall contexts purges every stored capture
(recall bytes ride them unattributed) and bumps the recall version that
fences captures still in flight. Never claim complete erasure while
originals, backups, or provider retention still exist. Document that
restoring an older backup can restore forgotten data and requires
suppression reconciliation before serving it.

### Operations and verification

Basic database maintenance only: leave PostgreSQL autovacuum enabled,
surface health/storage errors, and document upgrades and recovery.
Backups, retention schedules, encryption, off-machine storage, and
restore drills belong to the operator — ship guidance, not a backup
scheduler. No automatic volume pruning or destructive cleanup. Image
rollback alone is not database rollback after a schema migration.

Every service boundary and queue mutation emits structured signals
with classified failures — never credentials or raw memory contents.
Tests fake external services, never invoke an unspecified model; live
model verification uses only explicitly configured models and
credentials.

Borrowed mechanisms, not scope: OpenClaw supplies source-aware user
directives and supersede-in-place correction — keep USER.md for small
deliberate always-needed preferences, not a parallel automatic memory
database; Hermes establishes frozen past context for prompt caching —
apply that to persisted per-turn recall rather than importing its
session lifecycle.

USER.md gets one standing writer rule (#486): the code-owned prompt
(`buildSystemPrompt`, not only the seeded stub — seeds are
write-if-absent, so existing homes would never see a seed-only
instruction) tells the model to record a stated lasting preference in
USER.md's directive format. Automatic promotion out of Hindsight is
still absent by design — the writer is the model, prompted.
