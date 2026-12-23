# Compaction — architecture ruling

See [`compaction.ts`](../src/agent/compaction.ts) and its
[tests](../src/agent/compaction.test.ts) for the current behavior.

Provenance: operator session 2026-11-09. Goblin's compaction was compared
against pi (`~/build/pi-mono`), OpenClaw (`~/build/testing/openclaw`) and
Hermes (`~/build/testing/hermes-agent`). The two mature agents are built for
long chat sessions and have large user bases filing issues; most of goblin's
earlier deviations from pi were reasoning without measurement. The ruling:

- **Base: OpenClaw** (itself built on pi) — tail size, split turns, the
  summary quality audit, the pre-fold memory flush, overflow recovery.
- **Early fold: Hermes** — compact at a fraction of the window with an
  absolute cap, so a 1M window never carries 750k tokens into a summary or
  into every call's bill.
- **Continuity: Hermes lean mode** — the parts made by code, not by the
  model: a regex identifier index, verbatim user messages, a recovery
  pointer. Hermes measured them on real 500k-token sessions (~49k kept vs
  ~162k, better recall; `evals/compaction/results/` in its tree).

**Rule for any future deviation:** pi/OpenClaw/Hermes behavior is the
default. A goblin difference must name a goblin-only constraint or a measured
result, in this file. "It seemed better" is not a reason.

Implementation and tests live in `src/agent/compaction*.ts` and
`src/turn/overflow*.ts`.

## Triggers

Ruling (operator, 2026-11-22):

- **Catalog window over 300k: 272,000 tokens.** Every call re-sends the
  whole context, so the cap bounds the per-call input bill on a 1M
  window and keeps the model in its good range.
- **Window of 300k or less: the window minus 16,384** — pi's
  `reserveTokens`, room for the reply. A window under 32k folds at half
  instead, so the trigger never drops below half the window.
