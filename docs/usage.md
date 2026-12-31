# Daily use

Two conversation doors: the app, which is the primary one, and Telegram
chat when `telegram.enabled` is true. A third surface, the Settings mini
app, lives behind a Telegram button and owns settings, not conversations.

## Topics are conversations

Each forum topic in a group is its own conversation with its own history and
settings. There is no `/new` or `/resume` — that job belongs to Telegram:

- **Start something:** create a topic, say hi.
- **Resume something:** post in the old topic. Full history is there.
- **No topics?** A group without topics is one standing conversation.

Your DM is different. A message after a quiet gap (`telegram.dmGapMinutes`,
45 by default) that is about something new starts a fresh conversation.
`/new` starts one by hand, and `/back` returns to the previous one.

A topic Telegram created with a placeholder name ("New Chat") gets
auto-titled from your first message — by `titleModel` when configured,
otherwise by the conversation's own model under a tight output cap. Rename
it yourself at any point and your name always wins; the bot won't overwrite
an explicit rename.

## Commands

Commands are settings and controls, not conversations. The settings ones are
per-topic (the topic you're in), and a settings change applies to the next
reply. A reply already in progress finishes the way it started, so a reply
never mixes settings.

| Command | What it does |
|---|---|
| `/voice` | Toggles voice-note replies for this topic. Speech is on by default; it needs `ffmpeg` and can be turned off with `tts: ""`. |
| `/stop` | Interrupts the running reply and drops anything queued behind it. |
| `/compact` | Compacts this topic's older history into a summary right now — the same thing the bot does automatically once a turn crosses the compaction trigger (272,000 tokens on models with a window over 300k; otherwise the window minus 16,384). Recent messages stay; nothing is deleted. |
| `/memory` | With no argument: memory status (health, queue, last recall, blocked rows) and whether this topic is included. `/memory on`·`off` set per-topic inclusion; `/memory retry`·`dismiss` handle blocked retention. [Memory](memory.md) has the full picture. |
| `/forget` | Deletes remembered content: `/forget <query>` lists matching sources, `/forget delete <n>` removes one for good — irreversible, and suppressed from future retention. |
| `/skill`, `/learn`, `/curator` | Use a skill by name or fetch one, make a skill from the conversation, and manage the skill usage clock. See [Skills](skills.md). |
| `/new`, `/back` | DM only: stop the current turn, then start a fresh conversation or return to the previous one. |
| `/start` | A canned hello (Telegram sends it when a chat first opens). Nothing more. |

Commands can be addressed (`/stop@yourbot`) in groups; a command addressed
to a different bot is ignored rather than fed to the model.

## How replies behave

- **Fire off several messages in a row** — they merge into one reply. The bot
  waits ~500 ms after each message before starting, so a burst reads as
  one thought. Messages sent while a reply runs also fold into that reply —
  except on the Claude Code engine, which has no mid-run injection seam:
  a steered message there is answered as its own turn right after, in the
  same order, never merged.
- While it works you see "typing…", plus status lines (`⚙ bash …`) as it
  uses tools. You can keep sending while it works.
- Finished replies get a 🫡 reaction on the last message — the end marker —
  plus 👍/👎 buttons. Tapping one records the rating; nothing reads them
  back yet, it's just collecting.
- If something goes wrong you get a short `⚠ …` message; the full detail is
  in the log, never in your chat.
- `/stop` a reply mid-flight and the chat shows `⏹ superseded` on what was
  sent so far — or nothing at all if nothing had gone out yet.

Long replies are split across messages automatically. Replies are threaded
to the message that triggered them.

## Sending media

Photos, documents, voice notes, audio files, videos, GIFs, video circles,
stickers — just send them, optionally with a caption. What happens:

1. The file is saved into `workspace/attachments/` where the bot (and you,
   over SSH) can reach it.
2. A model that understands that kind of media gets the file itself.
3. A model that doesn't gets the saved path instead — and can still read or
   process it with its tools. Nothing is ever silently dropped because the
   model couldn't see it.

Two special cases: voice and video notes are transcribed on arrival when
`transcription` is configured (see [Voice](voice.md)) — other audio files
are transcribed only if you ask — and a caption that happens to look like
a command (e.g. `/compact …`) is treated as a caption, not a command, when
it rides on media — the attachment wins.

Files up to 2 GB work if you're running the self-hosted Telegram bot API
(`telegram.apiRoot`); on the cloud API the usual Telegram limits apply.

## Issue work

Use the operator's issue-workflow skill to hand off and run issue work.
Goblin can drive T3 Code with its `t3` CLI through `bash`; the workflow
and its checks live in that skill. Goblin's code does not start issue
builds.

## The Settings mini app

When `publicUrl` is set, the chat has a **Settings** menu button that opens
a form for common settings: model, title model, favorites, the chat
picker's model list, thinking (the
dropdown only offers levels the chosen model supports), speech,
transcription, allowed users, URLs, providers, log level. Use this editor for
routine configuration. Supported settings apply live; boot-pinned settings
still need an approved restart. The Telegram mini app won't let you save a
config that removes your own Telegram user id. Delegation has its own
section for coding harnesses. The operator must name the harness in a
delegate request. The skill reviewer is a switch under Capabilities. Gmail
has no controls yet: configure it during bootstrap/recovery, validate with
Doctor, and use an approved restart. A delegation change is boot-pinned —
the page says when a restart is needed. Settings preserves validated
values it cannot edit. See [Configuration](configuration.md) for the save
and recovery rules.

