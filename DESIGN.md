# Goblin design notes

**Code defines shipped behavior.** Tests pin what must not change.
These notes explain choices and trade-offs within
[the scope set in AGENTS.md](AGENTS.md#goblin-is-a-loop-with-tools-and-connectors-thats-it).
[Docs](docs/) are for operating Goblin.

Area notes live in [`design/`](design/). Non-obvious decisions with no
existing home get a short [architecture decision record](design/decisions/).

## Domain model

An address determines where an answer belongs; do not add aliases or mirror
conversations between channels. A Telegram DM may roll to a new conversation.
The deliberate crossing is a [spin-off](design/app.md#spin-off-ruling-2026-10-03):
copy work to an app conversation and ring in Telegram, not synchronize two
histories.

## The authority rule

The operator's direction for separating untrusted reads from actions is in
[the Rule of Two decision](design/decisions/rule-of-two.md). Its gate and
action requests have shipped, with an off switch; #1012 tracks the rest.

### Epochs move only by cancellation

A turn captures its conversation's epoch at admission; a later epoch fences
it. Only a cancellation bumps the epoch — stop, `/new` and navigation,
deletion, a guest persona change — and it ends the live
turn in the same call ([`Runtime.fence`](src/runtime.ts),
[`Runtime.stop`](src/runtime.ts)), on both engines. Shutdown cancels the
running work but keeps the epoch, so a waiting wake or approval is still
valid at the next start, as after a crash. The closed runtime refuses its own
late writes ([`runtime-restart.test.ts`](src/runtime-restart.test.ts)).
Settings such as
`/voice` and `/memory on|off` are flag writes: they apply to the next reply,
and a streaming reply finishes in the mode it started in (operator,
2026-11-20, #820). [`module-boundaries.test.ts`](src/module-boundaries.test.ts)
keeps bare store bumps out of every other production file.

### Authority at action time

State read before an asynchronous operation may no longer authorize an action.
Re-check at the effect, inside the transaction for writes. Test the race by
making the competing change while the first action is waiting, not just by
checking the end state. See the
[delivery](src/runtime.test.ts) regression tests.

A crashed call may already have acted. Preserve evidence, not permission to
retry. For an external effect, record intent before acting and outcome after.
The recovery policy depends on which failure is acceptable: an uncertain
[mail send](src/mail-approval.crash.test.ts) is not retried
automatically; a [restart notice](src/tg/turn-notice.crash.test.ts) may repeat
rather than disappear. See [the journal](design/runtime-turn.md#the-turn-journal).

## Cache stability

Reusing the prompt prefix saves money and time. Append new input; do not
re-render material already sent just because time passed, a workspace file
changed, or a new attachment arrived. The materialization and replay checks
live in [`attachments.test.ts`](src/agent/attachments.test.ts),
[`prompt.test.ts`](src/agent/prompt.test.ts) and [`runtime.test.ts`](src/runtime.test.ts).

Intentional rewrites are limited to context resets (such as compaction,
forgetting or a persona change), changes to model or attachment modality,
rebuilding an unanswered exchange, editing or retrying an exchange from its
user message, a corrupt-row repair, collapsing one-use skill text, the
opt-in projection of old tool results, dropping superseded screenshots in
desktop-control child chats, with one stub text written once (operator,
2026-12-15, #1139), and converting a side chat into a bot,
which drops the bot-proposal tool from that chat (operator, 2026-12-06, #1059). Changing how a compaction marker
renders is also a one-time rewrite. Do not extend this set as a side effect
of unrelated work. A prefix hash change measures a request change, not what
the provider actually cached; see
[`cache-observation.test.ts`](src/cache-observation.test.ts) and
[`cache-pruning.test.ts`](src/cache-pruning.test.ts).
Goblin records mid-turn inserts on the landed reply and replays them at the
same step in the next view; history saved before this change keeps its old
rendering (#968, #969). Parallel tool calls run and are sent in the order the
model started them, live and in the next view.
The model reads a failed tool call the same way during the turn and in every
later prompt: the plain error message, and `{}` for arguments that are not a
JSON object or array (#1281).

[Frozen tools](GLOSSARY.md) are owned by
[`frozen-tools.ts`](src/agent/frozen-tools.ts): it stamps a chat's first
prompt and answers, each turn, which tools and wording that chat keeps
(#1072).

On Codex, Goblin saves function declarations as `additional_tools` input items
([`tool-declarations.ts`](src/agent/tool-declarations.ts)). A tool change
appends a new item and leaves earlier input unchanged; removals are announced
as text. After a compaction, the head item holds the tools declared before
the summary, and later changes still append. Switching an existing conversation costs one cold reply (operator,
2026-11-26, #959). The Claude CLI defers MCP tools and appends changes itself
(fake-server capture 2026-11-26); a redefinition reaches the model only on
its next ToolSearch load. Other routes (openrouter, openai-compatible,
responses, zai) resend the full list too, but they declare the list frozen
when the chat's prompt snapshot was born: settings edits, agent-type
edits and release changes do not reach an open chat until compaction or
reset rebuilds the snapshot, and a tool turned off since then refuses
when called (operator, 2026-12-15, #1137). On every route, old results of a
tool that is turned off keep the text or image the model first got
([`tool-results.ts`](src/tool-results.ts)); chats that already sent them raw
before this change keep them raw. The upgrade reads that from the last turn's
tool list, else the tool changes stored on the replies (a branch copies them),
else the captured context window. With none of these, results count as sent
with the tool on, so a chat whose tool was off gets one rewrite. Hosted web_search is
unmounted (#1107), so no hosted setting rewrites the head.

## Config

Settings is the routine editing surface; direct edits are for bootstrap and
recovery. Do not build a second settings workflow around the file. See the
[operator guide](docs/configuration.md) and [write path](src/config.ts).

## Module map

Prefer the owning code to a module inventory. The
[import-boundary tests](src/module-boundaries.test.ts) and
[cycle test](src/import-cycles.test.ts) enforce the executable constraints.
Goblin owns persisted messages and tool definitions so a vendor change cannot
silently change stored data. See [`message.test.ts`](src/message.test.ts) and
[`tool.test.ts`](src/tool.test.ts).

Each engine translates vendor failures to Goblin's
[`ProviderError`](src/agent/provider-errors.ts) at its edge (#770). The
runtime makes one retry and fallback policy from that shared vocabulary.

Timers, deadlines and bounded waits go through [`timing.ts`](src/timing.ts),
and [`timers.test.ts`](src/timers.test.ts) forbids raw timers elsewhere
([decision](design/decisions/timing-owner.md), #738).

Auxiliary model calls use [`generate.ts`](src/agent/generate.ts). Two cases
need a different path: vision needs an idle timeout on a stream, and
summary generation sometimes needs the exact existing prompt prefix for
cache reuse (#759).

## Non-goals

One operator, one process, one app client and an optional Telegram channel.
Sandboxed Telegram guests do not make this a multi-user product. No onboarding
wizard, third channel, plugin SDK, or Kubernetes deployment. 

## Test posture

### Memory net

A test stuck in synchronous code can keep allocating without yielding to
timeouts or cleanup on the main thread. The [test preload](src/test-memory-net.ts)
uses an independent [worker](src/test-memory-net.worker.ts) to report which
test or hook was running and stop the test process before the kernel kills
it. This is a backstop, not a reason to allow runaway tests. The
[subprocess tests](src/test-memory-net.test.ts) cover synchronous allocation,
printing a mounted DOM on failure, and parallel runs (#818).
