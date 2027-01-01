# Configuration

Two files in your goblin home folder (`~/goblin` unless `GOBLIN_HOME` says
otherwise). Settings go in one, secrets in the other — never the twain.

- `goblin.json5` — everything adjustable. No secrets here, ever.
- `auth.jsonl` — secrets. Mode `0600`.

Use **Settings** in the app or Telegram mini app for routine changes.
`goblin.json5` is the persisted configuration, not a parallel editing
interface. The Telegram mini app refuses to save a config that drops your
own Telegram user id (that would lock you out).
A save validates the incoming settings, then rewrites the file whole, as
one canonical JSON5 object with every default materialized. Comments and
key order are not configuration and do not survive a save; unknown keys
anywhere in the file are refused at load rather than silently stripped, so
a typo fails loud. Save freshness is guarded: the mini app sends the
version it loaded (`If-Match`), and a save from a stale page is refused
instead of overwriting a newer one.

Direct file edits are for bootstrap and recovery, including advanced blocks
that do not yet have Settings controls. Start from `goblin.json5.example`,
keep secrets in `auth.jsonl`, and validate with
[Doctor](operations.md#diagnostics-and-first-start-acceptance) from the intended
checkout before an approved restart. Reopen Settings afterward to load the
current version. A malformed or schema-invalid existing file blocks saves;
Settings will not silently reset it.

When updating to strict unknown-key validation, check the existing file with
Doctor from the new checkout before deployment. Unknown top-level or nested
fields must be corrected explicitly; they are never silently discarded.

## `goblin.json5`

Annotated example ships as `goblin.json5.example`. The common knobs are
below; [the rest](#blocks-documented-elsewhere) have their own pages.

### Independent channel settings

Root `model` and `thinking` are **app defaults for future standalone
conversations, the first Rolling chat roll, and a bot's first main
conversation when the bot sets no default**; each later roll and each later
bot main conversation keeps the model and thinking level of the one before
it.
The copied example also sets `telegram.model` explicitly: changing only root
`model` does not change Telegram's answering model. Configure both selections
when setting up a provider; onboarding does not choose either for you.
Each app conversation keeps its own durable selection; changing defaults
never changes existing chats. The app chat's model/thinking controls edit
that conversation only.
On the app's empty start screen, the controls edit defaults for new chats.

Telegram uses one shared selection across all DMs and topics:

```json5
telegram: { model: "zai/glm-5.3-flash", thinking: "high", dmGapMinutes: 45 },
```

The Telegram Settings mini app offers separate Telegram and App default
controls. Old configs without Telegram model/thinking keys start with the
root values; a save writes them explicitly, so later app-default edits do
not change Telegram. Existing app chats initialize once at startup.
Changes affect the next turn, **not** an answer already running; no need to
stop it. Compaction follows the same channel/conversation selection.
Removing a provider moves every app chat still using it, archived chats
included, to the app default model. Renaming a provider carries its chats
along to the new name. Either one ends an answer already running on that
provider.

### Providers

```json5
providers: {
  zai: {
    kind: "openai-compatible",
    baseUrl: "https://api.z.ai/api/coding/paas/v4",
    auth: "zai",          // name of the secret in auth.jsonl
  },
  // Alternative protocol for an endpoint that supports Responses:
  // zai: { kind: "responses", baseUrl: "https://api.z.ai/api/v1", auth: "zai" },
  openrouter: { kind: "openrouter", auth: "openrouter" },
  // codex: { kind: "codex" },   // ChatGPT subscription via `codex login`
  // claude: { kind: "claude-code", auth: "claude-code" },
  //                               // Anthropic via the Claude Code subscription
}
```

Five kinds exist (the shipped example uses `responses` for Z.AI):

| Kind | What it is | `auth` points at |
|---|---|---|
| `openai-compatible` | OpenAI-style Chat Completions endpoints | a secret in `auth.jsonl` |
| `responses` | OpenAI Responses endpoints; requires the appropriate `baseUrl`, not a Chat Completions URL | a secret in `auth.jsonl` |
| `openrouter` | OpenRouter | a secret in `auth.jsonl` |
| `codex` | ChatGPT-subscription models | nothing — sign in from Settings → Accounts & keys; tokens live in `$GOBLIN_HOME/state/codex-auth.json` (falls back to `~/.codex/auth.json`; `authFile` pins a path) |
| `claude-code` | Anthropic models through the Claude Code subscription (a second turn engine — `design/model.md` → The claude-code engine) | an `auth.jsonl` record holding the OAuth token (default record name: `claude-code`) |

For `codex`, use **Sign in with ChatGPT** in Settings (a device code you
approve on any browser). Goblin keeps its own token file, so signing in or
out never touches your terminal's `codex` login. Until the first in-app
sign-in it reads `~/.codex/auth.json` (run `codex login`); an explicit
`authFile` pins a path and disables in-app sign-in. Expired tokens are
refreshed in-process and written back.

Codex conversations search the web with goblin's own `search` tool, like
every other route. A `codex` block still accepts `webSearch` (`"live"`,
`"cached"` or `"off"`), but the setting has no effect — see
`design/web.md`.

Blocks switched off in Settings move under `parked` instead of being
deleted, so switching them back on restores every field — including the
ones only this file edits.

#### Claude Code (subscription lane)

```json5
claude: {
  kind: "claude-code",
  auth: "claude-code",   // auth.jsonl record holding the OAuth token
},
```

A `claude-code` provider runs Anthropic models on the Claude Code
subscription instead of API credits. To set it up from the app: Settings
→ Accounts & keys → + Add model service → Claude (subscription), run
`claude setup-token` on a machine signed in to the subscription, and
paste the token into the service's key box. A pasted key applies without
a restart and is stored as plain text in the 0600 `auth.jsonl`.

To keep the token encrypted instead, run `pass-keys add goblin-dev
claude-code`, add
`{"name": "claude-code", "value": "!pass-keys get goblin-dev claude-code"}`
to `auth.jsonl`, and restart. The token enters only
the child CLI's environment; all child state stays under
`$GOBLIN_HOME/state/claude-code/`, never `~/.claude`. Thinking levels map
to the CLI's effort rungs (low..max; `off` disables). One behavioral
note: steered messages (a second submit while the turn runs) queue
into the next turn on this lane — see `design/model.md` → The
claude-code engine. After adding the provider, pick a model from the
model picker.

#### 1min.AI (OpenAI-compatible relay)

```json5
onemin: {
  kind: "openai-compatible",
  baseUrl: "https://api.1min.ai/openai/v1",
  auth: "onemin",
},
```

`auth` names your 1min.AI API key (`pass-keys add goblin-dev onemin
Keys/<Item>`, then an `auth.jsonl` record
`{"name": "onemin", "value": "!pass-keys get goblin-dev onemin"}`).
Model ids come straight from 1min's catalog (`gpt-5.4`, `qwen3.6-plus`,
`moonshotai/kimi-k2.6` — ids keep their slashes); the picker isn't
pre-seeded for this relay, so use the typed-ref fallback and keep the
relay's own `GET /openai/v1/models` as the source of truth. Pinned
behavior (docs.1min.ai/docs/api/openai-compatible): every model is
text-only (including the `vl` ids) — attachments stay path references
and the `vision` tool answers image questions; requests cap at 200
messages / 100,000 characters and a two-minute generation deadline;
every attempt bills, so each chat call makes one POST — no SDK
retries (the one deliberate exception is the content-filter re-ask,
bounded to once per turn) — and `reasoning_effort` rides only the
OpenAI reasoning models (GPT-5/6 and o3 — not the older gpt-4 ids,
which reject it). `gpt-6-astra` cannot serve as the chat model (it
rejects function tools).

The same `onemin` auth record also serves the speech kinds —
`tts: { kind: "onemin" }` and `transcription: { kind: "onemin" }` run
through 1min's feature API (TEXT_TO_SPEECH / SPEECH_TO_TEXT) with
`API-KEY`-header auth instead of Bearer; see [Voice](voice.md).

### Model selection

```json5
model: "zai/glm-5.3-flash", // app default for new conversations
telegram: { model: "zai/glm-5.3-flash", thinking: "high" }, // independent
favorites: ["zai/glm-5.3", "openrouter/anthropic/claude-sonnet-4.5", "onemin/gpt-5.4"],
pickerModels: ["zai/glm-5.3", "onemin/gpt-5.4"], // optional
```

A model is written `provider/model-id`, split at the **first** slash —
model ids themselves contain slashes (`openrouter/anthropic/...`), and
that's fine. The provider name must exist in `providers`, otherwise the bot
fails loudly at startup/validation time instead of guessing.

`favorites` is the quick-switch shortlist the Settings mini app shows you.
`pickerModels` curates what the chat pickers offer at all: absent (the
default) offers every catalog model, a list offers exactly those refs in
order (refs the catalog doesn't know work too), and `[]` hides everything.
Stars float to the top only within that list, so a favorite left out of
`pickerModels` doesn't show in the pickers. `customModels` remembers the
catalog-unknown refs added through the settings card, so hiding one keeps
it listed; only removing it there forgets the ref. Manage all three in
Settings → Models → Chat picker. Removing a service deletes its models from
all three lists. Renaming a service carries every ref along to the new name.
A save is blocked while a model field — the app default, Telegram, topic
titles, vision, image generation or the fallbacks — still names a removed
service.

```json5
modelFallbacks: ["codex/gpt-6.1-terra", "zai/glm-5.3"],
```

`modelFallbacks` is an ordered list goblin tries when a conversation's own
model fails **before doing anything**: a quota wall, an outage, a key that
won't load. It applies to every conversation (app and Telegram). A
compaction inside a turn a fallback serves is summarized by that fallback;
a compaction never walks the list itself. Each turn starts at the conversation's own model
again, so there are no cooldowns to clear. A failure after the model has
answered or a tool has run never switches models mid-turn. The reply says
who served (`via zai/glm-5.3 — codex/gpt-6.1-terra: quota exhausted` in
Telegram, the meta line in the app). Empty (the default) means no
fallback. Edit it under Settings → Models → Fallbacks.
`titleModel` names
a small cheap model used to auto-title new topics; leave it unset and the
conversation's own model writes the title under a tight output cap.

### Thinking

```json5
thinking: "medium",   // off | minimal | low | medium | high | xhigh | max
```

This is *your* vocabulary, not the providers'. Each model honestly maps it
onto what it can actually do — a forced-thinking model clamps `off` up to
its lowest rung rather than pretending thinking is disabled; the mini app
only offers the levels the current model supports. `off` appears only when
the model can really switch reasoning off, and `minimal` only where a
provider expresses it.

### Speech

```json5
// tts: { kind: "edge", voice: "en-US-AriaNeural", rate: "+0%" },
// transcription: { kind: "tinyasr", keywords: ["goblin", "bermudi"] },
```

TTS is on by default with Edge's `en-US-AriaNeural` voice; configure `tts`
to change the voice or rate, set `kind: "openrouter"` for OpenRouter's
cloud speech models (`fish-audio/s2.1-pro-free:free` by default, needs the
`openrouter` auth record), `kind: "logfare"` for Logfare's (Deepgram
Aura, `aura-2-en` by default, needs the `logfare` auth record), or
`kind: "mimo"` for Xiaomi's (`mimo-v2.5-tts` by default, needs the `mimo`
auth record), or `kind: "onemin"` for 1min.AI's (`tts-1` by default,
shares the `onemin` auth record with its chat provider), or set
`tts: ""` to turn it off. It powers
spoken replies (`/voice`, the 🔊 button, the `speak` tool). Transcription
is off when unset; configuring it transcribes incoming voice and video
notes so text-only models can read them, and gives the bot a `transcribe`
tool for other audio files on request. `kind: "tinyasr"` runs locally
(keyless, private — pinned artifacts auto-download once); groq, openai,
openrouter, mistral, elevenlabs, gemini, mimo, logfare, and onemin are
the cloud kinds, each defaulting its model and auth record. TTS needs `ffmpeg` in `PATH`;
tinyasr and mimo transcription need it always (their wav profile is the
decoder), and onemin's `qwen3-asr-flash` too (every note transcodes to
wav — its format table is the one without MP4); other cloud kinds only
over the upload cap. Details in [Voice](voice.md).