Behind the scenes it's a page served by the bot on localhost, loaded by your
Telegram client over HTTPS — which is why `publicUrl` (a tailnet serve,
funnel, or reverse proxy in front of `http://127.0.0.1:<port>`) is needed.
Only `operators` can load it, and logins expire after a day.
The mini app and the PWA are the same client — the button opens its
settings page (the memories browser lives one tap away in the menu).

## The app

`<publicUrl>/app/` serves a standalone client — same door, no Telegram
client involved. It has unchunked long replies with real markdown, a proper
conversation list, and no 4-second WebView cold start. It's installable as a PWA — add it to your
home screen and it opens in about a second.

Conversations are **disjoint**. A conversation born in the app lives only
in the app; Telegram topics live only in Telegram — nothing mirrors. With
notifications on, an app reply you were not there for pushes to your
devices. Both pools share the same model, config and memory: it's the same
goblin behind a different door.

What works there: text, file uploads, voice notes (tap the mic to record,
tap again to send)
(transcribed at intake like Telegram voice notes when `transcription` is
set), read-aloud on replies, stop, retry, rename, delete, search, and the
model + thinking knobs. The chat header's window button opens the
**context window** view — the exact prompt of the newest model call
(system prompt, tool schemas, every message as the model read it, media
as byte counts), with role filters, a text filter, and a raw-JSON mode,
plus the conversation's full model-call lineage (tokens, cache split,
prefix relation per call). It's read-only and captured as the turn ran —
media bytes and replies-after-the-last-call aren't in it by design.

With `appToken` set, the app asks for the token once, proves it, and
keeps it on the device; unset means trust mode — anyone who can reach the
tailnet door is in. Trust mode must never sit behind a public `funnel`
URL — see [Security](security.md#the-app-channels-auth).

## The bot's identity files

- `workspace/SOUL.md` — who the bot is. Edit it by hand or by telling the
  bot. The change reaches the system prompt at the next **prompt snapshot
  boundary**: a new conversation or roll, compaction, or spin-off. It does
  not reach the next message of the same conversation. Side chats do not
  roll, so for them it lands at the next compaction. No restart is needed.
- `workspace/AGENTS.md` — the bot's operating notes, owned by the bot
  itself (it starts as a stub the bot is expected to grow). Same rule:
  edits apply at the next prompt snapshot boundary.
- `workspace/USER.md` — the bot's model of *you*: stable preferences as
  directives, each with an observation date. When you change your mind,
  the bot marks the old entry superseded instead of stacking a
  contradiction. Same rule: edits apply at the next prompt snapshot
  boundary.
- `workspace/skills/` — repeatable tasks the bot has learned; see
  [Skills](skills.md).
- `workspace/skills-proposed/` — skill drafts the bot saved on its own,
  waiting for your approval; see [Skills](skills.md).

## Programs

Ask in the chat where you want the replies: "every weekday at 8:30,
brief me on the news" stages a program proposal pinned to that chat
(or topic). A program is standing authority for one concern — a
charter plus a schedule — so creating one never happens on the bot's
own say-so: you get an approval card showing the complete candidate
(charter, triggers, lateness) and the program activates only when you
tap **Approve**. The same card appears for changes that widen
authority — a rewritten charter, a new trigger kind (a schedule on a
program that had none, a new or changed mail filter, a hook where
none existed). Everyday adjustments — moving the time, renaming,
toggling, deleting, removing a trigger, rotating a hook — apply
directly. If a program changed since its proposal was staged the tap
refuses and explains; a newer proposal supersedes an older pending
one for the same program. Replies arrive as ordinary messages in the
same place. Programs survive restarts; missed occurrences coalesce
into at most one fire, judged by the latest missed occurrence. By
default there is no lateness limit; set a program's
`maxLatenessMinutes` when a stale reminder should be skipped. If the
latest missed occurrence exceeds that limit, the scheduler advances
past the overdue occurrences and records one skip warning; skips do
not update `last_run`. Tell the bot "list my programs" / "delete the
news brief" to manage them — the list shows pending proposals beside
active programs.

### Webhooks

A program can also wake on demand: ask for a hook ("give the build
watcher a webhook") and, once you approve the proposal, you get a secret
URL — the app shows it on your screen, Telegram DMs it to you. Anyone who
POSTs to it fires the program with the request body as the event. The
credential doesn't exist before your tap, and it never goes into a group
or to the model. Approving a hook request while `publicUrl` is
unset refuses with the reason; set it in the mini app and tap again.
If the DM itself fails after approval, the program is still active —
ask the bot to rotate the hook to resend the URL. The URL reaches the
outside through the same door as the mini app: with `tailscale serve`
it's tailnet-only; `funnel` (or any public proxy) makes it reachable
by GitHub, CI, etc. POSTs over 32 KiB are refused and a program fires
at most once per minute. Ask the bot to rotate the URL if it leaks, or
to disable the hook entirely.
