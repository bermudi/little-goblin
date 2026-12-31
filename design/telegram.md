# Telegram — goblin design

> **Frozen (operator, 2026-11-24):** fixes only; the DM stays
> ([decision](decisions/one-assistant.md)).

## Channel availability (ruling 2026-10-22)

`telegram.enabled` is an explicit boot-pinned channel switch; absent stays
`true` for legacy configs. When `false`, startup resolves no bot token,
constructs no bot, starts no polling or Mini-App authentication, and mounts
no Telegram delivery/private-DM seam. `/app` and `/api/app/*` remain live;
Telegram-targeted wakes, notices, approvals, mail presentation, and resume
requests return an explicit channel-disabled result rather than submitting a
turn without an output door. `operators: []` is legal only in this mode.

When `true`, the channel attaches *deferred*: boot builds the runtime,
mail/program owners, wake/resume seams, HTTP, the scheduler and the mail
watcher on `tg = null` first, then runs the init task — token resolve,
`getMe` (30s deadline), seam attach, interrupted-run notices, inbox
replay, polling. The notices ride the durable `boot_notices` outbox
(#579): every attach sends the rows still pending — this boot's crashes
plus any a dead boot never delivered — and claims a row only after a
send lands, so retries across boots never drop a debt and never
double-send a landed one. At the `getMe` deadline, the init signal is aborted and
initialization is joined before any retry: grammY can retry transport errors,
so abandoning the promise would leave a competing initialization alive.
Attach *retries with backoff* (5s → 15s → 30s → 60s →
5m cap) until it lands, the channel seals, or a live config write
disables it (ruling 2026-10-25): the observed boot failure is the
secrets wallet or the resolver still coming up — environmental,
self-healing — and a one-shot attempt meant every such boot left the
channel dead until the next restart. A successful in-process config write
that disables Telegram latches cancellation for that attach, even if a later
write re-enables it before an await finishes; it also wakes backoff promptly.
External file edits are not watched. A partial attempt is superseded
(stop/drain) before the next try so two `getUpdates` consumers never
fight over the token. In-flight initialization checks the seal and live
switch after each asynchronous boundary, including inside bot initialization
before using the store or publishing Telegram commands. A bot obtained during
cancellation remains owned and is stopped/drained; shutdown and attach share
that cleanup. Cleanup stops polling, joins the polling promise (grammY's
`stop()` alone does not wait for middleware), and only then drains intake.
Each cleanup step is attempted and failures are logged with context; a failed
cleanup stops retries instead of risking overlapping owners.
The live switch only cancels an *in-progress* attach, not an already attached
channel (the switch remains boot-pinned). A `getUpdates` ending mid-run (grammy rethrows
401/409) still detaches the same seams without retry — that death is
fatal, not environmental — and keeps the app up. The mini-app door and
`botToken` fail closed until attach. A disabled channel keeps its saved
`telegram.model`/`thinking` pin dormant: the ref's syntax still
validates, provider membership and the thinking clamp apply only once
the channel is re-enabled.

## Shared model/thinking selection (ruling 2026-10-06)

All Telegram conversations (rolling DMs, group topics) share one
`telegram.model`/`telegram.thinking` selection, edited in the Settings mini
app, separate from root `model`/`thinking` (defaults for future **app**
conversations). Telegram never reads retired conversation overrides. Changes
apply next turn without interrupting the current answer.

## Telegram intake & delivery

- **Coalescing buffer**: rapid-fire messages merge into one turn; quiet
  window **500ms** (ruling 2026-09-25; measured on a live 7-chunk paste:
  worst inter-chunk gap 167ms ≈ one public-API long-poll RTT ~185ms — 3×
  the observed worst); 200–300ms is safe only LAN-side (self-hosted
  bot-api). The window does not close while another message of the same
  lane is still being downloaded or transcribed, so an album is one turn;
  the 10s max wait still applies. The first update that fills a lane's buffer (empty →
  non-empty) pings `sendChatAction typing` once at intake — the buffer's
  empty→non-empty edge, so a held burst still shows liveness while it
  coalesces (2026-11-13); the delivery sink's interval owns liveness from
  admission. The half-run rule holds: a committed turn doesn't rerun after a
  model crash — protecting future updates, not input lost before the
  journal existed. A duplicate never makes a second turn; an
  `edited_message` is not a second message (ruling 2026-10-13): while the
  original coalesces the edit amends buffered text in place, after commit
  it's ack-and-log — acked in-channel with `Edit not applied — I already
  read the original. Send it again to change it.` (2026-11-13). A
  `file_unique_id` swap is a different message.
- **Delivery**: a sendMessage timeout is ambiguous — the request may still
  land — **never resend**: stop the turn and best-effort send a "delivery
  uncertain" notice (fencing suppresses retries); a sendVoice timeout
  likewise stops voice, no text fallback. Flood control: a 429's
  `retry_after` is waited out (bounded retries, 20s cumulative cap) with
  +0–250ms jitter per wait so simultaneous callers don't re-collide in
  lockstep, then the 429 propagates.
- **Reply ratings**: 👍/👎 and the 🔊 ride a clean-completed reply's last
  bubble; errors, fenced, voice-mode, and guest replies get none. The
  callback is only the Telegram adapter over the shared record-only
  `reply_ratings` store (design/app.md → Reply ratings). Concurrent taps
  record latest-wins and serialize the message edits in the same order, so
  successful edits show the latest recorded vote even when callbacks carry
  stale markup. Telegram edit failures or timeouts can leave the display
  stale; the stored rating remains authoritative. **Record-only by ruling**:
  nothing consumes the rows — model view, history, FTS, memory, reviewer; a
  consumer needs a ruling first.
- **TTS**: default-on; `tts: ""` is explicit off. `edge` is unofficial
  read-aloud (can break); `logfare`/`mimo`/`onemin` doc-pinned, unverified
  live (1min's TEXT_TO_SPEECH feature: envelope answer, audio fetched
  from the signed temporaryUrl, chunks at 4k of their 4,096-char cap —
  onemin-speech.ts).
  Failures warn + a short chat message, never a turn failure; the tap
  answers immediately (callbacks expire in seconds). The boot ffmpeg/libopus
  probe failing takes TTS down for the run (boot warning; install ffmpeg,
  restart). No button in voice mode. The 🔊 resolves the full reply
  durably (ruling 2026-11-13): at finalize every landed bubble's message id
  is recorded against its reply event (`telegram_deliveries`, one row per
  chunk, all pointing at the same seq), so a tap speaks the whole reply
  across restarts, evictions, and split replies. A lookup miss — history
  predating the table or a rewound reply event — reads the tapped bubble
  and notes in-thread that only that part could be read.
- **Files**: `send_file` names, it does not send — "Telegram send is
  delivery, not a tool": sends ride the same chain and fencing, so a
  `/stop`'d turn can't emit one. Magic bytes decide, never the extension;
  `as_file` forces documents (sendPhoto re-encodes; documents byte-exact;
  GIFs documented — sendPhoto strips animation). Capped at the local
  bot-api's 2GB upload ceiling.
- **Voice mode**: `/voice` toggles per conversation (`/voice on|off` sets it) — a flag write that
  applies to the next reply, never a fence (ruling 2026-11-20, #820). A
  reply already streaming keeps the medium it started in, so a turn never
  switches medium mid-flight. The record keeps the text, so
  toggling off loses nothing and "what did you say verbatim" stays
  answerable; with transcription, a voice-mode topic is ears-in-ears-out.
  A failed transcription keeps the attachment (the model sees the file)
  and tells the operator — a one-line `⚠️ Couldn't transcribe this voice
  note: <reason>` in the lane, mirroring the app chip that surfaces the
  same stored error.
- **Mini Apps**: Telegram requires HTTPS and the *client device* fetches the
  page, so the door is config (`publicUrl`) — NAT-first by construction
  (`tailscale serve`/`funnel`, or any cert'd reverse proxy). **One client,
  two doors (ruling 2026-10-10):** the Telegram door serves the same
  `app/dist` bundle the PWA runs, in **telegram mode** — operator surface
  only (no rail, chat, or composer) — auth unchanged (initData per
  request), and the self-lockout guard works here too (it refuses to drop
  the *requesting* Telegram id from `operators`). **Prohibition (ruling
  2026-10-13):** `telegram-web-app.js` is never fetched — no third-party
  script, live or a pinned copy, executes there; both doors are one origin,
  the app token in its sessionStorage. Telegram Desktop does not inject
  `window.Telegram`; a local shim stands in (ruling 2026-10-13), reading
  `tgWebAppData` from the URL hash and posting `web_app_ready`/`expand`
  via the official bridges. Settings-from-Telegram depends on the app build
  (the release that shipped it built the client; rollback is a symlink
  flip, design/deploy.md — accepted by ruling). `/`
  redirects to `/app/` with a *relative* Location — the #105 rule: never
  bounce off a Host the backend guessed.
- **Commands** are few on purpose; `/model` and `/think` are retired — the
  mini app owns model/thinking. Group topics have no conversation-lifecycle
  commands; the DM's gap rule rolls it, and `/new` and `/back` steer that
  by hand ([Rolling DM](#rolling-dm-ruling-2026-10-03)). `/start` gets a canned greeting,
  consumed before intake, never a model turn, hidden from the menu.
- **Large files**: self-hosted `telegram-bot-api` on the prod box —
  designed, **not deployed**; nothing runs it and goblin polls the cloud Bot
  API (20 MB cap in effect). Needs `api_id`/`api_hash` from a my.telegram.org
  app registration (operator account, secrets; mint fresh — the v1 copy
  died with v1's tree); one app cred for all instances, dev/prod split on
  bot token + server instance. No inbound ports — long-poll only; `getFile`
  returns an absolute local path; uploads ≤2GB; `file://` sends. The working
  dir is a staging cache, not storage — periodic clean is safe (worst case =
  re-fetch via `file_id`). Deploy: static binary + systemd unit, built
  off-box — the TDLib compile is heavy.

