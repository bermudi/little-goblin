# Code enforces the Rule of Two

**Status:** Operator direction recorded; proposed design for review. Not shipped.

## Context

[Meta's Rule of Two](https://ai.meta.com/blog/practical-ai-agent-security/)
(2025-10-31) limits autonomous agents to two of three capabilities in one
session: process untrusted input, access private data or sensitive systems,
and change state or send data out. If a task needs all three in the same
context, it needs supervision. The [operator's direction on #1012][direction]
(2026-12-01):
code enforces the rule; [System One](../../GLOSSARY.md#system-one) watches and
may tighten it but never loosen it. Every personal Goblin turn starts on
the private side of the rule. [`buildSystemPrompt`](../../src/agent/prompt.ts)
loads `USER.md`, `AGENTS.md` and, for a configured bot with a memory file,
`MEMORY.md` when present. A missing file or empty chat does not grant an
exception. The separate Telegram guest persona returns before those reads;
this decision does not widen guest authority.

**What code does today.** [`tool-policy.ts`](../../src/agent/tool-policy.ts)
marks `fetch`, `search` and hosted `web_search` as `output: "untrusted"`.
Only the first two can run inside a [`script`](../../src/agent/tools/script.ts).
A script keeps a local taint flag (a record that it called an untrusted
source) and fences its digest, not its actions. [`fenceUntrusted`](../../src/agent/tools/web.ts)
escapes closing markers and adds a warning for the model. Fetch, search,
vision answers, recovered history and delegation screens use it.
[`goblin-mail`](../../scripts/goblin-mail) mirrors the fence for message reads
and requests an injection score; its search results also contain outside
text. The browser skill runs `agent-browser` through host
[`bash`](../../src/agent/tools/bash.ts), which returns stdout and stderr
without that fence or a source record. The hosted search result can reach
the model without passing through Goblin's local tool dispatch at all
([tool setup](../../src/agent/turn-tools.ts), [web design](../web.md)).
None of those labels or fences is a turn-wide authority check.

**What a tap does today.** [`app-approvals.ts`](../../src/app-approvals.ts)
places a typed marker in chat for a mail draft, program proposal or bot
proposal. The [app approvals routes](../../src/http/app-approvals.ts)
load details and send the authenticated decision to the owner, not the
model. [`mail-approval.ts`](../../src/mail-approval.ts) claims the draft
before using the separate send credential; uncertain sends are not retried.
[`program-proposals.ts`](../../src/program-proposals.ts) checks the base and
activates the grant in one transaction. [`bot-proposals.ts`](../../src/bot-proposals.ts)
requires a separate tap to create the bot. Proposed skills have their own
[install decision](../../src/skill-decisions.ts), not the shared
`data-approval` marker. These checks govern their owners, not arbitrary
host effects. The skill install decision does not make a writable host
skills folder a security boundary. [`delegate`](../../src/agent/tools/delegate.ts)
states [the ask-first rule](../../GLOSSARY.md#ask-first-harness) in its
prompt but launches without checking for a tap.

## Decision

First, a personal turn may read untrusted content or act autonomously,
not both. Once it has read untrusted content, an action needs the
operator's yes. Browser reads count ([#1013 ruling][browser-ruling],
2026-12-01). A browser output fence or a money gate on its own would leave
other paths open; neither is the enforcement plan.

Later, put reads that cause too many taps behind a reader with no private
context or credentials and no action authority. It brings back facts, not
raw text. The format and validation needed to make those facts safe for
an action-capable turn are unresolved. A free-text summary does not cross
that wall safely just because it is short.

### What counts

**Untrusted input** is content someone other than the operator can control:
pages, search results, mail, attachments, terminal and desktop contents,
external wake payloads, and derived material from any of them. A local
file, image, transcript, memory entry or old chat is not trusted just
because Goblin saved it. Carry source labels across caches, attachments,
summaries and notifications. If code cannot prove a source is trusted,
treat it as untrusted. The operator's own text is not untrusted by default;
text they quote or forward is not thereby an instruction. Deriving that
distinction from arbitrary pasted prose is not reliable; use source records
where available and do not claim to detect every paste.

**Action** means a task-directed change to durable or shared state, sending
data outside the private operator chat and its approved processing boundary,
or starting work that can do either. This includes writes to the host,
even to a private file, and granting a capability another turn could use.
Bookkeeping controlled by code (a journal row, read cache, private approval
record or the plain-text reply to the operator in the same chat) is not a
task action. This is not an exemption for model-chosen destinations, active
content, cross-chat delivery, or background retention of untrusted material.
Network reads can send data too: a lookup is only a read where the adapter
can constrain the destination and outbound data. A string in a URL, query
or form is not made safe by a GET or a “read-only” credential. If the
adapter cannot establish that the input is safe to send, require approval
or refuse it; a model's promise that the query is public does not count.
For example, a search box can send the exact query the operator submitted
for that provider, not extra strings the model drew from private context.
A fetch read path must constrain redirects and exclude internal or
state-changing endpoints; today's general `fetch` is not that proof.

Classification below is **proposed**, not a new interpretation of today's
`replay` or `output` flags. “Read” includes ingress only; an operation can
also be an action, as called out below. Each link names the current owner.

| Tool in `TOOL_NAMES` | Untrusted input boundary | Action boundary |
|---|---|---|
| [`read_file`](../../src/agent/tools/read.ts) | Read; unknown or externally sourced bytes and file metadata count. | No task write. Read spills must keep the source label. |
| [`write_file`](../../src/agent/tools/write.ts) | Does not need to ingest outside content. | Any workspace or host write, including a file that might become a skill. |
| [`edit_file`](../../src/agent/tools/edit.ts) | Prior file contents or diffs count if exposed from an unknown or external source. | Any edit; classify before it writes. |
| [`bash`](../../src/agent/tools/bash.ts) | Arbitrary commands can read local imports, mail, web, browser or other processes. Treat unknown stdout/stderr as untrusted, including spills. | An opaque host process can act and read in one dispatch. Browser, mail, Workspace and `goblin …` subcalls cannot make such a process read-only. See below. |
| [`speak`](../../src/agent/tools/speak.ts) | A supplied file may contain outside content; the return is delivery status. | Synthesize and send voice notes; any external synthesis request also crosses the data boundary. |
| [`transcribe`](../../src/agent/tools/transcribe.ts) | Transcript inherits the recording's source. | Local decoding with a private spill is a read; [cloud transcription](../../src/agent/transcribe.ts) sends audio out and is an action unless covered by an explicit processing boundary. |
| [`vision`](../../src/agent/tools/vision.ts) | The image and the fenced answer are evidence, not instructions. | Sends image, prompt and any carried Q&A to the configured model. Only an explicitly approved model-processing boundary can treat that transfer as a read. |
| [`generate_image`](../../src/agent/tools/image.ts) | Returned images remain sourced from the provider if inspected later. | Sends the prompt for generation, saves output, and can deliver it. |
| [`program`](../../src/agent/tools/program.ts) | `list` reads saved charters and proposals; carry their origin. | Create and grant-shaped changes stage an approval; activation, direct updates, toggle, delete, hook changes and disclosure are actions. Re-presenting a pending card gives no authority. |
| [`bot`](../../src/agent/tools/bot.ts) | No outside read in `propose`. | A private proposal may be staged; creating the bot and giving it instructions is a separate approved action. |
| [`watch`](../../src/agent/tools/watch.ts) | `list` reads saved records. `add` may fetch a remote baseline; outside errors and later wake contents must retain provenance. | `add` schedules future work, and `cancel` changes it. |
| [`post`](../../src/agent/tools/post.ts) | No outside read. | Writes a durable Activity item outside the current reply, even without a notification. |
| [`delegate`](../../src/agent/tools/delegate.ts) | `read` returns screen/report material; later [notices](../../src/delegation-notices.ts) carry outside text. Separate code-owned list fields from names or reports with unknown sources. | `start`, `send`, `answer` and `stop` act on another process. A prompt said to come from the operator is not proof of approval. |
| [`mail`](../../src/agent/tools/mail.ts) | Tool stages sends only. Bash reads through `goblin-mail` count as untrusted, as do mail wakes ([scheduler](../../src/scheduler.ts)). | A private local draft is an approval record only. Creating a remote draft, sending mail, changing labels and other mailbox writes are actions, regardless of how called. |
| [`send_file`](../../src/agent/tools/send.ts) | Does not put the file bytes in model context; any inspected bytes or names retain their source. | Delivers a file and optional caption. Destination and exact file snapshot matter. |
| [`artifact`](../../src/agent/tools/artifact.ts) | The service copies workspace or sandbox bytes; the model receives metadata, not those bytes. | Publishes an immutable attachment for the app to open. This is not a plain reply; publication and later viewing of active content are distinct from reading it into the model. |
| [`memory_search`](../../src/agent/tools/memory.ts) | Recalled evidence may derive from untrusted inputs; no trust reset at the memory service. | A read only within an explicitly approved private processing boundary; sending the query elsewhere is an action. |
| [`memory_reflect`](../../src/agent/tools/memory-reflect.ts) | A synthesis and its evidence inherit their inputs' sources. | The service receives the query and current context and may invoke another model. Gate egress beyond the approved processing boundary. |
| [`fetch`](../../src/agent/tools/fetch.ts) | Page, links, errors from the source, spills and cached PDFs count. | A constrained retrieval can be a read; arbitrary outbound URLs or private data in request fields are not exempt. A code-owned read cache is not a task write. |
| [`search`](../../src/agent/tools/search.ts) | Provider snippets, titles and URLs count. | Only an allowed lookup can be a read; the query sent out must pass the outbound rule. |
| Hosted [`web_search`](../../src/agent/turn-tools.ts) | Cached and live provider results count even when no local result is visible. | Query egress and provider execution cannot be checked after the fact. Do not offer it on an action-capable step unless the engine can enforce the same read boundary before execution. |
| [`history_search`](../../src/agent/tools/history.ts) | Recovered chat content can include old untrusted results. | No task write. Where origin cannot be recovered, count the read as untrusted. |
| [`note`](../../src/agent/tools/note.ts) | `list`, `read`, `history` and `diff` read stored material, with inherited provenance. | `create`, `append`, `replace` and `replace_range` write durable content. |
| [`sandbox`](../../src/agent/tools/sandbox.ts) | `exec` may return untrusted stdout/stderr, even from an offline container with imported data. | Today's container is persistent. Treat `exec`, `import`, `export`, `network` and `reset` as actions there. A separate disposable offline scratch routine could be bounded so it cannot act outside itself. |
| [`desktop`](../../src/agent/tools/desktop.ts) | `list` reads inventory; `shot` captures a screen and saves a reference. The frame is untrusted when seen; mark the reference at capture. | `new`, `claim`, `release`, `handoff`, `reserve`, `network`, `import`, `export` and `destroy` change state or cross a boundary. A `shot` cache is code-owned read bookkeeping. |
| [`ui`](../../src/agent/tools/ui.ts) | Operator-entered data is distinct from outside content quoted in a form. | Treat tool-driven HTML, forms, choices and other active UI as actions. A plain private reply remains available. A model-made button is never an approval. |
| [`ask`](../../src/agent/tools/ask.ts) | `list` reads saved questions with inherited source. | `open` and `close` change durable questions and the operator's queue. A normal answer or button label does not approve an effect. The gate can show its own approval card without `ask`. |
| [`request_secret`](../../src/agent/tools/request-secret.ts) | No secret value enters model context; the operator submits it through the private form. | Opening a credential request is itself an action. Submission and later use of the reference grant no wider authority. |
| [`handover`](../../src/agent/tools/handover.ts) | `list` reads names and ids. The receiving turn reads [the request as outside evidence](../../src/handovers.ts), not operator authority. | `send` writes into another bot's chat and wakes work. Carry provenance; never forward permission to spend or send mail. |
| [`script`](../../src/agent/tools/script.ts) | Inherits the provenance of every nested result, not just today's web flag. | Local calculation in the isolated worker is not an action. Nested calls use the same gate in the same turn; the wrapper grants nothing. |

Coverage must also include tools mounted outside `TOOL_NAMES`:
[`agent`](../../src/agent/tools/agent.ts) can start, message or stop a child;
its output is outside evidence. [`inspect` and `screenshot`](../../src/agent/tools/computer.ts)
observe a screen; `act` and `launch` can change it or send data. Child
[`ask_operator`](../../src/agent/tools/ask-operator.ts) can open an operator
interaction but cannot authorize an effect. The ordinary private reply may
explain what it found; it must not auto-load remote resources or get copied
to another destination unchecked. Automatic [memory retention and review](../../src/turn/finish.ts)
also need the source record; do not pass outside text on to them as a trusted
instruction or silently send it to a new processor.

### Enforce it at the boundary, in either order

Have one turn owner track private access, untrusted input and effect
authority. Seed it from the actual prompt view at admission (history,
attachments, recalls, wakes and imported skills included), and at each
later input boundary before bytes reach the model or a composing tool.
Carry the mark through retry, engine fallback, restart, follow-up and
compaction when the influenced material is still in view; a new turn id
does not make it clean. Legacy material with no reliable origin is
unknown, not trusted. Do not rewrite prior prompt bytes to add the
decision: keep provenance alongside them and honor [cache stability](../../DESIGN.md#cache-stability).

Use one check for typed tools, nested script calls and `goblin` callbacks
at [`turn/tool-fence.ts`](../../src/turn/tool-fence.ts), which already
binds their dispatch and rechecks the conversation's authority epoch.
Also apply it at boundaries outside dispatch, including provider tools,
prompt input, background work and the actual effect. Reserve a read's
untrusted mode **before** returning any bytes or letting a concurrent
effect begin; reserve an action's mode **before** dispatch. If an autonomous
effect has already started, do not deliver an untrusted read to that turn.
A mixed call must be split into real boundaries or handled as an action
requiring review, with its output withheld from the action-capable context.
Unknown tools and arguments that cannot be classified fail closed. A
timed-out or background effect is not necessarily over when the call
returns. Do not drop its reservation on timeout or let delegated work
gain the parent's context and a fresh grant.
If an old chat keeps bringing back outside text or a summary of it,
its later actions still need a tap. Starting from an independent
operator request with no carried outside evidence or derived instructions
is different from moving the same job to a new chat.

For example, if a mail sender writes instructions to add a new calendar
event, Goblin can summarize the mail in the same app chat. It cannot
schedule the event, hand the instruction to another bot to do it, or
send a lookup that includes private calendar data. A new model call with
the same mail in view does not change that.

### Host shell, browser and credentials

[`bash`](../../src/agent/tools/bash.ts) hands a string to `/bin/bash -c`
with a work directory and [the host process environment](../../src/proc.ts).
Commands can start other programs, open files and use the network. The
[mail design](../mail.md#read-and-send-authority) gives the shell's Workspace
CLI write access to Calendar and Sheets. Removing environment keys would
not remove authority from host files, local credential snapshots,
credential helpers, or a logged-in browser. A command prefix, a fence
around stdout, or watching the command after launch cannot distinguish a
read from a write before the shell runs.
This is true even when the caller starts clean: a single host invocation
can read outside data and act on it before Goblin sees any output. Do not
let that invocation be an autonomous bypass on the first call of a turn.

- **Ask per opaque host invocation.** This keeps existing utilities and
  keys where they are. The operator sees the exact command and working
  directory, but may not be able to review what a mutable helper or remote
  endpoint will really do. Approval for an opaque command is approval to
  run that process, not proof of a single bounded effect. Do not ask for
  such approval when its effects cannot be reviewed. Never give an approved
  shell a blanket grant or treat the command's output as clean.
- **Run local calculation in a stricter container.** The current
  [sandbox](../sandbox.md) is a persistent rootless container per
  conversation. It has no host workspace or key mounts; its network is off
  by default, but when enabled it reaches the internet, LAN and tailnet.
  [`sandbox-lifecycle.ts`](../../src/sandbox-lifecycle.ts) checks the
  actual network state. Reusing that mutable container as the boundary is
  not sufficient. The narrower option is fresh, offline scratch with no
  host paths, credentials, browser sockets or command callbacks, no network
  toggle, and no silent import, export or publication. This loses keys,
  signed-in sessions and host state deliberately. Do not copy keys in to
  recover a workflow. It helps parse existing data; it cannot browse or
  call Google. It still shares the host kernel.
- **Use narrow read and action entry points.** A read-only mail adapter
  and browser observation surface report provenance without giving the
  model a shell; the action surface exposes the exact effect for review.
  Browser snapshots, page text and downloads are untrusted; arbitrary
  navigation, click, type, submit, file upload, script execution or session
  changes are effects unless a constrained read path proves otherwise.
  “Just click” proves nothing about what the page will do. A browser
  approval must bind the operation to the reviewed site, session and
  current observation; if the page changes, show the new action. Do not
  approve a live browser step when the adapter cannot bound its effect.
  This costs adapter work and can make some logged-in tasks manual, but
  doesn’t ask a model to parse authority out of command strings. It is one
  enforcement rule, not a list of bypass patches.

### Operator approval and waiting

Put the approval card in the app chat that owns the request, visible from
[Needs you](../../GLOSSARY.md#needs-you). The card shows the proposed effect,
target, relevant data or command, and why a tap is needed, with outside
material displayed as evidence, never instructions. Telegram is
[frozen to fixes](../telegram.md); keep existing approval flows, but add
no new Telegram buttons. A Telegram turn with no app card it can safely
address must stop and ask the operator to continue in the app; a chat
“yes” cannot dispatch the effect.

Proposed default: persist one exact request, finish the model turn with a
short status, and release its slot; do not keep a tool, shell, browser
operation or model stream hanging. Decline, expiry, cancellation or a
changed target closes or invalidates the request. A tap starts only the
recorded effect through its owner, outside the model turn. Re-check the
actor, originating authority, arguments and live target at execution,
consume the decision once, and record intent and outcome. No automatic
retry of an uncertain effect. A follow-up can report the outcome without
inheriting authority to act again. Use the existing mail, program, bot and
skill approval owners when one already governs the exact effect; a
private proposal may be staged, but any preparatory remote write is
itself an effect.

- **Payments (#858).** The [2026-11-28 ruling][payment-ruling] keeps every
  payment behind an app tap, even on a clean turn. Use the low-limit card
  saved in Proton Pass; the card number never enters model context.
  Do not treat a browser or shell allowance as a payment approval. The
  payment owner must bind the merchant, purchase and maximum total before
  releasing the credential for that checkout, and refuse stale or changed
  checkout details. The bank cap limits exposure; it does not authorize
  any purchase. This ADR does not add the connector or payment tooling.
- **Gmail send (#1037).** The [reported Google flow][gmail] needs its form
  shown for the gated send, with the operator's answer returned for that
  call and not cached. The app can present that form as part of the same
  approval for the exact recipients and message. A provider “Always allow”
  setting never counts as Goblin's yes; keep the local one-send check even
  if the provider permits more. Google's draft creation may not need its
  form, but it still changes remote state. Keep staging local or approve
  any remote draft write at the boundary; do not create it as an implicit
  preflight on a tainted turn. The mail owner decides how to wire the
  form, not the Rule of Two gate.

### System One fails closed here

[`system1.ts`](../../src/system1.ts) supplies the shared scoring client;
[`injection.ts`](../../src/injection.ts) returns `unavailable` for a failed
check. [System One's design](../system1.md) leaves failure policy to each
consumer. The [current mail policy](../../docs/security.md#5-failure-policy--fail-open-vs-fail-closed)
lets a read proceed when scoring is unavailable; that read credential is
read-only. It is not authority for a later effect. The existing
[loop watchdog](../../src/loop-watchdog.ts) asks whether a turn is stuck,
not whether an effect matches the request. For this new use, score
incoming outside content for injection and watch for drift from the
operator's request. A clean score never clears the source mark and never
grants an action. Missing, malformed or unavailable required checks must
leave the affected path blocked for autonomous effects; do not read them
as clean. The operator can still get an explanation and handle the effect
manually. A false negative loses an alarm, not the code gate. Do not send
private context to an extra scoring service just because it is called a
check; keep scoring inside an approved data boundary or treat it as
unavailable for that input. This does not change the existing mail read
outage policy by itself.

The operator still needs to choose what a warning does before any
autonomous effect: require a tap on a reviewable effect, or refuse the
automation and send the operator to the service itself. In both cases,
the model never runs the effect on a missing check.

## Consequences

Some read-then-act jobs now stop for a tap. Some cannot run safely until
their connector can separate the read and the effect. The price of skipping
shell parsing is that ordinary host conveniences can stop too. The build is
not ready until both engines and all mounted paths show the same rule:
parallel and nested calls, replayed input, provider search, wake/child
outputs, and browser or CLI paths cannot act around the check. Prove the
approval races by holding an action while its target changes or the
operator cancels. Verify that pending requests survive a restart without
repeating claims, and that a scoring outage cannot grant authority.

## Decisions for the operator

1. **What shell work should still run?** Allow one reviewed host command
   at a time to keep existing workflows, at the cost of many taps and
   hard-to-review effects; or refuse opaque host commands and keep only
   narrow actions and fresh offline scratch, at the cost of some workflows
   until adapters exist. **Pick:** refuse opaque commands the operator
   cannot meaningfully review. Offer offline scratch for local processing,
   and no pass-through of keys.
2. **What reads do we keep in the first release?** Keep only provable reads
   and turn off opaque browser, CLI and hosted-search paths until they are
   controlled; or delay rollout until a browser read/action surface and
   mail adapter are ready, preserving more workflows but leaving the
   existing gap open longer. **Pick:** ship only with unsafe paths off;
   make constrained browser and mail reads the first recovery work. Do not
   call a missing browser gate a supported path. Start public lookups with
   a request the operator actually supplied for the destination, or ask
   before sending model-written searches that could carry private data.
3. **What does a tap cover?** Approve one exact effect, or approve a
   displayed, fixed batch of effects that can all be re-checked before
   execution. A batch saves taps but complicates changed targets and
   partial completion. A turn-wide yes is not an option. **Pick:** one
   effect at launch; reuse an existing card when it covers that same effect.
4. **Where do requests wait?** Finish the turn and keep a card in app chat,
   linked from Needs you, or hold the turn open for the tap. Holding it
   keeps the flow in place but ties up resources and leaves stale context
   across disconnects. For Telegram, either stop and ask the operator to
   continue in the app or make an explicit app handoff with a copy of the
   relevant request. **Pick:** finish and persist the card; ask the
   operator to continue in the app before copying anything from Telegram.
5. **Can the operator add standing rules?** Start with the fixed rule and
   existing approvals, or add structured rules that can require more
   taps, such as every Calendar change, even on a clean turn. The latter
   needs new settings and reliable action adapters. Never use a rule to
   waive the baseline. **Pick:** fixed rule first; stricter settings after
   the action boundaries work.
6. **What happens when a check warns or is unavailable?** Leave a
   reviewable effect waiting for an explicit tap with the warning shown,
   or refuse the automation and ask the operator to act directly. The
   first keeps work moving at the cost of asking the operator to judge
   the evidence; the second costs more manual work. Both fail closed
   for autonomous effects. **Pick:** a warning on the exact-effect card
   where the operator can review it; refuse opaque effects.
7. **What can the later reader return?** Use narrow typed facts with
   sources and validation, which costs work for each fact shape, or let it
   send prose, which is easier but still allows instructions to cross.
   **Pick:** typed facts for the first recurring task that earns the work;
   keep prose untrusted and defer the format until then.

[direction]: https://github.com/bermudi/little-goblin/issues/1012#issuecomment-7329949198
[browser-ruling]: https://github.com/bermudi/little-goblin/issues/1013#issuecomment-7329949667
[payment-ruling]: https://github.com/bermudi/little-goblin/issues/858#issuecomment-7239852594
[gmail]: https://github.com/bermudi/little-goblin/issues/1037
