# Request runtime

Start with [`runtime.ts`](../src/runtime.ts) and the
[runtime tests](../src/runtime.test.ts). These notes explain the choices that
are easy to undo in a refactor.

## State ownership, by lifetime

Use the lifetime of the data to decide where it belongs. The runtime owns
conversation state. An attempt starts with fresh working state; only explicit
recovery data travels to the next attempt. Do not let a half-made decision or
a partially initialized delivery hook leak across that boundary.

## The attempt loop

Keep the failure decision in one place, not in each phase. A persistence fault
must not be mistaken for a model failure and retried on another model. The
classification lives in [`runtime-rails.ts`](../src/runtime-rails.ts), with
tests for [overflow](../src/runtime.test.ts) and
[model fallback](../src/runtime-fallback.test.ts).

## Turn-module boundary

The queue belongs to the runtime, not the model loop. Pass the ability to
claim input, append history or check authority, not the mutable queue itself.
A streaming client becomes a recipient **when** its input is claimed, not
after admission: a failure in that gap used to leave a claimed client hanging
with no way to settle it (#114). See [`runtime-lanes.ts`](../src/runtime-lanes.ts)
and [`live-wire.ts`](../src/turn/live-wire.ts).

Keep lane operations synchronous: late stream attachment must not race idle
lane removal. `/stop` captures the current turn's completion, so its caller
can wait for the final history record without waiting for a later turn.

## The authority rule

An action must still be authorized after a successful wait, not only after an
error. A successful input conversion cannot give back authority lost during
that conversion. See the [action-time rule](../DESIGN.md#authority-at-action-time)
and the runtime race tests.

## Engine rules

Goblin owns request policy and its stored and streamed messages. Engines
translate at the vendor boundary; they report only the model-call boundaries
they can actually observe. Do not emulate rules for a vendor that cannot
honor them or drop shared rules simply because one vendor has fewer hooks.
The shared [attempt recorder](../src/turn/attempt-recorder.ts) keeps the
record consistent across engines. See the
[engine contract](../src/turn/engine.ts), [rule tests](../src/turn/engine-rules.test.ts)
and [conformance tests](../src/turn/engine.conformance.test.ts).

A fence settles through the turn's abort on both engines: the bump and the
cancel are one call, so no engine waits for its vendor stream to end before
it reports `fenced`. A bare bump once left a claude-code turn open until the
CLI query ended while ai-sdk settled at once (#820). See the
[epoch rule](../DESIGN.md#epochs-move-only-by-cancellation).

Historical system events stay system events on disk, but reach the model as
bracketed user-role notes. This keeps history out of the system instructions
and avoids passing a system-role message where the SDK rejects it.

**A replayed transcript keeps its role markers for goblin.** Claude Code
gets history as text, with lines such as `[operator]` and `[tool result]`.
Text from a tool result, a system event, a wake, a note or a skill cannot
start a line with one of them: the marker gets a backslash. The operator's
and the model's own text stay as written, and text with no marker is
unchanged. See
[`prompt.test.ts`](../src/agent/claude-code/prompt.test.ts).

## The turn journal

**A killed request is history, not a work item.** Shutdown and process death
use the same recovery policy. A dispatch with no recorded result may already
have acted, so boot does not resume the request and there is no manual resume.
The operator sees what happened and can start a fresh request. Boot may still
deliver an already-persisted reply; that delivers existing work, it does not
re-run it. The mechanism is borrowed from pi's message-granular history and
missing-tool-result repair, not automatic continuation.

Overflow and model fallback within the running process are different:
recorded effects must travel with the continuation so it cannot repeat them.
Reuse memory recall as well, so a continuation does not spend the quota twice.
Identify the input that actually reached the model by the store's event
sequence, not a client-chosen message id. This also keeps an unrelated queued
message from owning a reply or acknowledging scheduled work. See the
[journal](../src/turn-journal.ts), [crash tests](../src/turn-journal.crash.test.ts)
and [scheduled delivery tests](../src/wake-dispatcher.crash.test.ts).

A reply records which rows its last prompt held or missed
([`prompt-order.ts`](../src/turn/prompt-order.ts)). In later prompts a row it
did not see comes after it, and a row it saw stays before it. When a turn
resumes, a pending Codex tool change stays in front of the work already done
(#1322), and a message sent meanwhile follows that work (#1324).

Nothing resumes a turn that a crash interrupted, so its wake ends at the next
start: settled when the reply had landed, failed when it had not.

Announce a scheduled turn's failure before it has a run record. Without a
record or a failure notice, the dispatcher can re-admit the same trigger.
Shutdown is not a failure: a wake cut before its run record stays open, and
the next start runs it.
Store the reply and its landed flag atomically, so a crash cannot leave a
durable reply that recovery treats as unlanded.

Both lanes journal a `planned` row when the model asks for a tool, so a crash
before dispatch leaves the same row and crash notice on either lane. The
Claude Code lane writes that row before its bridge checks the args, so a call
the bridge rejects or the CLI denies settles its row as `failed`; otherwise it
would stay `planned` and inflate a later crash notice. The API lane writes no
row for a rejected call. The unlanded-turn progress note therefore can show a
"failed: invalid arguments" line on the Claude Code lane only. Keep it: it is
true (operator, 2026-11-22, #888). See
[`attempt-recorder.ts`](../src/turn/attempt-recorder.ts).

## Unlanded-turn progress

If work happened, make it visible even when no final reply lands. A turn
that ends in an error also keeps that error in history when it failed
before it had a run record, so the chat shows why a message got no answer
(#1167). Record
uncertain outcomes as uncertain. This is evidence, not a tool-call replay.
After cancellation, recording what already happened is allowed; continuing
the cancelled work is not. The app replaces the streamed partial with the
history record rather than showing it twice or losing it on reload. The
display copy is not a successful assistant message in the next model request.
If recording it fails, log that failure without replacing the error or fence
that ended the turn. At boot, record progress in the same transaction that
reclassifies the interrupted run, so an append failure leaves it recoverable.
A run gets one record: boot adds none when the run already left one. A stop
marks the run in the journal at once, because the process can die before the
stopped turn writes its record; boot then records it as stopped, not
interrupted (#1244). An app message whose turn had no run yet gets its record
in the same transaction that closes the boot's stranded-input window.
See [`unlanded-progress.test.ts`](../src/turn/unlanded-progress.test.ts) and
[`turn-journal.test.ts`](../src/turn-journal.test.ts).

## A turn that returns nothing

A turn that ends normally with no text, no card, no file and no tool result
the operator can see adds one line to the chat: the model returned nothing
(operator, 2026-12-23, #1235). The line is for the operator. The model view
skips it, so the next request is byte-identical without it. A mail draft or a
program request counts as seen: Telegram posts its card without a history
entry, and "send again" would draft it twice. A fresh program
run started by its program, a child agent and a guest chat stay silent. The
rule is in [`empty-answer.ts`](../src/turn/empty-answer.ts).

## The two text projections (#84 / #111)

Both projections keep transcribed operator speech. They differ on purpose:
[conversation summarization](../src/agent/compaction.ts) keeps enough
attachment and tool evidence for the model to continue the work;
[long-term memory](../src/memory/mod.ts) does not export raw tool output or
untranscribed attachments. Share transcript mechanics, not the content rules.
