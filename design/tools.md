# Tools — goblin design

## Tools (v1)

`memory_reflect` is on-demand — not automatic recall or an autonomous turn
loop — and stays out of the script tool's callable set because it invokes a
model.

**Tool policy is declared, not matched by name.** `src/agent/tool-policy.ts`
holds one descriptor per tool (`TOOL_POLICY`, typed over the closed `TOOL_NAMES`
tuple): `replay` (safe reads re-execute under the retry guard; everything else
refuses as an unowned repeat), `output` (untrusted taints a script's output),
`composes` (nested-call expansion), `scriptable`, `guestSandbox` (the sandbox persona's allowlist —
`search`; the row for codex's hosted `web_search` is also on it, but that
tool is unmounted, [web.md](web.md)) and `guestChannel` (kept on
guest-channel turns). Consumers call
`policyOf(name)`; a name with no row (a future dynamic/MCP tool) gets the
conservative default — replay-unsafe, untrusted, not scriptable, no guest
exposure. A new tool adds its row; `src/agent/tools/mod.test.ts` fails if a tool
mounted by its fixture has none (coverage is only what that fixture mounts). The former `SAFE_READ_TOOLS`, `SCRIPT_CALLABLE`, `SANDBOX_TOOLS` and
`GUEST_CHANNEL_EXCLUDED` lists are gone.

Working outside the conversation's cwd is the agent's own business (`cd x &&
…` inside `bash`). The bash description's doctor shim is diagnosis only —
never repairs or restarts ([Doctor](doctor.md)).

**Root schemas stay flat.** A root `discriminatedUnion` serializes to
root-level oneOf that some providers cannot generate arguments against —
every call arrives as `{}` and fails validation (it took out mail Sep 28);
the per-action contract is a discriminated union enforced inside `execute`.

**Tool-call repair is rule-based, never a model re-ask** (ruling
2026-10-24): `streamText`'s `repairToolCall` (`src/agent/tool-repair.ts`)
rewrites an invalid call only when a rule applies — JSON5-strict syntax
slips, and a top-level property whose schema type is object/array
(anyOf/oneOf included) holding a JSON string gets parsed into place.
`NoSuchToolError` and unparseable (truncated) input are declined; a
repair that still doesn't validate surfaces as the usual tool error.
Every attempt logs `tool call repaired`/`tool call not repaired` with
the fixes or the reason. Per-tool input repair (e.g. `ui`'s
`normalizeUiInput`) stays the tool's own validator concern.

`speak` synthesizes and hands the bytes to the turn's delivery sink — it
does not send; the sink owns the Telegram call, so "Telegram send is
delivery, not a tool" stays true and voice notes ride the same serialized
chain and authority fencing as text (a `/stop`'d turn can't emit one).

`generate_image` files land in the attachment store — the saved path stays
the durable artifact — and ride the turn's delivery sink; an uncertain
delivery (`DeliveryUncertainError`) is reported, never retried. Guest
channels exclude it like the other provider-calling tools.

`program` and `delegate` are bound per-turn to the running conversation, so
what they create is pinned to the chat/topic it was born in; the model never
handles chat ids.

**Tool results are text by default; media rides only where the pipe
verifiably carries it** (ruling rewritten 2026-11-17, issue #606 —
probe-verified per provider kind, `scripts/probe-tool-image*.ts`).
`ToolOutput` has three variants — text, json, and `content` (text plus
image parts). Content is the only image-bearing variant, and it is
model-facing only: the durable stored output stays a small JSON
descriptor string, so event projections, pruning and window captures
never see bytes.

Per-pipe evidence for image-bearing tool results (sanctioned models
only, AGENTS.md → Tests):

| Pipe | Carries? | Evidence |
|---|---|---|
| openrouter | yes | Live probe: `minimax/minimax-m3.1-flash` — the post-tool request carried `image_url` `data:image/png;base64,…` inside the tool message and the model named the probe PNG's quadrant colors |
| claude-code | yes — gif/jpeg/png/webp | Live probe: `claude-haiku-5-5` through the MCP bridge — `callToolResult` emits an MCP `image` block and the model named the quadrant colors; PDFs have no MCP image form and stay text |
| codex | yes — images and PDFs | Since #731 codex runs the stock Responses model, which maps file parts to `input_image`/`input_file` inside `function_call_output`. Live probe 2026-11-19 plus `src/agent/codex/model.live.test.ts` (L2): `gpt-6-luna` received `[input_text, input_image]` in the tool output and named the probe PNG's quadrant colors. (Before #731 the hand-written adapter sent text only.) |
| openai-compatible | no | Tool-result content is stringified before it reaches the wire (converter-level; no sanctioned model exists on this kind) |
| responses | converter says yes | File parts map to `input_image`/`input_file` inside `function_call_output` — the document exception below; no sanctioned model on this kind, so nothing mounts on converter evidence alone |

Documents keep their earlier exception: z.ai's Responses endpoint parses
`input_file` inside `function_call_output`, and OpenRouter's normalizer
maps tool-result parts.

The mount rule (design/agents.md → Computer use → Screenshots second):
a tool that returns frames — `screenshot` on `computer` children —
registers only when the child's model lists image input (models.dev
catalog) AND `carriesMedia(kind, image, "tool-result")` holds. A cold
catalog or a failing gate means the tool is absent, never erroring.
Staleness is structural: a between-turn sweep commits a pruning-marker
projection for every frame but the newest, and `prepareStep` stubs
superseded frames in the outbound request view — image bytes never ride
every later request, and a pruned or missing PNG degrades to text.

