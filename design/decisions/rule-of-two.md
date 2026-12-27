# Code enforces the Rule of Two

**Status:** Decided by the operator, 2026-12-01 ([rulings][rulings]); build rulings 2026-12-02, 2026-12-12 and 2026-12-13 ([build rulings][build-rulings], [sign-off][signoff]); access contexts 2026-12-15 (#1105); off switch 2026-12-19 (#1172). The gate, action requests and the off switch
are in the code; #1012 tracks the rest.

## Context

[Meta's Rule of Two](https://ai.meta.com/blog/practical-ai-agent-security/)
(2025-10-31) limits autonomous agents to two of three capabilities in one
session: process untrusted input, access private data or sensitive systems,
and change state or send data out. If a task needs all three in the same
context, it needs supervision. The [operator's direction on #1012][direction]
(2026-12-01):
code enforces the rule; [System One](../../GLOSSARY.md) watches and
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
states [the ask-first rule](../../GLOSSARY.md) in its
prompt but launches without checking for a tap.

## Decision

First, a personal turn may read untrusted content or act autonomously,
not both. Once it has read untrusted content, an action needs the
operator's yes. Browser reads count ([#1013 ruling][browser-ruling],
2026-12-01). A browser output fence or a money gate on its own would leave
other paths open; neither is the enforcement plan.

The reader/actor split is a core architectural goal, not an optional
later optimization (ruling 11). In the split, the agent that acts never
reads outside content. A reader with no private data, no credentials and
no actions reads it instead and returns typed answers and text handles:
checked facts only, never prose (ruling 7). A free-text summary does not
cross that wall safely just because it is short. The split's detailed
design is a separate deep-dive issue (#1105). The first approval system
binds an exact action request, not the agent or chat that proposed it,
so the split can come in without a rebuild.

### Access contexts ([#1105](https://github.com/bermudi/little-goblin/issues/1105), operator, 2026-12-15)

The operator decided on 2026-12-15: separate work by access across all
of Goblin, keep one general agent loop, and build no army of specialist
agents. Work leaves a private context for public use only when the
operator approves the exact public brief.

Keep one chat and one agent loop. Give each model context only the access
its work needs. A skill describes how to do the work. Its name, the
agent type and the model's choice of tools grant no authority. These are
upper bounds on access, and a context can have less.

| Context | May see | May do on its own |
|---|---|---|
| Private analysis | Private data and outside content | Read, reason and answer the operator in the same chat |
| Public work | The approved brief and public results | Use the granted public services: search and public page retrieval |
| Private action | Private data, operator instructions and checked values | Use explicitly granted actions within their existing limits |

Apply the same rule to a child, a bot, a scheduled run and a wake. Check
what each operation can read, send or change, including nested calls and
redirects. Public work has no access to the host, private networks,
signed-in sessions or operator history. A signed-in browser can see
private data and outside content together. Its clicks and submissions
still need their own checks. Mail and spending keep their approvals.

**One chat can contain work from several contexts.** A context that has
seen private data cannot become public by turning off memory. One that
has read outside prose cannot regain autonomous action authority by
summarizing it. Start a separate context when different access is needed.
Keep the [prompt prefix stable](../../DESIGN.md#cache-stability) in each
and [check authority at execution](../../DESIGN.md#authority-at-action-time).

**The handoff matters in both directions.** For a screenshot of a paper,
the operator could release the paper title alone. Public work could then
search, follow links and compare sources without receiving the screenshot
or private chat. Its cited answer can go to private analysis. The acting
context gets only checked values or references to text it cannot read.
A well-formed URL or email address alone never authorizes a destination.
The same limits apply to follow-ups, saved results, recalls and retries.

**What may leave a private context** (answers the earlier open
question): only a brief the operator approved as written. Authorship
alone proves neither permission to publish nor that quoted material is
safe, so Goblin never releases text on its own judgment. The approval
binds the exact brief bytes; a changed brief needs a new approval.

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
A [`send_file`](../../src/agent/tools/send.ts) into the chat the call was
made in is such a private reply when that chat is the operator's own: an app
chat, or a Telegram private chat or topic of a listed operator, with a
personal persona and not an agent child (ruling 2026-12-24). It runs in a
marked chat with no card. Code reads the stored chat and the operator list
at dispatch. A group, another person's chat, a guest chat, a child and a
script keep the refusal. The path is resolved once, so a link changed after
the check does not change which file is delivered.
Network reads can send data too: a lookup is only a read where the adapter
can constrain the destination and outbound data. A string in a URL, query
or form is not made safe by a GET or a “read-only” credential. If the
adapter cannot establish that the input is safe to send, require approval
or refuse it; a model's promise that the query is public does not count.
For example, a search box can send the exact query the operator submitted
for that provider, not extra strings the model drew from private context.
A fetch read path must constrain redirects and exclude internal or
state-changing endpoints; today's general `fetch` is not that proof.

Classification below is what the gate will use, not a new interpretation of today's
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
| [`program`](../../src/agent/tools/program.ts) | `list` reads saved charters and proposals; carry their origin. | Create and grant-shaped changes stage an approval; activation, direct updates, toggle, delete, hook changes and disclosure are actions. Re-presenting a pending card gives no authority. `report` is not an action: it records only the calling turn's own scheduled run, and the operator notice it can cause carries none of a marked run's words, so a marked run can still say it was blocked (2026-12-20, #1176). A `report` with a `message` is an action: the message carries model text into the operator's chat (#1178). |
| [`bot`](../../src/agent/tools/bot.ts) | No outside read in `propose`. | A private proposal may be staged; creating the bot and giving it instructions is a separate approved action. |
| [`watch`](../../src/agent/tools/watch.ts) | `list` reads saved records. `add` may fetch a remote baseline; outside errors and later wake contents must retain provenance. | `add` schedules future work, and `cancel` changes it. |
| [`post`](../../src/agent/tools/post.ts) | No outside read. | Writes a durable Activity item outside the current reply, even without a notification. |
| [`delegate`](../../src/agent/tools/delegate.ts) | `read` and a failed `start` return screen/report material; later [notices](../../src/delegation-notices.ts) carry outside text. Separate code-owned list fields from names or reports with unknown sources. | `start`, `send`, `answer` and `stop` act on another process. A prompt said to come from the operator is not proof of approval. |
| [`mail`](../../src/agent/tools/mail.ts) | Tool stages sends only. Bash reads through `goblin-mail` count as untrusted, as do mail wakes ([scheduler](../../src/scheduler.ts)). | A private local draft is an approval record only. Creating a remote draft, sending mail, changing labels and other mailbox writes are actions, regardless of how called. |
| [`send_file`](../../src/agent/tools/send.ts) | Does not put the file bytes in model context; any inspected bytes or names retain their source. | Delivers a file and optional caption. Destination and exact file snapshot matter. Delivery into the operator's own chat passes a marked chat (ruling 2026-12-24). |
| [`artifact`](../../src/agent/tools/artifact.ts) | The service copies workspace or sandbox bytes; the model receives metadata, not those bytes. | Publishes an immutable attachment for the app to open. This is not a plain reply; publication and later viewing of active content are distinct from reading it into the model. |
| [`memory_search`](../../src/agent/tools/memory.ts) | Recalled evidence may derive from untrusted inputs; no trust reset at the memory service. | A read only within an explicitly approved private processing boundary; sending the query elsewhere is an action. |
| [`memory_reflect`](../../src/agent/tools/memory-reflect.ts) | A synthesis and its evidence inherit their inputs' sources. | The service receives the query and current context and may invoke another model. Gate egress beyond the approved processing boundary. |
| [`fetch`](../../src/agent/tools/fetch.ts) | Page, links, errors from the source, spills and cached PDFs count. | A constrained retrieval can be a read; arbitrary outbound URLs or private data in request fields are not exempt. A code-owned read cache is not a task write. |
| [`search`](../../src/agent/tools/search.ts) | Provider snippets, titles and URLs count. | Only an allowed lookup can be a read; the query sent out must pass the outbound rule. |
| Hosted [`web_search`](../../src/agent/turn-tools.ts) | Cached and live provider results count even when no local result is visible. | Query egress and provider execution cannot be checked after the fact. Do not offer it on an action-capable step unless the engine can enforce the same read boundary before execution. Off until then (ruling 2). |
| [`history_search`](../../src/agent/tools/history.ts) | Recovered chat content can include old untrusted results. | No task write. Where origin cannot be recovered, count the read as untrusted. |
| [`note`](../../src/agent/tools/note.ts) | `list`, `read`, `history` and `diff` read stored material, with inherited provenance. | `create`, `append`, `replace` and `replace_range` write durable content. |
| [`sandbox`](../../src/agent/tools/sandbox.ts) | `exec` may return untrusted stdout/stderr, even from an offline container with imported data. | Today's container is persistent. Treat `exec`, `import`, `export`, `network` and `reset` as actions there. The sealed scratch shell (ruling 1) is separate: disposable, offline, and unable to act outside itself. |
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

### Scheduled fires and wakes ([#1181](https://github.com/bermudi/little-goblin/issues/1181), operator, 2026-12-20)

A scheduled program fire's text is the operator-approved charter and
code-built lines, so it does not mark the chat. A fire with trigger
`schedule` marks nothing on any wake path: fresh run chat, pinned app
chat or Telegram. Webhook and mail fires still mark `webhook` and `mail`
because their event payload is outside content, before the message is
appended. Metadata `goblinOrigin` still records where a wake came from.

The continuation after a saved API key is code-built too: the request id and
the `pass://` reference. It does not mark the chat, so the shell that was
asked to use the key can still run.

`HANDOVER_WORK_PART` holds only code-built chain ids (`program:<id>`,
watch roots) and never shows as text, so view admission no longer marks
`handover` for it. A received handover card (`HANDOVER_PART`, another
bot's text) still marks `handover`.

A fresh run's previous-run line includes the previous run's model-written
reason only when the chat still belongs to that run, has tracked sources,
is unmarked and is included in memory. Reusing a deleted chat’s ID does
not transfer its history or authorize a retry in the replacement chat.
The [scheduled alert](../programs.md) for a blocked run applies the same
rule to its reason.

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
On an unmarked chat, ruling 9 accepts that risk for host `bash` only (see
Marked chats).

Ruling 1: after an untrusted read, shell work runs only in a sealed
scratch shell. Refuse shell commands whose effects cannot be reviewed.

- **Refuse opaque host commands.** The operator could see the exact
  command and working directory, but not what a mutable helper or remote
  endpoint will really do. Approval for an opaque command is approval to
  run that process, not proof of a single bounded effect. Never give an
  approved shell a blanket grant or treat the command's output as clean.
- **Sealed scratch shell for local processing.** The current
  [sandbox](../sandbox.md) is a persistent rootless container per
  conversation. It has no host workspace or key mounts; its network is off
  by default, but when enabled it reaches the internet, LAN and tailnet.
  [`sandbox-lifecycle.ts`](../../src/sandbox-lifecycle.ts) checks the
  actual network state. Reusing that mutable container as the boundary is
  not sufficient. The sealed scratch shell is fresh and offline, with no
  host paths, operator files, credentials, logins, browser sockets or
  command callbacks, no network toggle, and no silent import, export or
  publication. This loses keys,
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
  enforcement rule, not a list of bypass patches. Until these entry points
  exist, the browser skill, mail CLI and hosted web search stay off
  (ruling 2). Browser and mail reads come back first.

### Operator approval and waiting

Put the approval card in the app chat that owns the request, visible from
[Needs you](../../GLOSSARY.md). The card shows the proposed effect,
target, relevant data or command, and why a tap is needed, with outside
material displayed as evidence, never instructions. Text that a card
cannot show (invisible tag characters, direction overrides, hidden runs) is
refused before the card exists ([check](../../src/hidden-text.ts)). Telegram is
[frozen to fixes](../telegram.md); keep existing approval flows, but add
no new Telegram buttons. A Telegram turn with no app card it can safely
address must stop and ask the operator to continue in the app; a chat
“yes” cannot dispatch the effect. Ask before copying the request from
Telegram to the app (ruling 4).

One yes covers one exact effect (ruling 3). Persist that request, end
the model turn with a short status, and release its slot; do not keep a
tool, shell, browser operation or model stream hanging. Decline, expiry, cancellation or a
changed target closes or invalidates the request. A tap starts only the
recorded effect through its owner, outside the model turn. Re-check the
actor, originating authority, arguments and live target at execution,
consume the decision once, and record intent and outcome. No automatic
retry of an uncertain effect. A follow-up can report the outcome without
inheriting authority to act again. Use the existing mail, program, bot and
skill approval owners when one already governs the exact effect; an
existing mail or payment card counts as that yes. A private proposal may
be staged, but any preparatory remote write is itself an effect.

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

When a check warns or is unavailable, show the warning on the approval
card if the exact effect can be reviewed; otherwise stop (ruling 6).
System One never lets an action through on its own, and the model never
runs the effect on a missing check.

## Build design (2026-12-12)

This section turns the decision into the shapes the build uses. It
applies the [2026-12-02 and 2026-12-12 rulings][build-rulings] and the
[sign-in rulings][signin-rulings] on #1017.

### Marked chats

A [marked chat](../../GLOSSARY.md) has let untrusted content
into its model view. The conversation row stores the mark: the seq at
which it was set and the origins that set it. The mark is set before the
bytes reach the model (see "Enforce it at the boundary"). It is cleared
only by starting a new conversation: `/new` on Telegram, or **New
conversation** in the app. A new turn, a retry, an engine fallback, a
restart or a compaction keeps it. A branch of a marked chat copies the
mark and its origins when the copied history reaches the marked seq. Host `bash` on an
unmarked chat runs, and it sets the mark before it starts, because its
output is unknown. Accepted risk (ruling 9): that one invocation can
still read outside data and act on it before Goblin sees any output. The
mark stops every later call, not the invocation already running. Ruling 9
chose this over refusing host `bash` on a clean chat.

### Source records

A [source record](../../GLOSSARY.md) says where a piece of
content came from. One table holds them, keyed by kind and content:

| Kind | Key | Written when |
|---|---|---|
| file | real path + SHA-256 of the bytes | a typed file tool (`write_file`, `edit_file`, an artifact or export owner) writes it |
| note | note id + SHA-256 of the exact revision | the `note` tool writes it |
| memory | retention document id | memory retention runs |
| prompt | prompt input + SHA-256 of the exact version | a prompt input is loaded, or the operator reviews it |

Chat history has no row in that table. The conversation itself carries
the mark: the seq where it was marked and the mark's origins. Rows from
that seq on are untrusted. A chat that predates source tracking is
flagged as legacy, and its history is unknown.

A record holds `trust` (`trusted` or `untrusted`), its origins (for
example `web:example.com`, `mail`, `attachment`, `shell`, `unknown`) and
the conversation and time that wrote it.

- **Inherit, never launder.** A write from a marked chat gets an
  untrusted record with the chat's origins. A write that keeps bytes from
  an earlier version (an edit, an append, a partial replace) also takes
  that version's record: if the earlier version is untrusted or unknown,
  the new one is untrusted too. Only wholly new content written by an
  unmarked chat gets a trusted record. An approved write from a marked
  chat stays untrusted: the tap authorizes that write only.
- **No record means untrusted.** A file whose current hash has no record
  is unknown, so it is untrusted. This covers every file written by
  `bash`, the sandbox, a desktop export or an editor outside Goblin,
  without parsing commands. Legacy files, memory documents and chat rows
  start untrusted for the same reason.
- **Copies keep their source.** A copy or export takes the source's
  record. A tool that writes a copy without carrying the record leaves
  the destination with no record, so it is untrusted.
- **Reads look up the record.** `read_file` hashes the file bytes it
  read, not the formatted result, and marks the chat unless the record is
  trusted. `memory_search` marks the chat unless every returned document
  has a trusted record. `memory_reflect` always marks it: its synthesis
  can draw on facts, mental models and directives it does not return, so
  its full sources are unknown. `history_search` marks it unless every row
  it returns (each hit, each context row and each recovered tool result)
  lies in an unmarked range. A search that finds nothing, an outage and a
  refusal in Goblin's own words bring in nothing and mark nothing.
- **Prompt inputs count too.** At admission, every input
  [`buildSystemPrompt`](../../src/agent/prompt.ts) loads is looked up:
  `SOUL.md`, `AGENTS.md`, `USER.md`, the skills catalog section, and for
  a bot its instructions and, only when the bot has a folder, its
  `MEMORY.md`. An untrusted or unknown input marks the new chat before
  its first model call. Under "unknown = untrusted" every chat starts
  marked until those inputs have trusted records. The only way to make
  one trusted is an operator-only review screen in the app (ruling 14):
  it shows the exact current version of each prompt input, and a trust
  tap binds a trusted record to that version's hash. A changed version
  has a new hash and is untrusted again. Nothing is trusted at launch,
  and an approved write never adds trust. Trusting prompt inputs does
  not clear other untrusted inputs or an existing chat's mark.
  The Settings → Prompt review screen also lists agent type files, since
  each one supplies a child's prompt.

### Action requests

An [action request](../../GLOSSARY.md) is one exact effect
waiting for the operator. The gate writes it when a marked chat (or a
browser child, below) calls an action. The tool call returns
`{ pending: "<request id>" }`, and the turn ends with a short status
(ruling 4).

A request stores: the tool name, its canonical arguments, the target
snapshot the owner re-checks at execution, the source records that
influenced the chat, the requesting conversation, its authority epoch at
proposal time and the proposer, its
state (`pending`, `approved`, `declined`, `expired`, `cancelled`,
`running`, `done`, `failed`, `uncertain`), and decision and outcome
times.

- **Bound to the action, not the agent.** The proposer is a field, never
  a key. A later acting agent from the reader/actor split (#1105) files
  the same shape, with text handles resolved by code at execution.
- **One tap, one run.** The tap claims the request once, re-checks the
  actor, the conversation's epoch against the stored one (a changed epoch
  expires the request), the arguments and the live target,
  then runs the tool's own execute outside any model turn. An uncertain
  outcome is never retried. A follow-up note reports the outcome in the
  chat and gives no new authority.
- **Existing owners stay.** Mail, program, bot and skill approvals keep
  their own cards; the gate files no second request for them.
- **Survives restart.** Pending requests reload. A request found
  `approved` but not yet `running` goes back to `pending`, and the
  operator taps again. A request found `running` becomes `uncertain`.

**First build.** Only app chats file requests; Telegram and agent children
keep the refusal and ask the operator to continue in the app. A chat may
have at most five pending requests. Scripts and `goblin` command calls
never file. Tools that need a live turn are not approvable. Filing ends
the turn with a tools-off landing. A follow-up system notice records the
result, decline or expiry in the owning chat.

### Access contexts in code (#1105 shared access layer)

Code works out a conversation's [access context](../../GLOSSARY.md)
(the table above) from stored state for that conversation id, at every
point of action. An unmarked chat is private action and a
[marked chat](../../GLOSSARY.md) is private analysis, with
the same behaviour as before. A [public grant](../../GLOSSARY.md)
row makes a conversation public work and wins over a mark. A revoked
grant keeps the conversation public and inactive; it never falls back to
a private context.

The [public child](../../GLOSSARY.md) is the only public
context today. Trusted server code starts it with
`AgentChildren.spawnPublic(parent, brief)`, which takes the brief the
operator already approved, byte for byte. The operator-facing path is
the `public_lookup` call and its approval card: the parent files the
brief, the card shows the exact text, and a key-bound tap approves it
(see [Public lookups](../web.md#public-lookups-1160)).
Nothing else writes a grant: not the `agent` tool, not an agent type
file (a file named `public.md` is an ordinary private type), not chat,
steer, branch, queued work or a notice.

- **Start.** One transaction creates the child, writes the brief, and
  writes the grant with the brief's SHA-256, its row number and the
  parent's [epoch](../../GLOSSARY.md). The child is an ordinary
  agent child: the same runtime, queue, `agents.maxRunning` cap, journal
  and stop.
- **One brief, one run.** A queued child is released only while its
  parent's epoch is unchanged, so a stop or reset of the parent cancels
  it. The runtime then admits one turn, and only when the stored history
  is exactly the brief row: one text part whose bytes match the stored
  hash. Anything else fails closed.
- **What the model sees.** A fixed built-in prompt and the brief text
  alone, without the arrival time stamp. Every attempt checks the view
  again: after the brief, only the child's own replies and tool results
  may follow. A foreign row, a changed brief or a fold ends the run. No
  `SOUL.md`, `USER.md`, `AGENTS.md`, skills, memory, parent history,
  attachments, workspace path, credentials or shell.
- **No other way in.** The app refuses chat, steer, edit and retry on a
  public conversation with `409` before it changes anything. The runtime
  refuses `send`, wake and any other input before it is written.
- **Tools.** Only an injected public search and fetch pair
  (`TurnToolsDeps.publicWebTools`), selected by exact name. Normal tools,
  hosted tools, scripts and Goblin commands never mount. The fence
  re-reads the grant on every call and refuses any other name, any
  nested call and any call after revocation.
- **End.** Settlement and stop revoke the grant. Boot recovery revokes
  interrupted running grants and can resume eligible queued lookups. Deleting
  the child or its parent revokes it in the same transaction, for good.
  The result marks the parent with the child's origins and
  `public-child:<id>` before the notice is written. The parent then reads
  the answer in private analysis: it is outside evidence and grants no
  right to act.

The public search and fetch adapters and the approval card are built;
[Public lookups](../web.md#public-lookups-1160) describes the guarded
transport, the per-turn budget and the keyed approval. Typed answers,
text handles and a reader for mail, attachments or signed-in pages
remain open under #1105.

### Browser on the live desktop

A `computer` child holds no operator memory (`COMPUTER_AGENT_TYPE`), but
its task text from Goblin can carry private data, and every page it reads
is untrusted. So before sign-in it can already hold all three parts of
the rule, and code classifies each `act` and `launch` before dispatch.

- **Runs on its own:** only what code can prove is a read, with the data
  it sends and any redirect bounded: `inspect`, `screenshot`, and inputs
  with no page effect. A link on the same site is not proof by itself.
- **Needs a request:** sending data or changing state, when the exact
  action can be shown for review: the operation, the element's role and
  name, the page host and a fresh frame.
- **Needs a request, too:** a click whose effect code cannot bound. It
  files an approval card with the element's role and name, the page
  origin and a fresh frame ([JavaScript-on ruling][js-on-ruling]). When
  the control sits inside an iframe, the card also shows the origin of
  the document that owns it, and code re-checks that document and
  origin at dispatch or hands over.
  Typing, form submits, model-chosen URLs and off-site links ask as
  well. Takeover (#863) stays for what cannot be shown for review.
- **Same rule everywhere** (ruling 13): before sign-in, after sign-in and
  on sites with no sign-in.
- **Reviewed origin.** After a sign-in, the browser may go only to the
  exact origin (scheme, host and port) of the page where the operator
  approved the sign-in, for this task only. Pass URL matching only picks
  which logins the card offers; it grants no authority, and no subdomain
  is added.

**What the desktop can tell code** (probe, 2026-12-12, image
`goblin-desktop-verify:863`, cua-driver 0.34.1): the accessibility state
shows no page URL (the address bar's value is null) and no link target,
before or after a redirect. A filled password field shows no value,
length or bullets. Enter in a focused password field submits a plain
form. `act` sends its JSON as a `podman exec` argument today
(`src/desktops.ts`), which the host can read in `/proc`; `cua-driver call
<tool>` also takes the JSON on stdin.

So the accessibility tree cannot prove where a click goes or which site a
form is on. The browser gets a second, code-only channel:

- **Shape.** Chromium still runs sandboxed as `desk`. A small launcher
  starts it with `--remote-debugging-pipe`, owns the pipe, and serves it
  on a Unix socket in a root-owned directory that `desk` can neither
  write nor enter (not `/run/desk`). The launcher checks each
  connecting peer's credentials (`SO_PEERCRED`) and accepts only the
  server's own user, so a `desk` process cannot connect even if it
  learns the path. No TCP port listens. The model has no tool for it
  and never sends it raw commands; only server code does, through
  `podman exec -i` with data on stdin. Building the changed image stays
  an operator act.
- **Enforce navigation before dispatch.** Seeing a URL, or cancelling
  after a redirect, does not prove a request was prevented. The channel
  pauses every top-level document request (each redirect hop and the
  form submission included) before it is sent, during any automatic browser step, any
  sign-in, and for the whole signed-in task until teardown, approval
  waits and approved actions included. A document request goes through
  only if it meets every bound that applies: the current step's exact
  bound, if it has one, and the task's reviewed origin once a sign-in
  has set it. Anything else fails before dispatch, and the child stops
  for takeover. A credential submission must land in the top frame: a
  reviewed form whose effective target (`target`, `formtarget` or
  `<base target>`) is an iframe or a new window hands over before the
  fill, so the submission and every redirect hop stay pinned.
- **One connection per desktop** (operator, 2026-12-15). Goblin
  keeps the sign-in guard's connection from the fill until task
  teardown, and runs the capture check, page opening and teardown
  on it. The launcher stays single-controller. Accepted costs: an
  outside debug tool waits while a signed-in task runs; a restart
  mid-task leaves the pages held by the launcher until the task is
  cleared. A blocked navigation after a fill refuses captures with
  a takeover reason. Taking control lifts the lock (operator,
  2026-12-15). The capture check stays, and the lock does not
  return when the task resumes.
- **The site's own code is trusted** ([JavaScript-on ruling][js-on-ruling],
  2026-12-14). JavaScript stays on, as in the operator's own browser.
  The channel does not pause or deny the page's subresource and script
  traffic (fetch, XHR, WebSocket, workers, beacons, CDN assets, and
  iframe document loads, so a cross-origin captcha, payment or SSO frame
  can load; [frames ruling][frames-ruling]), during automatic steps or
  after a fill. Accepted risk: a compromised site, or
  a third-party script on it, can read a filled password, as it could
  in the operator's browser with the Pass extension. This replaces the
  2026-12-13 JavaScript-off ruling, which broke sign-in on most sites.
- **Where a step ends** (operator, 2026-12-14). A step ends when Goblin
  detaches from the page for the last time. Before that, Goblin waits
  until no top-level navigation is pending, so the step's own form
  submission and redirect hops stay pinned. A navigation the page
  starts on its own is not pinned when it starts after load, outside
  any step and before any sign-in, or at or after that last detach. If
  Goblin sees one while it detaches, the step fails and is logged.
  Accepted risk: a hostile site can time its own top-level navigation
  into the few milliseconds of teardown. Its code is already trusted
  and could send the same data with `fetch()`.
- **Proof.** A test runs a controlled in-scope destination and an
  out-of-scope one, and shows the out-of-scope one receives nothing:
  through link clicks, redirects, meta refresh, script navigation and a
  form whose action changes. It also shows a permitted cross-origin
  iframe load does reach its endpoint, so a regression that blocks
  embedded captcha, payment or SSO frames fails the test. The tests run
  in a loopback-only network
  namespace; the harness, the launcher's test mode and the `chromium`
  shims refuse to start outside one.

### Sign-in card

The browser child calls `request_login` instead of typing credentials.
The call files a [sign-in card](../../GLOSSARY.md) in the
chat that owns the Browser card and ends the child's turn.

1. **Match.** Trusted code reads the page URL over the code-only channel
   and lists Pass logins from vaults Goblin's agent can already see whose
   saved URLs match the page's host, HTTPS only (HTTP only on loopback).
   A subdomain is not a match unless the operator rules otherwise. Matching only picks candidates. It shows titles and
   usernames to the operator only. Pass grants do not change. Whether
   `item list` JSON shows saved URLs without secrets is unverified; if
   not, the matcher reads each login's `urls` field through
   [`task-pass.ts`](../../src/task-pass.ts), and Pass logs each read.
2. **No match.** The card takes a username and password typed by the
   operator. "Save to Proton Pass" (unchecked by default) creates a login
   item in the Goblin vault.
3. **Bind at card time.** When the card is filed, code records the
   reviewed binding: the session (the browser context this task owns),
   the origin, the top frame (a form inside an iframe hands over, and
   nothing is filled inside a frame), the document (its loader id), the username and
   password fields (their node ids), the form, and the form's submission
   origin. The card shows the origin.
4. **Tap = fill and submit, only if the binding still holds.** Code takes
   the lease, then re-checks the whole binding over the channel. A
   changed session, origin, frame, document, field, form or submission
   origin refuses the fill, including a change while the card or the Pass
   read was pending. Code sets the values on the bound fields only and
   focuses the bound password field and presses Enter, with the
   document-request pause on: a document submission can reach only the
   reviewed origin. The page's own script traffic is not paused (see
   "The site's own code is trusted" above); a script on the page can
   read and send the filled values. Values travel from Pass or the card to
   the channel on stdin. They never enter model input, chat rows,
   screenshots sent to a model, logs or command arguments.
5. **Captures stay off until code clears the page.** No inspect or
   screenshot reaches the child between the fill and a clean check. The
   parent's `desktop` `shot` and `export` pass the same check, before and
   after the read, and a refused frame is deleted. Code
   checks that no input on the page holds a value it filled and that no
   page text contains the secret or the code. Enter alone is not
   enough: a failed sign-in, a visible code or a changed field can still
   expose a value. Captures resume only after the page has left the bound
   document, and the check runs again right before every later capture
   in the task, not once. A page the check cannot fully read (for
   example one that draws on a canvas) keeps captures off. If the check
   fails, the child stops for takeover.
6. **One-time code.** When the chosen login has a saved 2FA secret, a
   code page gets a second card with its own binding. One tap generates
   the code with `pass-cli item totp`, fills it and submits under the
   same rules. Other codes: the operator takes control (#863).
7. **The session ends with the task.** When the task ends or is stopped,
   code closes every page and window, clears the browser's cookies and
   site storage over the channel, and checks that no page is left open
   and the storage is gone before the desktop's lease is released. A
   desktop that still holds a session from a sign-in card is not leased
   to another task.
8. **Tests.** Change the form, the frame, a field and the page's
   location while the card and the Pass read are pending, and show the
   fill is refused. Move focus away and show code still fills only the
   bound fields and presses Enter in the bound password field. Show a failed sign-in page that keeps the password filled
   blocks captures.

### Off switch (#1172, operator, 2026-12-19)

`ruleOfTwo: { enforce: false }` in `goblin.json5` turns the gate off.
Absent or `enforce: true` keeps today's behaviour. Marks and source
records are still written, so turning the gate back on keeps full
history. Public lookup children stay locked to their brief, and the
approval card for `public_lookup` still shows.

Why: every chat was marked (unreviewed prompt inputs, wakes mark their
chat, and the first host `bash` call marks the chat). Marked chats
could not run `bash` or agents, so scheduled programs did nothing.

Accepted risk: a chat that read outside content can act on its own
again, as before #1107. Turn the gate back on when the sealed scratch
shell, browser approval cards and typed read adapters exist.

## Consequences

Some read-then-act jobs now stop for a tap. Some cannot run safely until
their connector can separate the read and the effect. The price of skipping
shell parsing is that ordinary host conveniences can stop too. The browser
skill, mail CLI and hosted web search are off in the first release. The build is
not ready until both engines and all mounted paths show the same rule:
parallel and nested calls, replayed input, provider search, wake/child
outputs, and browser or CLI paths cannot act around the check. Prove the
approval races by holding an action while its target changes or the
operator cancels. Verify that pending requests survive a restart without
repeating claims, and that a scoring outage cannot grant authority.

## Rulings

The operator ruled on 2026-12-01 ([rulings][rulings]).

1. **Shell after an untrusted read:** a sealed scratch shell. Offline,
   no keys, no logins, no operator files. Refuse shell commands whose
   effects cannot be reviewed.
2. **Reads that cannot enforce the rule yet** (browser skill, mail CLI,
   hosted web search): off now. Browser and mail reads come back first.
3. **What one yes covers:** one exact action. An existing mail or
   payment card counts as that yes.
4. **While waiting for a yes:** end the turn and leave an app card. From
   Telegram, ask before copying the request to the app.
5. **Operator rules:** the fixed rule first; operator rules later. A rule
   may only add taps, never waive the baseline.
6. **System One warns or is down:** show the warning on the approval card
   when the exact action can be reviewed; otherwise stop. System One never
   lets an action through on its own.
7. **Walled-off reader hand-back (later):** checked facts only, built when
   a recurring errand needs it.

Build rulings, 2026-12-02 to 2026-12-14 ([build rulings][build-rulings],
[sign-in][signin-rulings], [sign-off][signoff], [JavaScript on][js-on-ruling], [frames][frames-ruling]):

8. **Order:** the gate first, then the approval card. Nothing deploys
   until both have merged.
9. **Mark lasts until `/new`.** Host `bash` on an unmarked chat runs and
   marks it.
10. **Source tracking now:** track where content came from. Outside-derived
    files, memory and history inherit untrusted. Unknown origin is
    untrusted, prompt files included. An approved write stays untrusted.
11. **Reader/actor split** is a core architectural goal, not a later
    optimization. The acting agent never reads outside content; a reader
    with no private data and no actions returns typed answers and text
    handles. The design is a separate deep-dive issue (#1105). An approval
    binds an exact action request, not the agent or chat that proposed
    it, so the split can come in without a rebuild.
12. **Sign-in:** a private card lists matching Proton Pass logins; one
    tap fills and submits; manual entry with save off by default; saved
    2FA codes get a second card. After sign-in the browser navigates and
    reads the approved site on its own; actions that change account
    state, send data or create commitments ask. Code enforces it.
13. **Browser safety rule** is the same before sign-in, after sign-in and
    with no sign-in: automatic only where code proves a bounded read;
    ask before sending data or changing state; ask with an approval card
    when a click's effect cannot be bounded (was: stop for takeover,
    changed 2026-12-14). Same site is not proof.
14. **Prompt-input review screen** (operator-only, in the app): trust
    binds to the exact reviewed version. No trust at launch, none carried
    to changed versions, none from approving a write.
15. **JavaScript on, site code trusted** (2026-12-14,
    [ruling][js-on-ruling]): navigation stays pinned to the reviewed
    origin; the page's own subresource and script traffic is not paused.
    Accepted risk: the site's scripts can read a filled password.
    Replaces the 2026-12-13 JavaScript-off ruling.
16. **Cross-origin frames** (2026-12-14, [ruling][frames-ruling]): only
    top-level navigation is pinned; iframe loads count as subresources.
    The fill stays on the reviewed origin's own top-frame form and
    fields.
17. **Focus moves during a fill** (2026-12-15, operator, PR #1131): the
    focus check, the insert and a check of where the text went run as
    one in-page step. Text that lands anywhere but the reviewed field
    clears the fields and hands over. If the page moves focus after the
    text landed in the reviewed field, code refocuses the reviewed field,
    checks focus once more and presses Enter; this is not a handover.
    Sites that move focus on their own keep working. Accepted risk under
    ruling 15: the page's script can move focus between that last check
    and Enter, so Enter can land in another field on the page. Any
    submission still goes only to the reviewed origin.

## Rejected alternatives

1. **Ask per opaque host command.** Keeps existing utilities, keys and
   workflows. Lost: many taps, and the operator cannot really review what
   a mutable helper or remote endpoint does.
2. **Delay rollout until browser and mail adapters are ready.** Keeps more
   workflows working. Lost: leaves the existing gap open longer.
3. **Approve a fixed batch of effects.** Saves taps. Lost: changed targets
   and partial completion get hard to re-check. A turn-wide yes was never
   an option.
4. **Hold the turn open for the tap.** Keeps the flow in place. Lost: ties
   up resources and leaves stale context across disconnects.
5. **Structured operator rules at launch** (for example, a tap for every
   Calendar change). Lost: needs new settings and reliable action adapters
   first.
6. **Always refuse the automation on a warning** and send the operator to
   the service. Lost: more manual work even when the effect is reviewable.
7. **Let the reader hand back prose.** Easier. Lost: instructions can
   still cross the wall.

[direction]: https://github.com/bermudi/little-goblin/issues/1012#issuecomment-7329949198
[rulings]: https://github.com/bermudi/little-goblin/issues/1012#issuecomment-7333820536
[browser-ruling]: https://github.com/bermudi/little-goblin/issues/1013#issuecomment-7329949667
[payment-ruling]: https://github.com/bermudi/little-goblin/issues/858#issuecomment-7239852594
[gmail]: https://github.com/bermudi/little-goblin/issues/1037
[build-rulings]: https://github.com/bermudi/little-goblin/issues/1012#issuecomment-7663716356
[signin-rulings]: https://github.com/bermudi/little-goblin/issues/1017#issuecomment-7663716682
[signoff]: https://github.com/bermudi/little-goblin/issues/1012#issuecomment-7663851958
[js-on-ruling]: https://github.com/bermudi/little-goblin/issues/1017#issuecomment-7690125368
[frames-ruling]: https://github.com/bermudi/little-goblin/issues/1017#issuecomment-7690673466