- **Unknown window: 272,000.**
- **An `uncapped` agent type** ([agents](agents.md#agent-types)) skips
  the 272k cap: window minus 16,384 at any size.

So a 1.1M window folds at 272k (or 1,083,616 uncapped); a 200k window at
183,616; a 64k window at 47,616. The 50% ratio (Hermes) and the 256k cap
(#547) are retired. The values are named constants in
`src/turn/compact-trigger.ts`, a module with no imports, so the pre-emption
arm, the landing and the app route can all read them without an import cycle.

Hermes also runs an 85% check at the gateway, before each incoming message,
for sessions that grew between turns. Goblin does not add one: the
end-of-turn backstop folds any turn that lands over the trigger, so a turn
never starts over it from its own history. Step-boundary pre-emption cannot
cover a turn's first call (the projection is null until a step completes);
a first call that overflows rides the overflow rail.

Manual `/compact` stays a forced fold: no trigger, window possibly unknown.
`minSpanTokens` stays: a fold that buys nothing still spends a call and
moves the cache boundary. `/compact <focus>` and the app route's `{"focus":
"…"}` body carry an operator focus into the summarizer prompt —
a bracketed line ahead of the span text — so a manual fold can be steered
without touching the fixed system prompt.

## Idle fold

Claude's prompt-cache lifetime is rolling: each request restarts it. The
lifetime comes from the response's `cache_creation` split (1 hour on a
subscription, 5 minutes with an API key). Expiry is the newest normal call's
start plus the newest reported lifetime on that route. App conversations
whose newest call has at least 100k input tokens fold 2 minutes before
expiry. The fold skips when another fold ran after that call, the lane is
busy, or the cache already expired. Timers re-arm at startup from
`model_cache_calls`; other providers report no lifetime (#735).

Provenance: borrowed from t3code's "Before the cache expires" idle
compaction (`apps/server/src/orchestration-v2/IdleCompaction.ts`): same
2-minute lead. Goblin uses a 100k floor (operator, 2026-11-19 — goblin
already folds at ≤256k, so t3code's 200k would almost never fire) and
re-arms at startup (goblin restarts on every release).

## Budgets

| quantity | value | source |
| --- | --- | --- |
| verbatim tail | **20,000**, ≤25% of window | pi / OpenClaw `keepRecentTokens` |
| memory flush input | 100,000, ≤50% of window | the flush's newest slice; summaries have no cap (#871) |
| tool result in summary input | **2,000** chars | pi `TOOL_RESULT_MAX_CHARS` (#871) |
| verbatim user messages | **4,000**, newest first | Hermes lean (budgeted) |
| identifier index | **1,000** | Hermes lean |

Stored history is estimated at four characters a token, and one token for
each Chinese, Japanese or Korean character.

The window is the one of the model that serves the fold (The summary).
Small windows keep the old ratio as a ceiling: tail ≤ 25% of the window.
OpenClaw's shrink-to-fit (tail shrinks so prompt + tools + pending input +
reserve fit) is not adopted: the fold replaces everything but a ≤20k
tail with a summary, so the folded view sits far below the trigger.
Revisit only if an overflow right after a fold is ever logged.

## Cut rule: pi's cut, over causal order

Ruling: copy pi's cut-point algorithm (`findCutPoint` and its split-turn
handling in `packages/coding-agent/src/core/compaction/compaction.ts`). Walk
back from the newest entry until the tail budget is spent; cut there; never
between a tool call and its result.

- **Split turns (two pointers, #403).** When one turn alone is larger
  than the tail, the walk cannot fold it whole, so a second pointer
  halves it: `boundary_seq` moves to the exchange's trigger causal
  position (the trigger, app media beside it, and everything earlier
  fold whole; every classifier keyed on "causal key ≤ boundary_seq is
  folded" keeps its meaning), and `split_seq`/`split_part` name the one
  exception — the reply event, whose parts `[0, part)` fold into the
  summary and `[part, end)` stay verbatim in the tail (`modelEntries`
  splices the sliced suffix back right after the summary). Valid cut
  positions are **step-start part indices only, index > 0** — never
  inside a step, so a codex reasoning item keeps replaying ahead of its
  tool call; app media never carries the split name. A single-step
  reply, no forward progress over the previous row (a re-split must
  advance `part`; a later tail folds past the event instead), or a
  span under the floor falls back to today's whole-event result.
  Content a previous row already folded is never re-sent: a re-split's
  prefix slice is parts `[previous part, part)`, its whole-event span
  is empty — legal, the history summary is the previous row's model
  text unchanged — and a fold that moves past the split event carries
  that event sliced to its unfolded suffix. The
  prefix gets its own summarizer call — pi's
  `TURN_PREFIX_SUMMARIZATION_PROMPT` adapted — merged as a
  `**Turn Context (split turn):**` section. Forks copy the pointer
  whole, split included — the event copy is causal, so the split event
  rides along whenever the row does; the rewind sweep retires rows
  whose split event is rewound. The previous
  rule (never cut inside an exchange; let a huge exchange stay whole) is
  retired — it left a 130k tool output unfoldable.
- **Goblin-only constraint: causal order.** The model view sorts each reply
  next to its question (`anchorSeq ?? seq`), not by storage seq. pi's log
  order *is* its model order; ours is not. So the cut runs over the
  causal-ordered list `modelEntries` produces, and the boundary is recorded
  as a position in that order. This is the only adaptation.
- **Goblin-only constraint: completed history.** The `beforeSeq` ceiling
  below stays in front of the cut, whole or split. It came from a real P1
  bug (2026-10-26): a running exchange must never be folded.
- **Resolved (2026-11-15, #403):** pi's algorithm over causal order needed
  one more goblin-only adaptation — pi's cut walks per-message entries, so
  its split lands on an entry edge; goblin's turn is one stored event, so
  the split cuts on step-start part edges inside it. `exchangeComplete`
  stays: the whole-exchange walk still picks every ordinary boundary, and
  the split only fires when that walk's tail still holds one exchange
  that alone exceeds the budget. The Hermes no-split fallback was not
  needed.

### Completed-history ceiling (kept)

Ruling added 2026-10-26 (P1 fix, review of the same day): the walk sees
**completed history only**. Events belonging to an exchange whose reply has
not landed — a running turn's stored user event, or inputs queued behind it
(a streaming submit deliberately waits out a headless turn) — are excluded
by an exclusive ceiling (`beforeSeq`) in both the pre-empt's foldability
probe and the fold itself. Without it, a queued input alone can exceed the
tail budget and park the boundary ON the running exchange; the reply then
lands anchored at exactly that boundary, `modelEntries`' causal cut drops it
from every later request, and the summary — minted before the reply existed
— never saw it. The ceiling is derived in the runtime (`foldCeiling`): the
earliest member seq while a turn runs, else the first still-queued input,
re-read when the fold reads history so late arrivals are covered. A landed
reply needs no ceiling — the anchor rule already protects its exchange.

## The summary's identity: the boundary seq, never the id

Ruling (2026-11-08, #206): `summaryMessage` is minted at read time and rides
the model view under a `compact-<boundarySeq>` id — a legibility label, never
a classification key. Client message ids are neither unique nor trusted (the
app intake stores them verbatim), and a client message whose chosen id starts
with `compact-` is an ordinary client message everywhere: memory recall,
retention eligibility, recall-block anchoring, and the continuation visible
set.
Every reader recognizes the summary as the entry whose **seq equals the live
compaction boundary** — a seq the store assigns and the client cannot forge.
`MemoryEligibility` carries that seq (`summarySeq`) beside the span's
eligibility stamp, so the memory-bound projection, the exchange-boundary walk,
and `withMemoryBlocks` all classify by seq; a continuation reads the boundary
from the store the same way.

## Timing: pre-empt at the step boundary

The operator's ruling: pi's mid-run timing is right. Goblin compacts mid-turn
today only as **overflow recovery**; that becomes the backstop, not the
normal path.

- **Where.** The turn loop's step boundary — the same seam steering already
  uses, before every model call including the first. The trigger is
  checked there, after tools finish and their results are appended.
- **Why pre-emption beats recovery.** Recovery costs the model call that
  already failed, runs with a tail shrunk by the overflow, and is once per
  turn — a turn that keeps growing after recovery fails outright. Pre-emption
  has none of those properties.
- **What it costs.** A fold landing between the last tool batch and the final
  answer delays that answer by up to one summary call. Accepted: the
  alternative is a 400. A pre-empt fold is one summary call over the span
  (#871), on the model that serves the turn.
- **The end-of-turn fold is retired as the normal path.** The serial-lane
  queue and `/compact` keep their semantics (`Runtime.busy` still counts a
  queued or in-flight compaction).

Implementation rulings (2026-10-25):

- **A pre-empt consumes the logical turn's one fold-resume** — the same
  budget overflow recovery draws on, enforced by the same `overflowed` flag
  on the recovery. A turn that keeps growing after a pre-empt is guarded by
  the context landing (tools-off prose ending) and the overflow error
  path, in that order; both are terminal for the turn, never loops.
- **Pressure budgets the upcoming request, not the last one**: the last
  completed step's reported input plus everything appended since its
  dispatch (assistant output, tool results, steers), estimated at chars/4.
  A tool result can blow the window in one step while the previous request
  read small; null before the first completed step (pressure cannot fire
  blind — a 400 on the admitted view rides the overflow rail).
- **A trigger with nothing foldable stands down — never interrupt for a fold
  that cannot happen.** A no-op compact on the recovery rail is a terminal
  error, and the live turn's own growth is never foldable (only stored
  history is). The trigger is gate-checked with `chooseBoundary` against the
  same tail budget the eventual fold would use, under the same completed-
  history ceiling (`beforeSeq`) the eventual fold applies — queued inputs
  count toward neither the tail walk nor the boundary; a stood-down trigger
  logs and returns null. A genuinely doomed turn — live content alone over
  the window — still fails honestly through the overflow rail (a real 400,
  not a projection). Regression pin 2026-10-25 (a fresh conversation whose
  130k-token tool output crosses the trigger completes untouched) is
  settled by #403: with split turns that output folds at a step edge.
- **The context landing never fires below the trigger.** It lands at the
  higher of 85% of the window and the trigger (2026-11-22), so while a
  fold can run, the pre-empt always reaches the boundary first. The
  landing stays the backstop for a turn whose fold-resume is spent.
- **A context landing that issues at the same boundary retracts** — the
  pre-empt supersedes the tools-off ending (`TurnState.retractContextLanding`);
  the resume starts unforced with tools on. A repeat/watchdog cut never
  retracts: it is a verdict about the loop, not the window.
- **The trigger measures at `prepareStep`** (`preemptArm` in
  `src/turn/overflow.ts`): the projected upcoming request, at chars/4. An
  estimate — a trigger, not an accounting system.
- **The signal rides the overflow rail.** The `PreemptSignal` thrown from the
  step boundary surfaces as a failed outcome with `holdForRecovery`, becomes
  a `PreemptCompactError` at the runtime boundary, and flows through
  `recoverFromOverflow` unchanged — full tail, compact reason `preempt`, one
  resume with the partial continued and journaled calls guarded.
  The partial keeps the failed attempt's mid-turn inserts, so steers and
  warnings replay at the step where the model read them.
- **A failed pre-empt fold resumes unfolded — it never ends the turn.** The
  trigger fired before the window was full, so a `compact()` throw or a raced
  `noop` is not the overflow story ("context window full …") and not
  terminal: the recovery resumes on the uncompacted view with the same
  spent budget — the trigger cannot re-fire, and a still-growing turn meets
  the context landing or a real 400 as itself. Ruling added 2026-10-30:
  previously a summarizer outage ended every turn that crossed a
  threshold with a false window-full error.

Invariants carried over unchanged, because they are not about timing: the
authority fence checked before each summary call and before the pointer lands; a
failed fold writes no pointer and warns; `/stop` or shutdown aborts; the
epoch is re-compared between compaction and the resume decision; the frozen
system-prompt snapshot clears at a landed boundary — including one landing
mid-turn, where the rewrite is a sanctioned prefix move (a fold busts the
prefix regardless).

## Cache reuse: the summary rides the turn's prefix

Ruling (operator, 2026-11-16, #602). This is a deviation from pi, OpenClaw
and Hermes, which all send the span as plain text under a summarizer system
prompt. **Measured reason:** prod's `model_cache_calls` showed compaction
calls at **0%** cache read (5 calls, 258k input tokens) while turns on the
same route read 58–98% from cache. A fold runs when the conversation is at
its largest, so it was the most expensive uncached call goblin made.

- **Prefix mode (default).** The summary call sends the request the
  conversation's next turn would send — same model instance setup (codex
  session id, no `x-openai-subagent` header), the frozen system prompt
  snapshot, the turn's tool definitions, the same model view (stored
  memory blocks, pruning projection, summary entry) over completed
  history — then **one appended user message** with the compaction
  instruction. Tool definitions are the exact set the conversation's last turn
  mounted (the runtime keeps it per conversation and epoch, persisting the
  serializable tool definitions and hydrating them after restart):
  the set depends on the turn's delivery seams (`send_file`, `speak`), so
  rebuilding it from config alone changes the cached head (PR #614
  verifier finding). A missing record or newer epoch means text mode. The
  provider sees a prefix it already cached. Tool
  definitions are sent but never executed; tool choice is left as the turn
  leaves it, because a changed tool choice voids Anthropic's message cache.
  In-memory turns retain the full SDK tool set. Persisted definitions mark
  tools with `toModelOutput`; restart hydration omits that callback. If the
  summarized history includes a result from such a tool, prefix mode fails
  with a named warning and uses the existing text fallback. Otherwise the
  hydrated tool definitions replay normally.
  A reply with no text is a failed attempt.
- **The instruction** carries `SUMMARY_SYSTEM`'s rules, the operator focus
  when given, and where the verbatim tail starts (an excerpt of the first
  kept message), so the model summarizes the folded part only.
- **Audit retries** append the rejected summary as an assistant message and
  the corrective instruction as a user message — still on the cached prefix.
- **Text mode (the old path) stays** for: overflow recovery (the view just
  overflowed), conversations with no frozen prompt snapshot (a compaction
  never mints one), a split turn whose history summary did not succeed in
  prefix mode, any prefix-mode failure (logged, then text mode runs on the
  same model), and a
  claude-code fold with no session record, a session watermark behind the
  fold, a split checkpoint, or a failed fork.
- Code-made parts, the identifier index and the audit itself are unchanged:
  they read the span, not the request.
- Every fold logs `compaction summary mode` with `mode: "prefix" | "text"`
  and the reason for text mode; the call's cache read lands in
  `model_cache_calls` under purpose `compaction`.
- When an API-lane history summary succeeds in prefix mode, a split-turn
  checkpoint also replays that request prefix, cut at the split event part
  boundary, before appending the checkpoint instruction. A failed checkpoint
  retries through the existing text path. A native Claude session cannot be
  cut, so its split checkpoint uses text mode.

The memory flush and claude-code summary also ride the cached prefix
(operator, 2026-11-18, #617). The flush replays the exact last-turn tool
definitions and model view, while replacing function executors: `note` is
real, and every other function tool returns
`refused: only the note tool runs during the memory flush` without executing.
Provider-defined tools remain provider definitions. Its single appended user
message carries the existing flush rules and the kept-tail excerpt. If the
turn has no `note` tool or prefix mode is unavailable, the existing text
flush runs. A prefix-flush failure warns and the fold continues; it does not
retry in text mode.

After changing the model view or Codex adapter, the
[live prefix probe](../src/turn/prefix-summary.live.test.ts) can check the
actual wire prefix. It uses the configured Codex credentials without
printing them and sends public filler to `gpt-6-luna`, not operator history.
The filler clears the provider's measured cache minimum. Enable it only
for a real provider check; expect about four billed generations:

```sh
GOBLIN_CODEX_LIVE=1 bun test src/turn/prefix-summary.live.test.ts
```

Zero cached input on the replay is a failure. Compare the replay and warm
call's logged prompt hashes.

The claude-code summary resumes the recorded native session at its head with
`forkSession: true` and `persistSession: false`, so the stored session is
unchanged. It uses the same model, frozen system prompt, thinking settings,
MCP tool definitions, working directory, and child environment as the turn;
tools are denied by the SDK permission callback and the bridge executors also
refuse. One user text contains the folded turns in order; rejected assistant
summaries are labelled as prior attempts. The previous goblin summary is
included verbatim because native `/compact` does not store it. No session
record, a session watermark behind the fold, a split checkpoint, or a fork
failure falls back to the existing text path with a logged reason. The
goblin summary still runs before native `/compact`.

## The summary

The model that serves the request writes it. It receives the previous
summary plus the newly folded span, never the whole past (iterative, as
pi/OpenClaw/Hermes).

Ruling (operator, 2026-11-22, second, #871): handle compaction the way pi
does (`~/build/pi-mono/packages/coding-agent/src/core`, read 2026-11-22).
It replaces the same day's first ruling (own model only) and the
2026-11-02 fallback walk ([model](model.md), Model fallback list).

- **Model.** A fold inside a turn (overflow, pre-empt, and the threshold
  fold after the reply lands) runs on the model that serves the turn: on a
  fallback turn, the fallback writes the summary. `/compact` and the idle
  fold run on the conversation's model. No fold walks the fallback list.
  The stored fold's `model` names the model that wrote it. Pi:
  `_getSummarizationRequestAuth` in `agent-session.ts` ("summaries size
  their input and output from the model they get").
- **One call.** Text mode sends the whole span in one summary call for
  every reason, overflow included; nothing is chunked. A split turn adds
  its checkpoint call, as pi's `compact` does. The input is the span as
  plain text: thinking is dropped and each tool result is cut to 2,000
  characters (Budgets; pi's `serializeConversation` in
  `compaction/utils.ts`). The cut applies to the summary input only:
  `history_search` reads the same `renderEventText` and keeps 8,000.
- **Tail.** Sized from the window of the model that serves the turn
  (Budgets). Pi: `_checkCompaction` reads the window of the model that
  produced the message.
- **Failure.** Short (retryable) errors retry inside the call with a
  delay: the SDK's `maxRetries` ladder for flagged 5xx and throttles, and
  `transportRetry` (`src/agent/providers.ts`) for dropped connections,
  from 2s, doubling. A claude-code lane relies on the Claude Code CLI's
  own API retries (its `api_retry` events). Quota walls never retry. Pi's twin is
  `retryAssistantCall`. A failed prefix-mode call retries once in text
  mode on the same model. When text mode fails too, nothing is saved:
  `/compact` reports the error, an overflow fold ends the turn with
  "context window full and compacting failed: …" (Overflow recovery), and
  a pre-empt resumes on the unfolded view. There is still no
  deterministic summary (Non-goals).
- **Goblin difference: a failed threshold or idle fold is log-only.** Pi
  shows "Auto-compaction failed". Goblin's threshold fold runs after the
  reply was delivered and the idle fold runs with no turn, so neither has
  a reply to carry the error, and goblin has no notice channel outside a
  turn. The fold warns in the log and retries at the next crossing; a
  turn that keeps growing meets overflow recovery, which shows its error.
- **Rejected: own model only** (first ruling, 2026-11-22). It kept every
  summary on the conversation's model and window. But while that model is
  down (a quota wall, an outage), no fold could land even on a turn a
  fallback served, and a fallback turn that overflowed ended instead of
  folding.
- **Accepted cost.** Summary quality depends on which fallback answered:
  a weaker fallback writes a weaker summary, and every later turn reads
  it. A span too big for the serving model's window fails the fold
  instead of being chunked.

**Required headings** (OpenClaw safeguard mode, its exact list):

```
## Decisions
## Open TODOs
## Constraints/Rules
## Pending user asks
## Exact identifiers
```

**Code-made parts** (Hermes lean), appended by code after the model's text,
never passed through a model:

1. **Identifier index.** A regex pass over the folded span: IDs, numbers
   with units, URLs, paths, SHAs, error strings, quoted names. Deduped,
   newest first, within budget. Cannot be paraphrased.
2. **Verbatim user messages.** Every real operator message in the folded
   span, quoted exactly, newest first, within budget. Program prompts,
   system notes and legacy resume markers are not "real". A voice note's
   transcript is what the operator said; other audio is not. Standing
   instructions ("don't drop Herbert") are what must never decay.
3. **Recovery pointer.** The existing marker line: conversation id,
   boundary seq, `history_search action="context"`. The tool already
   exists (`src/agent/tools/history.ts`); nothing new is built.

**Carried across folds.** The stored summary is the model's text, a fixed
marker line, then the code-made sections as one JSON string per line. The
next fold parses it back: only the model's text goes to the summarizer;
the code merges the new span's quotes and identifiers in front of the
carried ones, dedupes, and cuts each list to its budget. A summary with no
marker (written before stage 2) is all model text.

## Quality audit (OpenClaw)

After the model writes the summary and before the pointer lands:

- all five headings present;
- the word-overlap check on the latest operator request was dropped:
  the code-made sections already carry the operator's words verbatim,
  and it rejected good summaries after short messages (operator,
  2026-12-15, #1144);
- the `Exact identifiers` check is dropped: the code-made index carries
  identifiers by construction.

A failed audit retries with a corrective instruction, at most **2** retries.
Still failing: **write nothing**, warn, keep the full history — the same
"failed fold writes no pointer" rule goblin already has. The previous
rejection of retry-on-deficient-summary applied to ledger folds and goes
with them.

## Memory flush (OpenClaw), gated

Before a fold, one silent model turn tells the agent to save durable facts
from the span about to be folded to its notes (`note` tool).

**The gate:** the flush runs only when the `memory` config block is absent.
With memory configured (Hindsight), events reach memory by the memory
outbox, so a flush is a wasted call. Removing the `memory` block turns the
flush on with no other change.

- A memory-excluded conversation never flushes: exclusion means nothing
  durable leaves it.
- The flush is optional maintenance (OpenClaw): its failure warns and the
  fold continues.
- Outbox order holds (checked 2026-11-09, #405): `appendMessages` enqueues
  a turn's memory document in the same SQLite transaction that stores its
  completed assistant event, and a fold only covers completed history
  (`foldCeiling`, `exchangeComplete`). So every folded event that memory
  retains was queued before the fold could read it.
- **Mechanism (operator, 2026-11-09; cache-prefix extension, #617,
  operator 2026-11-18):** one direct `generateText` call in the fold job,
  before the first summary call. In prefix mode it replays the last turn's
  exact cached prefix and tool definitions; `note` is the only function
  executor allowed to act, and every other function executor returns a fixed
  refusal. Without a usable prefix or a `note` definition, it uses the
  original text-mode request with only the `note` tool. At most 8 steps. No
  runtime turn, no stored reply: a hidden turn would run
  in the lane the fold already holds. The call sees the newest slice of the
  span that fits `inputTokenBudget`, shares the summary call's timeout, and
  logs `compaction flush` (events, chars, truncated, noteCalls). `/stop`
  aborts it and the fold together; any other failure warns.
- **Reasons (operator, 2026-11-09):** every fold except `overflow` — that
  one recovers mid-turn from a provider error, and an extra call only
  delays the answer.
- A claude-code conversation never flushes: its compaction lane is
  text-only, with no tool to save through.

## Overflow recovery

Unchanged in shape, now OpenClaw's contract stated explicitly: on a
provider context-overflow error, fold and retry the request; finished tool
calls are never run again (the journaled-call guard already does this). It
stays the backstop behind pre-emption.

One compact-and-retry per turn, as pi (`_checkCompaction`, 2026-11-22,
#871): a second overflow on the resumed attempt, or an overflow with
nothing left to fold, ends the turn with a message that says the latest
message or tool output is too big and suggests a model with a bigger
context window.

## Fold marks in the app

Ruling: a fold mark (the pill) renders **where the fold ran**, not at the
cut — pi and OpenClaw both put their compaction entry at the point it
happened, and the cut-position pill read as wrong (operator, 2026-11-09).

- Placement: after the last message whose `created_at` is at or before the
  compaction row's `created_at`. Derived at read time in
  `src/http/app-conversations.ts`; no schema change, so existing rows move
  too.
- The expanded pill names where the model's context now starts (the first
  kept message) and how many messages were kept.
- Count wording stays "messages"; a scheduled run is several messages
  (program prompt, reply, notes), and the expanded view lists them.

## Non-goals

- Provider-native opaque compaction (Codex's `/responses/compact`). Its
  contents cannot be inspected or audited, and it abandons the recovery
  pointer.
- A deterministic fallback summary (Hermes has one). Unchanged ruling
  (2026-10-04): a degraded summary silently harms every later turn; a
  failed fold writes nothing instead.
- Hermes micro-compaction (fold one exchange per turn). It breaks the
  prompt cache every turn; Hermes ships it off by default.
- Branch summarization. Goblin conversations are linear.
- A transcript dump beside the pointer. The event stream is the record.
