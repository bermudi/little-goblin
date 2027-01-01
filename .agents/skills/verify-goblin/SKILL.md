---
name: verify-goblin
description: Run this checkout of goblin on a throwaway instance and drive the real app to prove a change works, or give the operator a link to try it. Use before opening a PR, when reproducing an app bug, or when anyone needs to try a branch. Covers the web app. Never touches the real home, the service or Telegram.
---

# verify-goblin

Prove a change by using the real app, the way the operator would.

## Launch

From the root of the checkout you changed:

```sh
bun run try <name>      # defaults to "default"
```

It installs dependencies and builds the app if needed, boots goblin, waits until the client and API both answer, and prints the URL on stdout. A cold start takes a few seconds. If your tool runner kills the process group when the command returns (the instance dies right after boot), launch it as `setsid bun run try <name>`. Names are lowercase letters, digits and dashes. Use your branch or issue as the name.

An existing instance is reused only when its recorded checkout path, commit,
and clean/dirty state match the current checkout, **and** the mode flags in your
shell (`GOBLIN_VERIFY_MAIL`, `GOBLIN_VERIFY_MAILBOX`, `GOBLIN_TRY_TASK_SECRETS`,
`GOBLIN_TRY_DESKTOPS`, `GOBLIN_TRY_MODEL`, `GOBLIN_TRY_MAILBOX`) match the ones it
started with. Otherwise `try` stops that instance and starts a new one **on an
empty home: its chats, notes and data are gone**. The command prints which flag
or checkout change caused it. To get the same instance back with its data, run
`bun run try restart <name>` (it uses the flags saved in the instance, not your
shell's) or read the URL with `bun run try url <name>`. Starts with the same name
are serialized; a lock held by a dead process is recovered. The command reports
whether it reused, restarted, or waited for the instance.

Each instance gets:

- Its own `GOBLIN_HOME` and `HOME` under `/tmp/goblin-verify/<name>`, created empty.
- A free loopback port.
- A scripted fake model that replies `verify-reply: <last user message>`. A marker in the message makes it do more, with the real tools: `[agent <task>]` starts a subagent, `[delegate <harness> <cwd> <task>]` a delegation, `[post <text>]` a post, `[post-titled <title>|<text>]` a post with a title, `[ask <question>|<option>|<option>]` opens a question (omit options for a free-text answer), `[ask-close <id>]` closes a question, `[slow]` a 16 s reply, `[hold]` keeps a turn busy until Stop, `[quota]` refuses with a used-up quota that returns in 3 hours, `[quota <model-id>]` refuses only a request whose body's `model` is that id and replies normally to other models, and `[tool <name> <json>]` calls any tool with those exact arguments and replies with its result, cut at 2000 characters. `[handover <bot>|<body>]` sends the body to the named bot. The body can contain complete `[tool <name> <json>]` markers for the receiving bot to run; each one is read whole, so brackets in its JSON do not close the handover. Anywhere else in the body, the first `]` closes it. Read `scripts/fake-model.ts` for all of them before you say that something cannot be driven.
- Its seeded prompt inputs (`SOUL.md`, `AGENTS.md`, `USER.md`, workspace skills) are trusted at creation. Editing one or adding a skill makes that input untrusted; trust the new version under Settings → Prompt review. An untrusted input marks a new chat, and actions such as spawning a computer child are refused there.
- A minimal environment. The checkout's `.env` is not loaded.
- Telegram, TTS, memory, delegation and mail off.

Several instances can run side by side. It does still fetch public model catalogs at boot.

A real model turn needs a real key. Add it under Settings → Accounts & keys in the throwaway instance. Only the operator does this, and only if the change depends on it. Never copy keys or `auth.jsonl` from the real home.

## Mailbox checks

Use `GOBLIN_VERIFY_MAIL=1 bun run try <name>` to draft, approve and send a Gmail
message, and to wake a program on new mail, with no real account. Gmail sends go
to a loopback server and Gmail reads go to a fake `gws` placed first on the
instance's `PATH`. See [features/mail.md](features/mail.md).

Use `GOBLIN_VERIFY_MAILBOX=1 bun run try <name>` for the
[loopback IMAP and SMTP fixture](features/mail.md#goblins-own-address).
Without a fixture or operator configuration, mail is off. The fixture
needs no real mail host or session bus.

Only for an operator-approved live check of Goblin's dedicated mailbox:

```sh
GOBLIN_TRY_MAILBOX=1 bun run try <name>
```

This opt-in passes the session bus addresses and copies only the `pass-keys`
profile metadata into the throwaway `HOME`. It does not configure a mailbox,
copy credentials, or contact the mail host by itself. The operator adds the
dedicated mailbox settings to the throwaway `goblin.json5` and the
`!pass-keys get goblin-dev GOBLIN_MAILBOX_PASSWORD` command reference to the
throwaway `auth.jsonl`, then runs `bun run try restart <name>`. Never copy the
real `auth.jsonl` or a password. Restart keeps the opt-in for that instance;
`bun run try down <name>` ends the check. Do not combine the opt-in with the
mail fixtures.

## Real state

To reproduce what the operator saw, start on a copy of the real database:

```sh
bun run try <name> --real app/c/<conversation-id>   # prints that conversation's URL
bun run try <name> --real                           # whole copy, app root
```

The real `~/goblin/state/goblin.sqlite` is opened read-only and copied (`VACUUM INTO`). The copy is then scrubbed so it can't reach anyone: push subscriptions, queued mail and memory writes are deleted, programs are disabled. The seeded config still applies: fake model, no keys, Telegram, mail and memory off. `GOBLIN_REAL_HOME` points it at another home.

The copy is private data. Keep its screenshots out of public issues and commits, and `down` the instance when done.

## Doctor

```sh
bun run try status <name>
```

Read-only. It checks both processes are ours, the home isn't the real one, the checkout path, commit and clean/dirty state still match, and the app and API answer. Run it first whenever something looks off. A checkout mismatch means the instance is stale; the next `try <name>` automatically restarts it. `bun run try url <name>` is the read-only way to print just the URL (see [Drive](#drive)).

```sh
bun run try restart <name> [--kill]
```

Stops goblin and starts it again on the same home and data; the fake model keeps running. It runs the current checkout's code, so it also tests an upgrade. `--kill` sends SIGKILL instead, to test crash recovery. The old logs stay as `goblin.stdout.<n>` and `goblin.stderr.<n>` in the home. It needs the instance's fake model to be alive: after `try down` or a dead fake model, start fresh with `bun run try <name>`.

## Drive

Use `agent-browser` with a session named after the instance. It's headless and has its own profile. See the `agent-browser` skill for the full command list.

Get the URL with the read-only `url` subcommand, never by re-running
plain `bun run try <name>`: that re-evaluates the mode flags
(`GOBLIN_TRY_DESKTOPS=1`, `GOBLIN_TRY_TASK_SECRETS=1`, …), and a plain
re-run against an instance started with them silently replaces it with
a fresh default-mode home. `try url` only reads the recorded state and
never recreates or restarts anything.

```sh
URL=$(bun run --silent try url <name>)
export AGENT_BROWSER_ARGS=--mute-audio      # a headless browser still plays through the operator's speakers
ab() { agent-browser --session "verify-<name>" "$@"; }
HOME_DIR=/tmp/goblin-verify/<name>
ab set viewport 1280 800
ab open "$URL"                             # Little Goblin's main chat
ab click 'button[aria-label="New side chat"]'   # an ordinary chat
ab fill '[aria-label="Message draft"]' 'hello'
ab click 'button[aria-label="Send"]'
ab wait --text 'verify-reply: hello'
```

Always start the browser muted. The flag counts only at launch, so close an open session first. On 2026-12-25 a check of the player bar talked out loud in the operator's room.

Use `aria-label`s and accessible names, not coordinates. `ab snapshot -i` lists what's on the page. Dialogs put a veil over the app, so close them before clicking anything behind them.

[features/README.md](features/README.md) lists how to reach and drive each feature.
The [Rolling chat journey](features/rolling.md) shows how to continue a roll
or start a new subject with `[new topic]`. Computer children on an isolated
desktop are in [features/desktops.md](features/desktops.md).

The database is at `/tmp/goblin-verify/<name>/state/goblin.sqlite`. Open it with `sqlite3 -readonly`. Logs are `state/goblin.log` and `goblin.stderr` in the same home, and `fake-model.log` lists every request line the model got.

### What the model received

`/tmp/goblin-verify/<name>/model-requests.jsonl` keeps one line per chat
request: `{"at", "path", "body"}`. `body` is the full request: `messages`
(system prompt, history, tool results), `tools`, and settings. It has
throwaway data only. It does not record the reply. Examples:

```sh
R=/tmp/goblin-verify/<name>/model-requests.jsonl
wc -l < "$R"                                        # requests so far
tail -n 1 "$R" | jq -r '.body.messages[] | "\(.role): \(.content|tostring|.[0:200])"'
tail -n 1 "$R" | jq -r '[.body.tools[]?.function.name]|join(" ")'   # tools it saw
jq -r 'select(.body.messages|tostring|contains("needle")) | .at' "$R"   # which requests had the text
```

The file survives `try restart`. A fresh `try <name>` starts it empty.

## Evidence

Save everything in `~/.cache/goblin-verify/evidence/<name>/`:

```sh
E=~/.cache/goblin-verify/evidence/<name>
ab record start "$E/feature.webm"   # before the first action
ab screenshot "$E/feature.png"      # at the resulting state
ab record stop
```

What counts:

- The real user path, not internal setters or direct API calls that skip the UI being changed.
- The action and the resulting state, not only the final screen.
- Side effects next to what's visible: the row in the database, the file written, the log line.
- The fake model only stands in for the provider. If a change depends on real model behaviour, say the fake can't prove it, and test it with a model from the repo AGENTS.md → Tests.
- Say what you didn't check.

For a backend change with no UI, drive the HTTP route the app uses and capture the response plus the side effect.

## Handing it to the operator

The PR says what you ran and what happened, with the evidence. To offer a way to try it, either leave the instance running and give the URL plus `bun run try down <name>`, or give one command:

```sh
bun run try <name>
```

The operator can open the URL directly in a browser on this machine. Tell them what to click first.

Before you send a URL, put in the data the feature needs (projects, chats, notes) and screenshot that exact URL. `try <name>` after a new commit starts with an empty home, so add the data again after it; `try restart <name>` keeps the home and the data. A URL to an empty app is not a way to try it (2026-11-22).

## Cleanup

```sh
agent-browser --session "verify-<name>" close
bun run try down <name>
bun run try list        # nothing of yours should still say "running"
```

`down` stops only the processes it started and moves the instance's scratch home to the trash. Evidence stays. Clean up after failed runs too, unless you're leaving the instance for the operator. A desktop container and a verify image you built are not removed by `down`; remove them as [features/desktops.md](features/desktops.md#cleanup) says.

If `try` reports stale state, `down` clears it. If boot fails, the error shows the scratch path and stderr.

## Maintaining this

When you change something on a mapped path, update its feature file in the same PR. If a journey can't pass because the seed lacks something, record that under Gotchas. Never weaken a journey to make it pass.