## Rolling DM (ruling 2026-10-03)

The DM is the quick lane — one long chat, no topics. A
forever-conversation drags stale, expensive context into unrelated questions,
so the DM is a **rolling address**: one current conversation, split by quiet
gaps. Every admitted class rolls (operators personal, `allowedUsers`
standing sandbox); the gap check is routing machinery, the same for both.
The routing rule is shared with the app's [Rolling chat](app.md#rolling-chat-ruling-2026-11-21-840).

**Why gaps, and why not just a timer.** Caching moots it — z.ai's prefix
cache is mostly gone by ~8 minutes, fully cold past ~13 (measured
2026-10-03, small sample) — so a long gap re-reads 30–40k tokens at full
price. Hermes's idle+daily resets were removed after resurrected sessions:
surprise was the failure; goblin's recall + `history_search` make a wrong
fresh start a "no, the earlier thing" away.

**The rule.** Per DM burst (post-coalescing, pre-admission): (1) last event
(either side) younger than `telegram.dmGapMinutes` → join, no check;
mid-turn bursts steer. (2) swipe-reply (`reply_to_message`) joins the
current conversation, no check, carrying the replied-to text as a quoted
part — a reply from an older conversation must still say what "this" is.
When the sender selected a substring (`msg.quote`), the part carries
that excerpt marked `selected excerpt`, never the whole parent
(2026-11-13). A reply whose target lives in another chat arrives as
`external_reply` with no `reply_to_message`; it gets the same quoted
part — the sender-selected `quote.text` when present, else a
placeholder naming the origin (`@user`, hidden-user name, `chat
"title"`, `channel "title"`) and the media kind — never silently
dropped (2026-11-13).
The quoted part is bound to 8000 chars in the model's view — the durable
row keeps the full text — and a cut is marked `…[truncated N chars]`; a
reply to a textless message renders `[replying to a <media kind>
message]` (`[replying to a message]` when there is none) so the marker
is never absent (2026-11-13). A `forward_origin` on the incoming message
prefixes its text with `[Forwarded from <name> at <date>]`, the date in
the operator's zone with its offset — the model sees provenance, not
unattributed words. Forwarded or quoted text can also
[mark the chat](decisions/rule-of-two.md#what-counts) as having read outside
content (#1350).
(3) past the gap: with an assistant reply on record, the follow-up check decides (follow-up →
current, new subject → fresh); with none, join. (4) no current conversation
→ fresh, no check. A fresh conversation starts empty; memory and
`history_search` are the bridge, by design.

**The follow-up check.** One System One `noul` call on the shared client.
It sees the gap, the new message, and up to four recent exchanges, newest
first — each one user message plus the last assistant reply after it
(newest side up to 2,000 chars each, older sides 600); a missing side reads
`""` (operator, 2026-12-15, #1146).
Fresh only when `p(follow_up) < 0.3` — a wrong continuation costs one cold
read, a wrong fresh start is the surprise above; every check logs its
probability. **Failure** (no client, `System1Error`, timeout) → follow-up,
warn-logged.

**The marker.** Fresh-conversation delivery sends the boundary marker before
admission work — first, so the boundary shows before the answer; delivery,
not history (in neither conversation's events). A marker send that times
out is abandoned, never resent and never thrown at the fire-and-forget
callers — but it may still land late, after the answer, so the timeout is
logged at error carrying the marker text (`— new conversation —`) for the
operator to spot in the chat (ruling 2026-10-31).

**Settings stay per conversation** (operator ruling): `/voice` and `/memory`
belong to the conversation they were set in; a fresh one starts at the
defaults. A settings command arriving past the gap rolls first (no check — a
command is not a follow-up); `/stop` and `/compact` act on the current
conversation and never roll.

**Manual DM navigation (operator ruling, 2026-10-05).** `/new` stops the
current turn and queued reviews, then creates a fresh current conversation
immediately — no check, even while busy. `/back` stops the turn and returns
to the conversation it was started from; repeated `/back` walks further
back; at the first conversation or with none current it reports none and
changes nothing. DM-only; group topics get an explanatory reply. Nothing
replays or copies — the operator resends after navigating. A new
conversation records its predecessor, and `/back` follows that link, not
the id counter — `/back` → `/new` → `/back` returns
to the source; ids never reuse an abandoned conversation, deleted ordinals
aren't re-minted, and selection resets the quiet-gap clock without rewriting
historical timestamps.

Commands bypass slow media intake; pending input is durably assigned to the
outgoing conversation as history-only — it never starts a turn — and
archived input can't roll the pin. A persistence failure stops
acknowledgement, not silent loss; a command addressed to another bot routes
nothing. Slash-shaped text that matches no known command is never admitted
as chat text: in private, or when addressed `/cmd@<thisbot>` in a group,
it earns `Unknown command /x. Type / to see the commands.` — `/model` instead points to the
app (Settings → model, where the picker lives); a bare `/cmd` in a group
is dropped silently, since it may be another bot's (2026-11-13).

**DM topics are retired.** Old DM-topic conversations stay in the store —
readable, searchable — never routed to again; any DM message resolves to the
rolling address. Programs pinned to DM topics were re-pinned at cutover
(one-off). **Unverified:** whether BotFather's threaded mode must be off for
the DM to render as a plain chat, and whether a threadless send behaves while
it's on.

Topic-root replies do not bypass the gap check: Telegram marks topic
messages as replies to the root. Delegation notices join without rolling
because they continue operator-started work.

## Roles and permissions (ruling 2026-10-11)

The unit of trust is the person, not the chat. Two config lists: `operators`
(min 1 while `telegram.enabled`; may be empty when the channel is off) and
`allowedUsers` (may be empty). Everyone else is a stranger,
never served: **their first summons in each chat gets one short refusal
line and nothing else** — no turn, no conversation, no state, no meter.
**Once per stranger per chat, ever** (ruling 2026-11-18, #245): the durable
record is keyed by chat and sender; later summonses are silent, and deleting
the refusal message does not re-arm it.
The line names the sender's own numeric Telegram id so a misplaced
operators/allowedUsers entry is self-diagnosing, and the shipped example
id `123456789` is flagged by a boot warning and doctor's
`config.operators` check (2026-11-13)
(bot DM, member-chat @mention or reply-to-goblin, guest surface — settled
into the placeholder). Ambient non-operator group chatter is not a summons —
dropped, no reply.

**Only operators reach normal intake.** Non-operators reach the bot through
guest summons or not at all — an allowed user's plain group message must
never fall into the room's standing conversation, the operator's personal
lane. This ruling deletes the 2026-10-06 chat-trust machinery (`/open`,
`/off`, the `guest_open_chats` row, epoch fencing, the per-user daily
budget): strangers are never served, so room trust has nothing to admit.
Settings and privileged commands (`/voice`, `/memory`, `/forget`,
`/compact`) are operator-only by sender, checked before routing or
conversation creation; approval grants sandbox chat, not command authority.

**Sandbox class invariants.** Persona follows class at conversation
creation; the tool filter is **persona-driven** — any conversation pinned
`persona: guest` gets the sandbox toolset (`search` only) whatever channel it
lives on: the guard is the persona column, not the address shape (a channel
check would hand a persona-pinned DM the full toolset). Sandbox conversations
are memory-excluded by construction, capped per reply by `guest.outputChars`,
**uncapped in turn count** (ruling 2026-10-11 — the named list is small and
vouched for), and reactive only: no bell, pings, program hooks, or mail
authority.

**The mid-flight recheck is DM-scoped.** The gate's verdict is intake-time
truth; a save during coalescing is re-adjudicated at flush only where the
lane names the person (a private chat's lane key IS the sender's id, so a
demotion drops the batch before routing). Topic/group batches carry no
sender identity, so a demoted operator's coalesced group input still runs.
Accepted residual: the window is the coalescing delay.

## Guest mode (ruling 2026-10-06)

- **Guest summons** — `@goblin …` where the bot is *not* a member arrives as
  `guest_message`: the summoning message plus the one it replied to, nothing
  else (no history, no participant list). One reply per summons —
  placeholder-first, then streamed into — one message only: no multi-bubble
  chunking, files, or voice; capped at `guest.outputChars`, with an explicit
  truncation notice pointing at the bot DM.
- **Member mentions** — mentions and replies-to-goblin from third parties in
  chats the bot *is* a member of route to a guest turn with the **normal
  delivery sink**; the bot may speak like any member. The operator's own
  messages there are ordinary intake: a standing conversation in that chat,
  full agent, no guest machinery.

Summonses classify by the two lists alone; a stranger's first-ever summons
per chat gets the refusal line, settled into the placeholder where there is
one. Group privacy
mode stays ON deliberately: the bot receives only mentions/replies in member
chats, mirroring guest mode's no-history property.

**Three classes, decided per summons, enforced by hard exclusion.**
`from.id ∈ operators` (read live; the BotFather platform restriction is OFF,
so goblin owns every gate) → a *personal* guest turn: the normal persona,
told **other people can read the chat** — be deliberate before surfacing
private material — with the personal toolset minus everything that pins,
reaches beyond the chat, or changes medium (one ruling everywhere, even
where the member surface's sink could deliver them).
`from.id ∈ allowedUsers` → a *sandbox* turn: a **guest persona** prompt (no
SOUL.md, no USER.md, no skills — nothing private in, nothing about the
operator out) and a toolset of `search` only — constructed, never a
prompt-level promise. **No sandbox `fetch` (ruling 2026-10-09).** Personal
`fetch`'s premise (the caller has `bash`) is what the sandbox removes, and
Bun's `fetch` can't do the pinned verification a complete guest check needs
(no custom resolver; resolve-then-check is DNS-rebindable). Incomplete is
worse than none — the tool is out entirely, returning only as a designed
feature, never by re-extending the personal one. A busy guest conversation
gets one refusal line, never a steer — a steered reply would land in another
summoner's message.

**Identity and record.** Guest conversations are keyed per chat per
summoner — reply chains and budgets scope to a person, not the room.
Summonses are discrete: no coalescing, no rolling — each is one turn. All
guest conversations are `memory_excluded` by construction: no recall, no
distillation, no skill review (the reviewer kill-switch coupling is
deliberate), out of FTS — off the record entirely. A `persona` column
freezes the prompt class at creation — guest conversations and allowed
users' standing DMs alike — and drives the sandbox tool filter; a later
class flip busts the frozen prompt snapshot with the persona, both
directions — a demoted caller must never keep the personal persona's bytes.

**Intake plumbing.** Guest handlers register **before** the access gate, and
summons traffic never hits it. The refusal send is detached — overload drops
it with a log line, never a backlog, never stalling polling. BotFather
toggles are the operator's: Guest Mode on, Restrict bot usage **off**;
goblin's gates decide everything.

**Audience awareness rides the burst, not the snapshot.** The system prompt
is frozen per conversation (cache stability), so the audience note is a text
part injected at the head of every burst in a group-addressed conversation —
always current, append-only, prefix-stable — covering every member group,
the operator's standing conversation and topics included; private chats
never get one: a chat where the bot is a member and the id is positive *is*
the bot DM.

**Probes (unverified, resolve at enablement).** Whether `guest_message`
arrives in Telegram's default update set (else pass explicit
`allowed_updates`); whether member-chat mentions double-fire as both
`message` and `guest_message` (dedupe by chat+message id if so); the
`answerGuestQuery` deadline (placeholder-first makes it moot); the edit
window on guest messages. Media in third-party summonses is caption text
only in v1 — photo intake for the member surface is a follow-up, not a
ruling.

## Formatted replies & draft streaming (ruling 2026-10-12)

Bot API 10.3 adds two primitives: **rich messages** (`sendRichMessage`;
markdown/html/blocks; 32 768-char cap; no edit after send) and **drafts**
(30-second ephemeral previews that must be followed by a real send to
persist). Probed live 2026-10-12 in the operator DM: markdown renders, 6 KB
passes, `expandable_blockquote` works on plain sends, both draft variants
stream and refresh at ≤15 s. Rich messages can never be edited.

**Live preview = a normal message edited in place; final = one rich send
(chosen by the agent, 2026-12-31, waits for the operator's confirmation;
alternatives: typing only, or rich replies off).** Drafts are removed for
#1401: Telegram for Android disables Send while a bot draft is live, so a
DM turn could not be steered. While a rich-mode turn runs, a normal message
is sent silently (link previews off, no reply threading) and edited in place
with the live text and tool lines; completion sends one rich message
(notifying, threaded to the question) and then deletes the live preview.
The preview is not edited into the final: an edit does not notify, and the
salute message effect needs a send. A preview failure never affects the
final reply. If sending the live message is ambiguous (timeout, dropped
connection), that turn shows no live text; the answer still arrives. If a
timed-out final send lands later, the live preview is removed at that point
(including a single-window plain fallback). Accepted risks: a crash mid-turn,
or a delete that Telegram refuses or that keeps failing, leaves the live
message in the chat; the live message and the final answer are briefly both
on screen.

**Typing stays live (ruling 2026-10-14, operator).** The tick pings typing
while the turn runs — the live message carries content, the chat action
carries liveness. The finalizing send carries `reply_markup` (ruling
2026-10-13): the rating row goes out on the `sendRichMessage`, not a
follow-up `editMessageReplyMarkup` racing "bubble up" against "buttons on".

**Rich stays DM-only; the plain sink renders HTML everywhere (ruling
2026-11-13).** Rich live previews and `sendRichMessage` remain DM-lane
primitives — group rich rendering and reply-threading stay unprobed. But
the plain edit-streaming sink no longer ships literal markdown in groups
and topics: each chunk window renders the model's markdown to Telegram
HTML (`parse_mode: "HTML"`; `src/tg/tg-html.ts`), with a split code fence
closed and reopened at the window boundary so both halves stay monospace.
A window whose render overshoots the 4096-char cap sends raw text, and a
definite 400 `can't parse entities` rejection retries that chunk once
unformatted — it stays raw for the rest of the turn; any other send
failure keeps the existing uncertainty handling.

**A reply never makes Telegram load an outside address.** A rich message
fetches the media its Markdown or HTML names, with no tap. A reply that embeds
remote media is therefore sent as plain HTML, where the image is a link, with
the link preview off ([plain replies](decisions/rule-of-two.md)).

**Guest answers edit into rich (ruling 2026-10-13).** `editMessageText`'s
`text_or_rich_message` accepts an `InputRichMessage` (`{markdown}`) with
`inline_message_id` — the placeholder is updated in place, never replaced by
a second message; the boundary is the send side (a *sent* rich message can't
be edited). Live behavior is **unprobed**, types pinned: the first rejected
rich edit flips that sink to plain edits for the rest of the turn —
warn-logged, the reply still lands. The placeholder stays plain text — a
platform that can't answer rich would drop the summons at placement.

**Kill switch, not feature flag.** `telegram.richReplies` false restores
the plain-text sink verbatim — a phone-only operator needs a config
off-switch if rich replies misbehave, not a code deploy. A rich finalize
failure degrades that turn to fresh plain messages and deletes the preview
once they land; a preview failure never loses the reply.

**Reasoning (`telegram.showReasoning`, default false, DMs only).** When on,
reasoning streams into its own live bubble (`💭 ` plus the last 3500
characters) ahead of the answer and lands in the final message as a
collapsed block above the reply text. Probe 2026-10-12 pinned the exact
collapsible syntax: `<details>/<summary>` renders collapsed, `<tg-details>`
does not parse; the native thinking block cannot be received in messages.
Reasoning never renders for guests.

**Buttons and small parts.** `force_reply` is declined — no in-scope
consumer. The client-side stop button (`can_stop`) is declined (operator
ruling, 2026-10-12), and no draft is sent now, so the
`stopped_message_generation` handler stays only as a tripwire. Stopping
stays the typed `/stop`. Porting the app channel's `ui` tool would reverse the chat-native
ruling in design/app.md — its own conversation; out of scope here.

**Completed-turn salute effect.** A completed DM turn's rich send carries
`message_effect_id` for the 🫡 salute (the reaction stays the real marker);
the id is pinned against the live API (`EFFECT_ID_INVALID` on garbage).
Effects are premium-gated at the receiving chat — the first
`PREMIUM_ACCOUNT_REQUIRED` retries the send once without the param (a 400 is
definite, nothing landed) and drops effects for the process lifetime;
restart re-probes. Multi-image sends share one album; documents never wait;
a group timeout means the album may be live (uncertain, never resent).

## /skill (ruling 2026-10-21, operator ask)

The Telegram door onto explicit skill invocation (mechanism ruling:
design/skills.md → Skill invocation). `/skill <name>` submits the turn
with a `data-skill` part plus any accompanying text; the name resolves
against the catalog including manual-only ones — naming it is the
operator's override. A name the catalog doesn't know, or a bare
`/skill`, replies with the catalog (name, one-line description,
manual-only marked). `/skill <github-url> [text…]` runs the temp-skill
pipeline at intake and replies with the preview — name, size, source,
System One verdict — and a ✅/🚫 row; yes submits the held turn (part +
held text), no drops it. The pending confirm is keyed by a short token
(the URL cannot ride the 64-byte callback cap), lives in process
memory only — a restart or `/stop`-adjacent epoch change loses it, and
the command re-runs instantly off the skillcache.

Invariants:

- **Operators only.** `/skill` rides the privileged-command set —
  sender-gated before routing, catalog read, or fetch, like `/memory`
  and `/voice`. The callback tap is refused the same way.
- **Shared delivery.** A `/skill` turn is indistinguishable from a
  typed one: the durable message starts with the shared-chat audience
  note in group lanes (never in DM/guest lanes), and the turn gets the
  same conversation-configured sink ordinary intake builds (voice,
  rating, rich drafts) — both doors construct it through one helper.
- **Bounded replies.** Every reply — the catalog and the unknown-name
  answer alike — is chunked under Telegram's message cap, packed at
  newline boundaries; a pathological line splits rather than
  truncates, and the echoed name is bounded independently. Replies are
  awaited, so a failed send is a failed command.
- **Epoch fencing.** The conversation's epoch is captured before the
  fetch and re-probed synchronously after the fetch and after scoring
  — a `/stop` or `/new` landing mid-flight cancels to a plain reply,
  never an actionable card. Between a successful probe and the
  pending+preview publish there is no await: nothing can interpose.
- **Single-use, expiring confirms.** A pending confirm is deleted when
  tapped regardless of outcome, checked against its 15-minute TTL at
  tap time, and invokes only when the conversation still exists and
  its epoch still matches the capture — anything else is stamped
  stale/gone, never submitted.

**Skill proposal taps are fingerprint-bound (ruling 2026-10-31).** The
reviewer's proposal notice carries a short content fingerprint of the
staged proposal (12 hex of sha256 over its files) in the ✅/🚫 callback
data. A tap installs or discards only when the current on-disk proposal
still hashes to it; a mismatch — or a legacy button carrying no
fingerprint — answers "proposal changed, review again" and applies
nothing, so a proposal the reviewer re-parked after the notice is never
installed unseen. No fingerprintable proposal, or data over the 64-byte
callback cap, degrades the notice to conversational approval.

The app's Install and Discard buttons follow the same rule. The listing
carries the fingerprint of each draft, the button sends it back, and a
draft that changed since is refused and listed again.