### Vision

```json5
// vision: { model: "openrouter/google/gemini-2.5-flash", maxTokens: 2000, mode: "auto" },
```

Off when unset. With a `vision` block, the bot gets a `vision` tool: it
asks the configured vision model targeted questions about image files on
disk — screenshots, downloaded images, frames it extracted with ffmpeg —
and relays the answers. This is the only way the bot can see an image
file's content (images you send in chat are already visible to
vision-capable models); `followUp: true` continues the previous thread
about the same image. The model ref uses the same `providers` map as your
daily driver. `maxTokens` (default 2000) budgets the answer — reasoning
headroom for the model's effective thinking rung rides on top, and an
empty answer (a thinking model spending the whole cap on reasoning)
re-asks once at a budget sized from the reported reasoning spend —
4× when the wire reports nothing — capped at 65_536, before failing.

`mode` decides when the tool is in the set: `"auto"` (default) registers
it only while the chat model can't consume images itself — exactly the
case the tool exists for; `"always"` keeps it for vision-capable models
too, since a file on disk is still invisible to them (tool results carry
text, not image bytes).

### Image generation

```json5
// image: { model: "logfare/flux-2-dev", size: "1024x1024" },
```

Off when unset. With an `image` block, the bot gets a `generate_image`
tool: it POSTs the OpenAI images shape to `{baseUrl}/images/generations`
and delivers each generated file to the chat as a photo (Telegram) —
plus saving it to the attachment store, so the returned path works with
`vision` (inspect the result) and `send_file` (resend it). The `model`
ref uses the same `providers` map as your daily driver, but the provider
must be `openai-compatible` or `responses` — only those carry the
`baseUrl` the call posts to. `size` is the default `"WxH"`; the tool may
override it per call, and `n` caps at 4 images per call. Hand-edit only —
the mini app round-trips the block untouched.