**Bash offloads, never truncates** (ruling 2026-10-14 — Deep Agents'
"large outputs are offloaded, not truncated"; the spill-and-name rule
fetch and script already follow): over-budget output becomes a tail-heavy
head+tail window and the full output lands content-addressed in the bash
cache, the footer naming the file and the `sed -n` command that pages
through it (a byte-range command when a line is over 12,000 characters,
which `sed` cannot page). The old tail cut dropped the head for good, and a command with
side effects can't be re-run to see it. Overflowing the capture cap still
kills the process (the runaway guard); the output then says the saved file
is incomplete. The spill file is a recovery aid,
never replayed: the result string is fixed when the call returns (Cache
stability); like webcache, it is never pruned. `sandbox` keeps its tail cut
for now — container output is a separate surface. `transcribe` follows the same rule
(#668): a transcript over 15k chars returns as a head+tail window, and
the full text lands content-addressed in `state/transcriptcache`, never
pruned.

**File work is bash-only** (ruling 2026-11-27, #994). New chats do not mount
`read_file`, `write_file` or `edit_file`: the model reads with `cat` or
`sed -n` and writes or edits with heredocs, `sed` or a short script, as
current models already prefer. One fewer tool family means a smaller
tool list on each request. A chat that already sent the old declarations
on a route that resends the full tool list keeps those declarations and
callable tools until its prompt snapshot resets (#1020). Old conversations
keep their file-tool calls in history, and the app still renders them.
The skill reviewer's private staging copy still mounts the three tools
(`src/reviewer-staging.ts`).
Skill provenance and usage moved to the bash tool
([skills.md](skills.md#skill-provenance-ruling-2026-10-16)).

## Context self-management (#671)

Context notes are ephemeral to preserve the prompt prefix. Every bash
result is bounded by the output budget, so no read needs a context-fill
bound; use a child for bulk reading.

## Scripting

On demand (ruling 2026-10-10). A `script` tool: the model writes one
JavaScript program that calls goblin's own tools in a loop and returns
only the digest — a 30-fetch research sweep otherwise costs 30 tool
results in context, and the only escape was `delegate`, a whole second
harness. The cheap middle rung: context compression, not autonomy — still
goblin, still one turn. Mechanism from hermes' `execute_code` and pi's
codemode (`@earendil-works/pi-codemode`: a QuickJS VM whose only
capability is the injected tools). Not taken: hermes'
persistent kernel and remote backends; pi's `store`/`load`, `models`,
`searchTools`/deferred exposure, `mode: only`, and Cloudflare sandboxes.

- **Scripts compose tools; they never reason.** A script is a
  deterministic composition of tool calls inside one tool call:
  in-process, no model calls, no state across calls, no endpoint. The
  moment any of those stops holding it is a subagent and the non-goals
  apply. No judgment between steps: scripts are for mechanical fan-out,
  not research where step 5 depends on reading step 3.
- **In-process VM, never a loopback RPC.** Hermes' shape (a child process
  calling back over a socket) is rejected: a bash-spawned process can
  background itself past `/stop` and the epoch fence, and a loopback port
  is ambient authority for every same-uid process — delegated harnesses
  included — an MCP broker in all but name. The QuickJS VM runs in a
  worker thread per call (~20 ms); it has no filesystem, network, timers
  or process, so its reach is exactly the injected tools. Its heap is
  capped — the wasm32 default is 4 GiB, and a 2 GB accumulate
  loop ran unbounded in review: scripts are glue over
  already-bounded tool results, and g7 shares RAM with ollama and the
  memory stack. Over-allocation fails inside the script as
  `out of memory`. Measured on g7 (Bun 1.4.2): 30 parallel nested calls
  in 148 ms; a spinning `while (true) {}` stopped 203 ms after abort.
  This also keeps scripts orthogonal to the container sandbox
  (`design/sandbox.md`): no port punches through it. For bash, a
  private channel that belongs to one bash call replaces this rejection
  (operator, 2026-11-28; [decision](decisions/goblin-cli.md), #993):
  it closes when its bash call returns, and it has no port. Scripts
  stay in the VM.
- **Callable set = allowlist ∩ the turn's assembled set**, built after
  guest filtering, so every per-turn gate carries over. Delivery rides the
  sink, `mail` needs per-send human approval, agent-spawning and
  model-calling tools are out (one exception: `transcribe` stays
  scriptable for batch transcription, held back by a line in the script
  description, not by code — ruling 2026-11-18, #287), and prompting the operator's panes is
  deliberate per-call work, not scriptable fan-out. Excluding
  writes would be theater — `bash` writes.
- **Nested calls are real calls** — each runs the tool's live `execute`,
  so the runtime's authority fence wraps it, under the turn's abort
  signal. Calls that completed before a failure are not undone.
- **Nested calls go through the fence's dispatch, never a raw `execute`**
  (ruling 2026-11-01). `Runtime.fenceTools` returns new tool objects (not
  strictly pure: it also binds the input set's `script` tool to the dispatch via
  a WeakMap in script.ts, so fencing the same raw set twice throws) whose executes route through one `dispatch(name, input,
  options)` (authority epoch → journal fault → recovery guard → journal
  dispatch/result/error rows), and binds that same function into `script`
  (`bindScriptDispatch`). `script` keeps the pre-fence set only for
  input schemas and descriptors; it executes solely via the bound dispatch,
  and an unbound script refuses to run — no fallback to unfenced execute.
  So fencing no longer depends on object identity or in-place mutation.
- **Nested calls don't produce SDK tool parts** — they dispatch
  directly, so a presentation tool can't ride the allowlist alone
  (ruling 2026-10-21). `artifact` is the typed presentation seam: a
  nested call's `{artifact}` result is collected into
  `output.presentations` under the stable child call id
  (`<scriptCallId>/<n>`), kept out of the digest text so bytes never
  re-enter context, and rendered by the app through the same card path
  as a direct call. Completed presentations survive a script that fails
  afterwards — the no-rollback rule above.
- **The bounds live in the worker, before a call can post.** Upstream
  posts every call the VM makes; a cap checked only on the host would run
  after the port flooded and every args blob parsed. A local worker entry
  wraps the pinned upstream worker, bounding calls, argument sizes and
  posting before anything reaches the host. The first violation crashes
  the whole script (`kind: sandbox`) and trips the shared interrupt: the
  bound is a terminal contract, not a rejection a catch-and-retry loop can
  spin against. Queued calls are dropped when the script settles — an
  unawaited call can never execute afterwards; the host's own bounds stay
  as defense-in-depth.
- **Output is bounded, and tainted output rides fenced.** The raw output
  is windowed with the full text spilled and the footer naming the
  saved file and the `sed -n` command that pages it. Unlike webcache
  spills, a scriptcache spill is temporary — a later script's sweep may
  reclaim it, and the footer says so. When any nested `fetch` or `search`
  completed, the body rides in `fenceUntrusted("web", …)` — taint latches
  at dispatch, not on success, because a failed fetch still carries
  remotely shaped text where the script may quote it; slicing a fenced
  result strips its fence, and the script's output may quote the page
  verbatim. Untainted output stays bare: fencing local data too would
  teach the model to ignore the fence. `bash` and `sandbox` output stay
  unfenced, as they are directly.
- **The pi-codemode dependency is pinned exactly** — earlier upstream
  point releases each fixed a way a script crashed the host process.

## Vision

On demand (2026-10-06). A `vision` tool: query-driven image Q&A — the
agent asks a configured vision model a specific question about an image
file on disk, the answer comes back as text. Mechanism ported from pi's
vision extension
(`agent-extensions/pi-packages/bermudis-pi-goodies/vision.ts` +
`vision-core.ts`): targeted questions instead of one frozen generic
description, and follow-up threads keyed by absolute path + size + mtime —
a rewritten file starts a clean thread; a vision-model switch drops every
thread so a new model never "remembers" a predecessor's answers.

- **Why it exists despite the media-in-results ruling.** The pipe rule
  makes a disk image invisible to the conversation's model unless a tool
  puts it there — and only `screenshot` does, for desktop frames on
  capable pipes (above). Files the agent produces or meets (a
  browser-skill screenshot, an ffmpeg-extracted frame, a downloaded
  image) had one consumer left: the operator's eyes. The vision tool is
  the second.
- **Registration is per-mode, live-read each turn** (ruling 2026-10-05).
  The block's `mode` field defaults to `"auto"`: the tool joins the set
  only while the conversation's chat model can't consume images — the same
  two gates attachment materialization applies, catalog modality AND the
  provider pipe. A cold catalog counts as blind — a spare tool beats a
  blind agent. `mode: "always"` registers for every conversation, because
  a file on disk is invisible to a vision-capable chat model too — pi's
  read tool could put an image in front of a vision model and goblin's
  cannot (no tool returns arbitrary disk images; `screenshot` covers
  desktop frames only, above).
- **Config**: the model ref is provider-validated in config `superRefine`
  like `model` and `titleModel`, but deliberately not capability-gated at
  load time — input modalities are runtime catalog knowledge, and the
  provider fails loud on a text-only model.
- **Thinking pinned off** for the Q&A calls — a forced-thinking vision
  model answers in prose anyway and burns a reasoning round-trip per
  question.
- **`maxTokens` buys the answer; headroom buys the reasoning** (ruling
  2026-10-29): reasoning tokens count toward the provider's output cap
  on every wire goblin drives, so the first call sends
  `outputTokensFor(cfg, model, "off", maxTokens)` — the answer budget
  plus the floored rung's headroom (`design/model.md` → Thinking).
- **Timeouts are inactivity + overall, not a single wall clock**
  (ruling 2026-11-04): the call runs through `streamText` so progress
  is observable. An explicit per-attempt idle timer (production 120 s,
  `VISION_IDLE_TIMEOUT_MS`) is armed before `streamText` is even
  invoked — covering a `doStream` handshake that never resolves as
  well as a silent or stalled body — and resets only on non-empty
  semantic output consumed from `fullStream`: text/reasoning deltas
  and generated files. Stream-start, response metadata, and empty
  deltas count for nothing, so a provider emitting inert noise still
  times out — while a slowly-writing or long-thinking model can
  continue up to the overall ceiling (reasoning deltas count as
  progress, which the empty-answer retry needs to survive a floored
  thinker). The timer fires a "First chunk" TimeoutError before the
  first output and a "Chunk" one after. Inactivity alone still can't
  bound a call (a stream trickling a delta under the wire forever
  would hold the serial lane), so a separate 600 s overall ceiling
  (`VISION_TOTAL_TIMEOUT_MS`) rides the combined abort signal, shared
  across the empty-answer re-ask — `/stop`'s turn signal shares
  the same signal. Every failure — idle timeout, overall timeout,
  abort, provider error chunk mid-stream — rejects the call: partial
  output is never returned and never seeds the follow-up thread.
  Timeouts surface as TimeoutErrors naming which budget fired
  ("First chunk"/"Chunk" vs "Overall"), `/stop` surfaces the caller's
  abort reason, and `vision call start`/`vision call failed` log lines
  (conversation, model, image, duration, policy, partial char counts —
  never content) keep an in-flight request diagnosable from the log.
- **An empty answer re-asks once, right-sized from the usage split**
  (ruling 2026-10-29): empty text means the whole output budget went
  to non-visible tokens — a floored reasoning effort can still spin
  (observed: glm-5.3-flash spending all 2000 output tokens at effort
  "low", the same image answering on a manual re-ask). The wire
  reports `reasoning_tokens` inside `output_tokens`, so the re-ask
  does the math the endpoint can't: double the measured spend (a
  truncation lower bound) and re-add the answer budget. Vendor
  adapters coerce a missing split to 0, so "the spend" falls back to
  the output total — all non-visible on an empty answer — and to 4×
  the first cap when nothing is reported at all. Capped at 65_536,
  warn-logged with the measured split, and a second empty answer
  throws the budget diagnosis.
- The call's system prompt refuses instructions embedded in the image,
  and **the answer rides fenced** — same rule as search results and
  delegate screens: a vision model's reading of arbitrary image content
  is remotely controlled text; the fence keeps it from quoting goblin's
  own framing.
- **No resize.** Bytes go as-read under the same per-item cap inline
  attachments use; an over-cap image errors with the ffmpeg downscale
  one-liner. Known limit, accepted: resize machinery arrives when a real
  image flow needs it, not before.
- **Threads are process-local, keyed by conversation + image**
  (absolute path + size + mtime — the tool is per-turn bound to its
  conversation, delegate's rule): a follow-up never replays
  another conversation's Q&A about the same image, and a rewritten file
  starts clean. LRU-capped, never persisted — a restart
  forgets them and a follow-up starts fresh, which the tool contract
  permits ("may remember", not "will remember").

## Chat search

On demand (2026-09-26). A `history_search` tool: full-text search over
goblin's own conversation history — "what did we decide about X last
month?".

- **What is searched.** Typed text and voice-note transcripts of the
  operator and of goblin. A hit shows those words, not the file path. Tool
  calls, file names and system notices are not searched.
- **Scope: every conversation except memory-excluded ones**, checked at
  query time against the live `memoryExcluded` flag — `/memory off` means
  off for search too, retroactively. Excluded topics also can't wield the
  tool: exclusion means a topic recalls nothing, the same rule as
  `memory_search`. One exception (ruling 2026-10-14): `context` on the
  calling conversation's own id always works — reading your own transcript
  recalls nothing from another topic, and without it a compacted excluded
  topic could never get its folded span back. Search and `context` on any
  other id stay refused.
- **Asking by day (2026-12-21).** "What did we talk about last week?" has no
  word to search for, so search found nothing. The `days` action lists what
  the operator said from one local day to another, grouped by day and chat,
  under the same scope and trust rules as search. It lists the operator's
  messages only: they name every topic, and replies are long. Left out are
  messages the machinery wrote (program fires, reminders, notices) and
  instructions to subagents. The newest 200 fit, shared fairly over the chats
  that have messages in the range: each chat gets an equal share, and what a
  small chat does not use goes to the larger ones. Inside a chat the newest
  messages win. Every chat with messages appears by title, even when there are
  more chats than rows (then: title, count and the seq of its newest message).
  A cut chat says how many messages are not shown and gives its oldest shown
  seq and day; one line under the list says how to reach them. When space is
  short, excerpts get shorter, but each keeps at least 80 characters. A photo
  or file sent without words is listed by its name.
  When everything fits, the output is the same as before. A generated summary
  per day was rejected: it costs a model call for a question nobody may ask.
- **A question still finds its answer (2026-12-20).** Search first wants
  every word in one message. If no message has them all, it returns messages
  that share the query's rarer words and says the match is partial. Example:
  in a new roll, "what did we decide about the dishwasher?" used to return
  nothing, although the roll before it had settled on one. Words much more
  common than the query's rarest word are dropped, because questions share
  phrasing: ranking by any word put other "what did we decide" chats first.
  A stop-word list was rejected, since the operator mixes languages.
  The rarest dropped word still counts, unless half of all messages have it.
  It adds to the score of a message that also has a rarer word, and messages
  with only that word fill places left at the end. Example: "Lisbon hotel
  shortlist" puts a message about a Lisbon hotel before a job shortlist, even
  when 200 messages mention Lisbon. Only the best 512 matches are scored this
  way. That lookup compares `rowid + 0` on purpose: with a bare `rowid`,
  SQLite runs one full-text lookup per match, which took 140 ms of a 235 ms
  search over 12,000 messages. The limit: rarity cannot tell a topic from a question word, so a
  "which" rarer than "Lisbon" can still put the wrong chat first. The cost:
  a search returns more loosely related messages, each under the trust rules.
  Messages the calling chat can still see are left out; they filled the
  results with the question itself. A reply anchored to a folded turn stays
  searchable, including a reply split across the boundary. An earlier user
  question that only restates the query ranks after every other match, and
  does not count when search weighs how rare each word is. So 60 repeats
  cannot push the answer out, even at a limit of one. Such a question is
  still listed when there is room, because its chat may hold the answer. It
  is a restatement only if it has a question mark, opens like an English or
  Spanish question, or repeats a question word for word, and adds at most
  two words of framing ("hey"). A number, or a new word after the question,
  keeps it in place: it may be the answer. The cost: an unpunctuated repeat
  still ranks as a normal match if it ends with a new word or is a
  paraphrase in another language. Partial hits keep the exclusion, bot scope
  and trust rules, so an untrusted one marks the chat. The cost: a search
  that found nothing before can now mark it. The app's own search box still
  needs every word.
- Recovered content is rendered with the compaction serializer's
  projection — the tool evidence a compaction folded is exactly what
  recovery has to give back (Compaction, design/model.md) — windowed per
  event, then **fenced as historical data**: projection and windowing may
  have removed a tool result's original untrusted fence. `context` with
  `toolCallId` (and `offset`) switches to exact paging of one stored
  tool result — the recovery path pruning markers print (DESIGN.md → Cache
  stability).