### Web access

```json5
// search: { kind: "brave", auth: "brave" },
// fetch: { kind: "parallel", auth: "parallel" },
```

`search` selects the provider behind the `search` tool — kinds `brave`,
`exa`, `jina`, `tavily`, `firecrawl`, `parallel`, `ddg`. Unset means the
tool is absent. `jina` and `ddg` work keyless (rate-limited, unofficial
for ddg); every other kind names an `auth.jsonl` record.

Either tool also accepts an ordered **list** of entries — a fallback
chain. First entry is primary; transport, HTTP, or auth failures advance
to the next, and so does a search with zero matches: one provider finding
nothing is not proof that nothing exists, so the query goes to the next
entry (and any usage charge of that service). When a fallback serves, the
result says so (`(via ddg — brave: HTTP 402 …)`) and each failed attempt
gets its own log line. Chains are
explicit config — no provider is ever injected you didn't write.

`fetch` selects the extraction provider behind the `fetch` tool — kinds
`local` (default when unset: direct HTTP + readability, no key), `jina`,
`tavily`, `firecrawl`, `parallel`, with the same list rule (`local` may
appear in the chain). A fetch result with almost no text (under 200
chars: a JavaScript shell, or a site that blocks that provider's crawler)
also advances the chain, because the next provider may still get the page.
That is a separate rule from search's zero matches: a thin page is a weak
answer, not an empty one. When no entry gets the page and at least one
came back thin, the tool answers `empty-extraction` with the
browser-skill hint; when every entry failed outright, it fails with each
provider's error. Local `too-large` and `binary` refusals also advance to
later fetch providers; if none succeeds, the all-failed result includes
the local refusal as the most specific reason. With no later entry, the
local refusal is returned unchanged. `parallel`
counts an empty full content as a failure: it never hands back its
excerpts as the page. Search and fetch are chosen independently, so a
search-only key like Brave's free tier pairs with a full-extraction
provider.

### Sandbox

```json5
// sandbox: {
//   image: "docker.io/library/alpine:latest",
//   idleHours: 24,
//   memory: "2g",
//   cpus: 2,
//   pids: 512,
// },
```

Off when unset (`""` clears it, same as `search`). With a `sandbox`
block, the bot gets a `sandbox` tool: one disposable rootless-podman
container per conversation — a place to install things, run fetched
code, and try the destructive path without touching your machine. You
are root inside; nothing is shared with the host (no mounts, no env);
files cross only through the tool's `import`/`export` actions.
Network is off until the `network` action enables it — and when it's
on, the container can reach the internet **and** your LAN/tailnet, so
the safe pattern for untrusted code is enable → download → disable →
run. See [Sandbox](../design/sandbox.md) for the measured wall.

This advanced block has no Settings controls yet; configure it during
bootstrap or recovery, validate it with Doctor, and use an approved restart.
Settings preserves its validated values when saving other settings. `image` must
already be pulled — the bot never pulls (`--pull=never`); a missing
image errors with the exact `podman pull` line to run. Containers are
kept until `reset` or the idle reap: every sandbox call sweeps
sandboxes idle longer than `idleHours` (0 = never reap). A goblin or
host restart never reaps — files inside survive until the next call
restarts the container. `memory`/`cpus`/`pids` are the container's
resource caps; disk is not capped (reaping bounds it).

### Delegation

Off when unset. With a `delegation` block, the bot gets a `delegate`
tool for named coding harnesses on Goblin's private hc core. The operator
must name the harness in the request. The named terminal and core survive
Goblin restarts; inspect a run through hc or the app's Delegations page.
Settings → Delegation edits the harness list; the block is boot-pinned,
so a change applies after an approved restart.

```json5
delegation: {
  harnesses: {
    pi: { kind: "pi" },
    claude: { kind: "claude", args: ["--dangerously-skip-permissions"], askFirst: true },
  },
},
```

Each harness is a supported harness `kind` plus native CLI `args` — the model
goes in `args` when the agent needs one; goblin never invents either.
OpenCode's TUI has no model flag: write `--model <provider/model>` in its
`args` anyway, and goblin passes it to OpenCode through the run's config.
Don't use `opencode mini`, which can't report status to goblin.
`askFirst: true` on a harness makes goblin ask you before each use — the
delegate tool carries it as a prompt rule, editable in Settings → Delegation.
The old T3 shape
(`provider`/`model`/`options`) and any `machines` block are rejected at
boot with a message naming this shape.

### Desktops

Off when unset. A `desktops` block enables the desktop pool: the
`desktop` tool (allocate, claim, screenshot, file import/export,
network toggle) for goblin's own turns, and the `computer` agent type —
a child conversation that drives a named desktop through `inspect`,
`act`, `launch`, `screenshot` and `ask_operator` (design/agents.md →
Computer use). The block is boot-pinned, so a change applies after an
approved restart. Hand-edited only — Settings does not expose it.

```json5
desktops: {
  image: "localhost/goblin-desktop:2",
  max: 3, idleHours: 24, memory: "3g", cpus: 2, pids: 1024,
},
```

The desktop image must already be built on this machine; goblin never
pulls it (docs/operations.md → Desktop image).

### Hands

Off when unset. A `hands` block lets Goblin work on other computers through
a [hand](../GLOSSARY.md), a small program installed there. The block is
boot-pinned, so a change applies after an approved restart. Hand-edited only.

```json5
hands: { port: 8790, publicUrl: "https://hands.example.com" },
```

- `port` is a listener on this machine only (127.0.0.1). It is separate from
  the app's port.
- `publicUrl` is the address the other computers dial. A tunnel or proxy must
  send it to `port`, with WebSocket support. **Never point it at the app's
  port.**

To add a Windows computer:

1. In the app, open Settings → Computers and choose Add a computer.
2. On that computer, open PowerShell (not as administrator) and paste the
   line. It works once, for ten minutes.
3. The page says when the computer is connected.

The program lives in `%LOCALAPPDATA%\GoblinHand` and starts when you sign in.
Its log is `hand.log` in that folder. To uninstall, run `uninstall.ps1` from
the same folder, then choose Remove in Settings → Computers.

### Retired: `subagents`

The `subagents` config block is gone — native `agent` children replaced
it (issue #609). A config that still carries `subagents` (top level or
under `parked`) fails boot with a loud error naming the replacement:
the `agent` tool and its agent types, the `computer` type for desktops.
Delete the block; the desktop pool moved to the top-level `desktops`
block above.

### Telegram

```json5
operators: [123456789],
allowedUsers: [],
// telegram: { apiRoot: "http://127.0.0.1:8081" },
// publicUrl: "https://goblin.your-tailnet.ts.net",
http: { port: 8787 },
```

- `telegram.enabled` — default `true`. `false` makes Telegram optional:
  boot needs no `telegram` auth record, constructs no bot, starts no
  polling, and answers the Telegram Mini-App door with `503`; `/app` and
  `/api/app/*` stay live. Telegram-targeted wakes, notices, mail drafts,
  and interrupted-turn notices report the channel as unavailable instead
  of running without a delivery door. Boot-pinned: a Settings save writes
  the switch and the restart hint applies it.
- `operators` — your Telegram user id(s): you, plus any of your own
  accounts. Full personal agent on every surface, app doors included.
  DM `@userinfobot` to find yours. At least one is required while
  Telegram is enabled; the list may be empty only when `telegram.enabled`
  is `false`. Checked on every message, so mini-app edits take effect
  immediately. Leaving the shipped `123456789` placeholder warns at boot
  and in `bun run doctor` (`config.operators`); a refused DM answer names
  the sender's own id, so a wrong entry shows itself in the chat.
- `allowedUsers` — people you name. Sandboxed: a guest persona with
  search-only tools, no memory, no app. Their DM starts a fresh chat after
  a quiet gap, like yours; in groups they @mention you. Everyone else gets one refusal line, once
  per chat, and nothing else.
- `telegram.apiRoot` — leave unset for Telegram's cloud API. Point it at a
  self-hosted `telegram-bot-api` in `--local` mode for large files (uploads
  up to 2 GB, files read straight off disk). Needs an `api_id`/`api_hash`
  app registration on the server side. The Telegram client reads this at
  startup: a change saved from Settings is written at once but applies on
  the next restart (the status card lists it under "Restart applies").
- `telegram.richReplies` — default `true`. Rich replies in your DM: a
  normal message is edited in place as the answer streams, then one
  formatted markdown message lands and the live message is deleted.
  `false` restores plain-text delivery (chunked messages edited in
  place). Groups, topics and guests always use the plain path. Editable
  in Settings → Telegram; applies to new turns.
- `telegram.showReasoning` — default `false`. With rich replies on, the
  model's thinking streams into its own live `💭` message (the last
  3500 characters) and lands as a collapsed "Thinking" block above the
  answer. DMs only; guests never see it regardless of the flag. Same
  edit path as `richReplies`.
- `publicUrl` — the external HTTPS address of the web surfaces (the mini
  app and the app channel both hang off it — e.g. via `tailscale serve`,
  `tailscale funnel`, or any reverse proxy pointing at
  `http://127.0.0.1:<port>`). The bot itself only listens on localhost;
  this URL is what Telegram clients and the app load. Unset = no Settings
  menu button, and the app client is unreachable off-loopback.
- `http.port` — the localhost port (default `8787`).
- `appToken` — names the `auth.jsonl` record holding the bearer token
  `/api/app/*` demands (the app prompts for the token value once, then
  stores it on the device). Unset = trust mode: every `/api/app/*` request
  passes unauthenticated — fine when the only door is tailnet, **wrong**
  when `publicUrl` is a funnel address. Boot-pinned: changes need an approved
  restart.
- `logLevel` — `debug` | `info` | `warn` | `error` (default `info`).

### Blocks documented elsewhere

| Block | What it turns on | Where |
|---|---|---|
| `memory` | long-term memory | [Memory](memory.md) |
| `mail`, `mailbox` | Gmail, and Goblin's own mailbox | [Mail](../design/mail.md) |
| `reviewer`, `curator` | skill proposals, and the usage clock | [Skills](skills.md) |
| `system1` | the small gate model | [System One](../design/system1.md) |
| `guest` | replies in other people's Telegram chats | [Telegram](../design/telegram.md) |
| `scripting` | the `script` tool | [Tools](../design/tools.md) |
| `agents` | how many child agents run at once | [Agents](../design/agents.md) |
| `commands` | the `goblin` command inside `bash` | [Goblin CLI](../design/decisions/goblin-cli.md) |
| `ruleOfTwo` | `{ enforce: false }` turns the approval gate off | [Rule of Two](../design/decisions/rule-of-two.md#off-switch-1172-operator-2026-12-19) |
| `cachePruning` | replacing old tool results | [Operations](operations.md) |
| `taskSecretVaultShareId` | where requested keys are saved | [Setup](setup.md) |

## `auth.jsonl`

One JSON object per line, with no group/world permissions. For a new home,
create the file restrictively **before adding credentials**:

```sh
(umask 077; touch ~/goblin/auth.jsonl)
chmod 600 ~/goblin/auth.jsonl
```

Use your chosen `GOBLIN_HOME` path if different. Edit privately; never put
credentials in environment variables, shell arguments or `goblin.json5`.
The following values are placeholders:

```json
{"name": "telegram", "value": "123456:ABC-your-bot-token"}
{"name": "zai", "value": "literal-key-works-too"}
{"name": "openrouter", "value": "!pass-keys get goblin-dev OPENROUTER_API_KEY"}
```

- `telegram` (the bot token) is required while `telegram.enabled` is
  true (the default), plus one record per configured provider `auth`
  name. Codex uses its own OAuth file instead.
  Include configured optional auth references too: transcription, search/fetch,
  memory, mail, reviewer/System One and `appToken`, as applicable. A reference's
  presence does not prove the credential or remote model works.
- The `pass-keys` example requires a configured, ID-addressed `goblin-dev`
  profile, a viewer grant to its dedicated `goblin-dev` agent, and an
  encrypted local snapshot in Secret Service/KWallet. The bootstrap PAT
  is stored in the OS store under `goblin-dev`, not `pass-cli.env`.
  `get PROFILE NAME` reads only that snapshot: no login, sync, or
  Pass/network fallback. Missing snapshots/keys and locked/unavailable
  wallets fail loud. Direct `pass-cli` commands are refused at install:
  they would run as the owner, not the scoped agent. See
  [Proton Pass](../design/auth.md#proton-pass-2026-09-26).
- `pass-keys warm PROFILE` is explicit background sync and always
  refreshes from Pass; `goblin-keys.service`/`.timer` maintain snapshots
  without holding up foreground startup. Failed sync keeps the last-good
  snapshot usable. `pass-keys status PROFILE` reports age and local
  availability without printing values; age does not expire a snapshot.
  A persistent wallet preserves it across reboot if unlocked — wallet
  auto-unlock is not assumed. `scripts/mcp` keeps `pass-keys run
  goblin-mcp-dev -- …`, locally injecting its separate snapshot into the
  child environment and directly execing, without a network fallback.
- A value starting with `!` is executed as a shell command when the secret
  is needed, and its output (trimmed) is the secret. Resolution is lazy —
  the command runs on first use, not at boot — with a 15-second timeout.
  A successful value is cached for the process lifetime; a failure is
  retried on the next use and surfaces as a configuration error, never a
  silent blank. The auth file itself is loaded at boot: editing command
  refs or rotating a resolved key requires an approved Goblin restart,
  even after a successful snapshot sync. See
  [Operations](operations.md#key-snapshots).
- Resolved auth values are not injected into Goblin's shell environment or
  model context. MCP's explicit scoped wrapper is a separate boundary: keys
  enter only its child environment. Credential-command error output is kept
  out of error messages.

**Parser safety:** shared source fixes for malformed CONFIG/AUTH input now emit
safe locations/categories without original input fragments. This does not
update a running older installation or sanitize old logs. Do not share raw
parser exceptions/logs or use an older-code auth checker with real secrets
as a workaround. New diagnostics must
report only safe metadata (location/category/reference presence), never values,
commands or original parser messages. They do not resolve arbitrary auth
commands, provision credentials, warm snapshots or unlock wallets. See
[Setup](setup.md#install) for the installation phase order.

## Per-topic settings

Voice mode and memory inclusion are the per-topic settings, toggled from
chat (`/voice`, `/memory on`·`off`). Both land without interrupting and
apply to the next reply: a reply already in progress finishes in the mode
it started in, so it never comes from a half-applied setting; after
`/memory off` its retention is refused at the gate. `/model` and `/think` remain
retired: Telegram model/thinking are shared channel settings, while each
app conversation remembers its own.
Model/thinking changes take effect on the next turn without interruption.
