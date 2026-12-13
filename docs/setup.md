# Setup

Getting a fresh checkout to serving `/app/` and, when `telegram.enabled` is
true, answering messages on Telegram.
There is no setup wizard: two operator-created files plus a non-interactive
installer. Provisioning credentials and optional services is your responsibility.

**Integration status:** this is the approved first-delivery onboarding contract,
not a claim that production has been updated. Shared diagnostics, safe parser
errors, threshold-independent startup logging and launcher bootstrap are
integrated on the feature branch. Source-work approval
is not approval to install units, publish a live client, restart, or deploy.

## What you need

- Linux with a working **systemd user manager/user bus**, and permission to
  enable linger so user services keep running after logout and start at boot.
  Linger does not unlock a credential wallet.
- Bash and GNU core utilities, plus writable checkout, Goblin home and user
  unit directory. Dependencies and the client build write into the checkout;
  state and workspace writes need space and inodes in the home.
- [Bun](https://bun.sh) in the **target service PATH**, not only your interactive
  shell. The declared minimum is 1.1; it is not a certified compatibility floor.
  The currently installed development version is 1.4.2.
- Online access for `bun install --frozen-lockfile` and the client build's
  dependencies, plus runtime access to Telegram (when enabled) and your chosen
  providers.
- A Telegram bot token from [@BotFather](https://t.me/BotFather) (`/newbot`),
  and your user id from [@userinfobot](https://t.me/userinfobot), unless the
  copy sets `telegram.enabled: false` for an app-only install.
- At least one model provider credential, or an explicit `codex login` for
  the Codex provider. Onboarding does not select a provider or model for you.
- A free loopback HTTP port (default `8787`), or `http.port: 0` to allocate
  one at boot. Acceptance gets the actual port from the same invocation's
  safe `goblin up` event; a missing or contradictory port cannot pass.
  Remote HTTPS exposure is a
  separate operator action, not something the installer provisions.
- Absolute home/checkout/tool paths without spaces or shell/systemd
  metacharacters. Fresh setup rejects unsupported paths rather than writing
  a misquoted unit. The target PATH includes the selected Bun directory,
  `~/bin`, `~/.local/bin`, `/usr/local/{sbin,bin}`, and `/usr/bin`.

### Optional capability dependencies

A seeded skill is not proof its executable, login, or service is ready.
Complete provisioning for the capabilities you configure **before preflight**;
leave unused capabilities disabled rather than silently installing everything.
Diagnostics do not install, provision, warm, unlock, download artifacts, or
launch work to make a finding pass.
Configured synthetic embedding probes may load/cache the configured model;
they do not retain facts in a memory bank.

| Capability | Operator prerequisites / readiness boundary |
| --- | --- |
| TTS / ASR | TTS is enabled by default; install `ffmpeg` in service PATH, or explicitly set `tts: ""`. Without ffmpeg, boot disables TTS with a warning. ASR is absent unless `transcription` is configured. Whistle always needs ffmpeg and a supported platform; its pinned engine/weights download on first use with network/cache access, not during diagnosis. Keep-profile cloud ASR needs its configured auth and `ffprobe` on every file; `ffmpeg` is needed when a file must be segmented. See [Voice](voice.md). |
| Pass command refs | `pass-keys` (and its sync dependencies), scoped agent/grants, profiles, explicit initial sync and an available unlocked persistent Secret Service/KWallet. Service PATH must find the commands. See the snapshot steps below. |
| MCP | Frozen dependencies supply Goblin's pinned mcporter; configure its own `mcporter.json` with `imports: []` and placeholders only. Provision `goblin-mcp-dev` and any server executables/OAuth separately. A seed with no servers is intentionally empty. |
| Browser | Install `agent-browser` and Chromium separately; the browser skill alone does not install them. |
| Gmail / Workspace | Install `gws`, perform its scoped login, and provision configured send/[System One](../design/system1.md) auth refs. See [Mail design](../design/mail.md). |
| Goblin's own mailbox | Set the `mailbox` block and provision its local key reference. See [Dedicated mailbox](#dedicated-mailbox). |
| Delegation | Install T3 Code (`t3`) and the configured harness providers on this machine, with their own logins. Diagnostics do not start threads or launch agents. |
| Long-term memory | Hindsight is a separate service, not Goblin's SQLite store. Choose an existing endpoint or follow the separately approved [memory setup](memory.md). A local stack needs rootless Podman/user units and subuid/subgid; local embeddings additionally need configured Ollama/model/relay access. No automatic memory deployment or embedding-model change. |
| Remote app / Settings access | Configure a reverse proxy or tailnet HTTPS door and `publicUrl`. Loopback acceptance does not verify the public route. Public exposure requires app bearer auth (`appToken`); trust mode is only appropriate for a trusted private door. |

### Dedicated mailbox

Use an account created for Goblin, not a personal account and not the
Gmail credential. Set `mailbox.address` to the From address and
`mailbox.login` to the mailbox username. Set the host, port and encryption
for `mailbox.imap` and `mailbox.smtp` from your mail host's instructions.
Use `"tls"` for a port that starts encrypted, or `"starttls"` for a port
that upgrades before login. Servers must present a trusted certificate.
See `goblin.json5.example` for the config shape.

The operator creates the password item, grants it to the dedicated
agent and warms the [local key snapshot](operations.md#key-snapshots).
Set `mailbox.passwordAuth` to a name in `auth.jsonl`; that record must
have the form `!pass-keys get <profile> <key>`. Never put the password in
`goblin.json5`, the shell environment, chat, or a literal `auth.jsonl`
value. The live host and its credentials require their own setup and check.

In the app, ask Goblin to search, read, or watch its own inbox, or draft a
message from its address. Check the From address and the message on the
approval card, then tap **Send**. Existing Gmail stays separate.

## The two files

The home defaults to `~/goblin`; override it with `GOBLIN_HOME`. These commands
are for a **new** home, not a way to overwrite an existing installation.

**1. `goblin.json5`** — settings, never credentials:

```sh
mkdir -p ~/goblin
cp goblin.json5.example ~/goblin/goblin.json5
```

Edit the copy:

- `operators`: your user id while Telegram is enabled (`telegram.enabled`
  defaults to `true`). Unauthorized users cannot operate your bot; anyone you
  name in `allowedUsers` gets a sandboxed guest lane, and everyone else is
  refused. `operators: []` is valid only with `telegram.enabled: false` for an
  app-only install.
- `providers`: the registry has **four** kinds, including `responses`; see
  [Configuration](configuration.md#providers).
- Root `model`/`thinking`: app defaults for **new** standalone conversations,
  the first Rolling chat roll, and a bot's first main conversation; later
  rolls and later bot main conversations keep the previous pair.
- `telegram.model`/`telegram.thinking`: the independent shared Telegram
  selection. The shipped example sets these explicitly; editing only root
  `model` does **not** change which model answers Telegram.
- Remove unused provider entries and adjust references/favorites accordingly;
  provision all auth names you retain, including configured optional features.

**2. `auth.jsonl`** — one JSON object per line. Create it restrictively
**before entering any values**, rather than writing secrets then fixing mode:

```sh
(umask 077; touch ~/goblin/auth.jsonl)
chmod 600 ~/goblin/auth.jsonl
```

Then edit privately; these are placeholders, not real credentials:

```json
{"name": "telegram", "value": "123456:ABC-your-bot-token"}
{"name": "zai", "value": "replace-with-your-provider-key"}
```

`telegram` is required while `telegram.enabled` is true (the default); an
app-only install with `telegram.enabled: false` omits it. Add a record for
every configured provider `auth`
(except Codex, which uses its own OAuth file) and optional auth reference.
Never put credentials in environment variables, command-line arguments,
`goblin.json5`, workspace files or shared logs. MCP's scoped wrapper injects
keys only into its child environment; it does not populate Goblin's environment.

A value starting with `!` is a credential command. For Proton Pass use
`!pass-keys get goblin-dev ZAI_API_KEY` after explicit provisioning. `get`
reads only the encrypted local snapshot; there is no network fallback.
Direct `pass-cli` auth commands are refused because they could use the
owner's unscoped session. The example file's legacy `!pass show ...` comment
is a password-store command, not the scoped Pass snapshot mechanism; use
this runbook's `pass-keys` form instead. See
[Proton Pass](../design/auth.md#proton-pass-2026-09-26).

**Parser safety:** shared CONFIG/AUTH source fixes now construct safe locations
and categories rather than exposing input fragments. Older deployed code and
old logs may still contain fragments; source integration does not update prod.
Do not share raw parser errors/logs or use an old checker with real credentials
as a diagnostic shortcut. New diagnostics never resolve arbitrary commands.

### Initialize Pass snapshots (operator action)

For Pass refs, first provision the dedicated `goblin-dev` agent, narrow
item grants, ID-addressed profiles and OS-store bootstrap PAT named
`goblin-dev` (not `~/goblin/pass-cli.env`). Then explicitly sync:

```sh
pass-keys warm goblin-dev
pass-keys warm goblin-mcp-dev
pass-keys status goblin-dev
pass-keys status goblin-mcp-dev
```

The MCP profile shares the agent/bootstrap but has its own snapshot;
initialize it even when its refs map is empty if using the shipped warmer/MCP
path. `warm` always refreshes from Pass. `status` shows metadata, not values.
The installed warmer warms the profiles your auth records reference (the
installer renders one warm line per profile) plus the MCP lane's profile;
`goblin-keys.service`/`.timer` maintain snapshots at boot and
twice daily; Goblin does not wait for remote warm. A failed sync preserves
last-good snapshots; age is information, not expiry.

Missing snapshots/keys or a locked/unavailable wallet fail loud. Persistent
snapshots survive reboot only with an available, unlocked wallet. Linger is
not wallet unlock, and PAM auto-unlock is unverified. Bootstrap/profile/auth
migration for an existing installation is a separate operator action. Auth
edits or resolved-key rotation need an approved restart; see
[Operations](operations.md#key-snapshots).

### Enable API key requests in the app (operator action)

**1. Grant access as the vault owner.** In your Proton Pass owner shell,
run the command below. Use `Goblin` only if it is the unique name of your
dedicated vault. The grant applies to every item in that vault, so do not
use your personal vault. If vault names collide, replace `--vault-name Goblin`
with `--share-id=OWNER_SHARE_ID` for the grant only. Leave other grants unchanged.

```sh
pass-cli agent access grant goblin-dev --vault-name Goblin --role editor
```

**2. Set up the task session as the Linux user who runs Goblin.** Do not use
`sudo`. Use the service's `HOME`, `pass-cli` on its `PATH` (the `~/bin`
wrapper on g7), and the unlocked Secret Service wallet with the
`goblin-dev` bootstrap record from
[Initialize Pass snapshots](#initialize-pass-snapshots-operator-action).
If the wallet record is missing, have its owner provision it first.
`pass-keys login` uses the record; it does not create it.

Run the following Bash blocks in the same shell. For the first real-vault
check, create a separate test home. Stop if `mktemp` fails.

```bash
if GOBLIN_HOME="$(mktemp -d /tmp/goblin-pass-check.XXXXXXXX)"; then
  export GOBLIN_HOME
  export PATH="$HOME/bin:$HOME/.local/bin:$PATH"
fi
```

Use a build of `pass-keys` that lists `login <profile>` in `pass-keys --help`.
`warm` with empty `refs` skips login. Goblin renews its session with the
`pass-keys` on the service's `PATH`, so that installed copy must list
`login` before you deploy. To try the login on this test home first, if your
installed copy lacks `login` and your local `~/build/pass-keys` checkout
contains commit `0beadb6` (the `login` implementation), you can build a
separate binary without replacing the installed one. Renewal stays broken
until the installed copy has `login`:

```bash
build_dir=$(mktemp -d)
(
  set -euo pipefail
  git -C "$HOME/build/pass-keys" archive 0beadb6 | tar -x -C "$build_dir"
  cd "$build_dir"
  go build -o "$build_dir/pass-keys-login" ./cmd/pass-keys
) && export PASS_KEYS_LOGIN="$build_dir/pass-keys-login"
```

The profile has no keys: it exists only so Goblin can renew the task
session that the key form and the pass-cli skill share. Add it
inside the existing `"profiles"` object in your pass-keys config (`$PASS_KEYS_CONFIG` if set, otherwise
`${XDG_CONFIG_HOME:-$HOME/.config}/pass-keys/config.json`). Leave `$GOBLIN_HOME`
literal in the JSON: `pass-keys` expands it from the shell.

```jsonc
"goblin-task": {
  "patKey": "goblin-dev",
  "agent": "goblin-dev",
  "sessionDir": "$GOBLIN_HOME/state/pass-cli-task",
  "refs": {}
}
```

```bash
(
  set +x
  set -euo pipefail
  umask 077
  : "${GOBLIN_HOME:?Set GOBLIN_HOME to the instance you intend to provision}"
  state="$GOBLIN_HOME/state"
  for dir in "$state/pass-cli-task"; do
    if [[ -L "$dir" || "$(realpath -m -- "$dir")" != "$dir" ]]; then
      printf 'Use a canonical home path and a real session directory: %s\n' "$dir" >&2
      exit 1
    fi
    mkdir -p -- "$dir"
    [[ -d "$dir" && -O "$dir" ]] || {
      printf 'Session must be a directory owned by the service user: %s\n' "$dir" >&2
      exit 1
    }
    chmod 0700 -- "$dir"
    stat -c '%U %a %n' -- "$dir"
  done
  "${PASS_KEYS_LOGIN:-pass-keys}" login goblin-task
)
```

The directory must show the service user and mode `700`. The pass-cli skill
and the key form share `pass-cli-task`. `pass-keys login` takes the
bootstrap token from the wallet and passes it only to the login subprocess.
It writes neither a plaintext token file nor a key snapshot. Do not copy
the owner session, use an owner token, or pass a token on the command line.
Goblin renews the session itself with `pass-keys login goblin-task` when it is
missing or has ended. If that fails, the key form says so; run the same command with
the same service-user environment and `GOBLIN_HOME` to see the error.

Already set up the key-form session? Log it out, trash its folder and
delete the `goblin-key-form` entry from the pass-keys config:

```bash
PROTON_PASS_SESSION_DIR="$GOBLIN_HOME/state/pass-cli-key-form" pass-cli logout --force
trash "$GOBLIN_HOME/state/pass-cli-key-form"
```

**3. Find the Share ID as `goblin-dev`.** Run as the service user.
This checks the session identity and prints only the matching vault's
Share ID. Replace `Goblin` in the `jq` command
with your vault's name if different. If no vault matches, check the name
and grant; if the grant is new, try with a freshly logged-in agent session.
Stop if more than one vault matches.

```bash
(
  set +x
  set -euo pipefail
  for name in "${!PROTON_PASS_@}"; do unset "$name"; done
  state="${GOBLIN_HOME:?Set GOBLIN_HOME to the instance you intend to check}/state"
  for dir in "$state/pass-cli-task"; do
    [[ -d "$dir" && ! -L "$dir" && -O "$dir" && "$(stat -c %a -- "$dir")" == 700 ]]
    [[ "$(realpath -e -- "$dir")" == "$dir" ]]
    export PROTON_PASS_SESSION_DIR="$dir"
    pass-cli info --output json |
      jq -e '.personal_access_token_name == "[Agent] goblin-dev"' >/dev/null
  done
  PROTON_PASS_AGENT_REASON="Find the dedicated Goblin vault for the private API key form" \
    pass-cli vault list --output json |
    jq -er --arg vault Goblin '
      [.vaults[] | select(.name == $vault) | .share_id]
      | if length == 1 and (.[0] | test("^[A-Za-z0-9_-]{16,256}$"))
        then .[0] else error("Expected one matching Goblin vault with a valid Share ID") end'
)
```

Do not use the vault name, `vault_id`, or the owner's Share ID. From the
Goblin checkout, create the test home's two files:

```bash
(
  set -euC
  : "${GOBLIN_HOME:?Set GOBLIN_HOME to the test home}"
  umask 077
  cat goblin.json5.example > "$GOBLIN_HOME/goblin.json5"
  : > "$GOBLIN_HOME/auth.jsonl"
)
```

Edit those files as in [The two files](#the-two-files), but use only an
approved model and its auth. Put the Share ID at the top level of
`goblin.json5`:

```json5
taskSecretVaultShareId: "PASTE_AGENT_SHARE_ID_HERE",
```

Set `telegram.enabled: false`, `operators: []`, `tts: ""`, and
`http: { port: 0 }`. Leave other integrations off. Do not copy the live
home. From a checkout with the app already built
(`bun run app:build`), start the test instance in this same shell:

```bash
bun --no-env-file run src/index.ts
```

Open `http://127.0.0.1:<port>/app/` using the port in `goblin up`. Do not
change the live config yet.

**4. Check against the real vault before enabling this on the live app.**

1. In a new main app chat, send: `Request a private API key named Goblin
   vault setup check. After I save it, wait for my test command.`
2. In the **API key** field, enter `goblin-vault-check-not-a-real-key` and
   select **Save to Proton Pass**. Use only this throwaway text, not a
   real credential. The card must say **Saved to Proton Pass** and the task
   must resume with an ID-based `pass://` reference ending in `/api_key`.
3. In that chat, ask Goblin to run the block below after the `pass-cli`
   skill's session guard, in the same shell, using the reference it just
   received in place of the placeholder. The guard must select
   `state/pass-cli-task`. Keep masking on. The child checks the throwaway
   value's hash and prints only a fixed success line.

   ```bash
   PROTON_PASS_AGENT_REASON="Check a throwaway key saved by the Goblin form" \
     GOBLIN_VAULT_CHECK='pass://SHARE_ID/ITEM_ID/api_key' \
     pass-cli run -- /bin/bash -c '
       set -eu -o pipefail
       result=$(printf "%s" "$GOBLIN_VAULT_CHECK" | sha256sum)
       [[ ${result%% *} == 56e8b4bc01ebe3cecb019cae32b5f632e5c82c909754502a582ff31ecf52f894 ]]
       printf "%s\n" "Goblin vault check passed"
     ' </dev/null
   ```

4. In Proton Pass, find `Goblin vault setup check (Goblin …)` in the
   dedicated vault and delete just the item from this run. You do not need
   to reveal its value. If the form could not confirm the save or the chat
   stopped, check for the item before you retry: the write may have finished.
5. Stop the test instance with Ctrl+C. In the same shell, log out both test
   sessions and move the test home, with its sessions and `auth.jsonl`, to
   the trash. The check refuses any path that is not the test home:

   ```bash
   (
     set -eu
     test_home="${GOBLIN_HOME:?}"
     [[ "$test_home" == /tmp/goblin-pass-check.* && ! -L "$test_home" ]] || {
       printf 'Not the test home, nothing removed: %s\n' "$test_home" >&2
       exit 1
     }
     for dir in "$test_home/state/pass-cli-task"; do
       PROTON_PASS_SESSION_DIR="$dir" pass-cli logout --force
     done
     trash -- "$test_home"
   )
   ```

6. Only after the save, task check and
   cleanup succeed, set `GOBLIN_HOME` to the live home and repeat the
   directory, login and Share ID checks there. Set `taskSecretVaultShareId`
   in the live `goblin.json5` and apply it with an approved restart.
   Use a new chat for the first request.

If the form is unavailable, check the task session identity, directory
owner and mode, and vault grant. Do not inspect session files or print a
key. See
[Keys requested in chat](../design/auth.md#keys-requested-in-chat-2026-11-28-1011).

## Install

**Fresh targets only.** The installer must reject any existing installed
Goblin target **before dependency sync**, even if it is stopped. It is not
an idempotent update/repair command. Existing-target reinstall or repair
requires separate explicit operator authority; prod updates use the approved
`bun scripts/release.ts` rollout instead.

Once the shared integration above is complete, and installation itself is
explicitly authorized, run from the selected checkout:

```sh
GOBLIN_HOME="$HOME/goblin" scripts/install.sh
```

The required executable order is:

1. Cheap host/input/path checks and existing-installed-target refusal,
   before any dependency, asset or service mutation.
2. `bun install --frozen-lockfile` in that checkout. Dependency-using
   validation runs only after the frozen install, never through incidental
   Bun auto-install/cache resolution.
3. Confirm explicit operator provisioning is already complete. The installer
   does not create credentials, log in, warm or unlock a wallet for you.
4. From the checkout, with the chosen `GOBLIN_HOME` and **target service PATH**,
   run `bun --no-install run src/doctor.ts --phase preflight` (optionally `--json`).
   Preflight checks configured start-readiness, not an untouched checkout;
   it skips expected boot-created paths/DB, not-yet-installed units and
   not-yet-built assets. Missing configured dependencies block readiness.
5. Build the app with `bun run app:build` (it writes `app/dist` directly),
   then run the dedicated
   `scripts/check-app-assets.ts` helper, which invokes shared
   `checkAppAssets(checkout)`. This is a separate post-build gate **before**
   units/enable, not a second implementation of asset diagnosis.
6. Validate rendered user units, then install/reload/enable them and start
   the approved target with linger established.
7. Run `scripts/check-startup.ts`: within a bounded deadline require the
   **current invocation's** boot-complete (`goblin up`) and
   `long polling started` events, plus actual loopback `/app/` HTML and its
   referenced local assets. Old events, merely active status, restarts,
   missing evidence or failed HTTP/assets cannot pass. Report only safe
   event metadata/failure categories, never raw journal bodies.
   Only those two lifecycle events bypass the normal log threshold; there
   is no requirement to keep `logLevel: "info"`.
8. Run `bun --no-install run src/doctor.ts --phase installed` with the same home/service
   PATH. This now includes post-boot layout, DB, units and assets.

If setup fails after installing units, it deliberately does not delete them
or retry another invocation. SIGINT/SIGTERM cancel owned command groups and
prevent later phases, but do not roll back accepted systemd jobs/services or
already-written files. Use its read-only Doctor remedy; recovery/reinstall
is a separately authorized operator action, not another fresh-installer run.
9. Complete the explicit operator handshake below. Installer success is
   not proof of model generation or public HTTPS access.

## First boot and acceptance

Boot seeds missing files without overwriting operator/agent edits:

```text
$GOBLIN_HOME/
├── goblin.json5            # operator settings
├── auth.jsonl              # operator credentials (0600)
├── mcporter.json           # empty MCP seed, imports: []
├── mcp                     # symlink to checkout scripts/mcp
├── goblin-mail             # symlink to checkout scripts/goblin-mail
├── doctor                  # symlink to checkout scripts/doctor
├── workspace/              # every agent tool runs here
│   ├── SOUL.md             # identity template
│   ├── AGENTS.md           # operating-notes stub
│   ├── USER.md             # operator-model stub
│   ├── skills/             # browser/pass-cli/mcp/gws seeds, then agent-owned
│   └── attachments/        # incoming files
└── state/
    ├── goblin.sqlite       # durable conversations/history and local state
    └── goblin.log          # durable structured log
```

From the workspace, `../doctor` targets `scripts/doctor`, which delegates to
Doctor with default phase **installed**. The launcher is bootstrap wiring,
not a new native tool.
Home shims are refreshed as symlinks on boot; real-file collisions are
reported, not overwritten. Optional caches/wrapper state appear when used.
Hindsight holds optional long-term memory separately from this SQLite DB.

For final acceptance, **you** must message the bot from the allowed Telegram
account and confirm an actual reply, then open `/app/` and confirm a working
conversation. Exercise any configured optional capability you intend to rely
on, and check the public route separately if configured. Local diagnostics do
not resolve arbitrary credential commands or make a paid model-generation test;
they cannot prove provider/model access or the correctness of your user id.

Edit `workspace/SOUL.md` to taste. The system prompt refreshes at a **prompt
snapshot boundary** (new conversation/DM roll, compaction or spin-off), not
on the next message of an existing conversation. Read tools can see disk edits
immediately; no restart is needed just to edit identity notes.

## If it doesn't answer

Check service status and, once integrated, run the installed Doctor from the
intended checkout/home. Findings give safe metadata and manual remedies; they
do not repair or restart. Consult [Troubleshooting](operations.md#troubleshooting).
Keep raw logs private; old deployed code/logs may still contain parser fragments.

## Updating

Do **not** re-run the fresh installer on an existing target. Reinstall/repair
is a separately authorized operator procedure. On prod (g7), use the approved
[`bun scripts/release.ts` rollout](operations.md#deploying).

The client is built into the release that runs it: a fresh install serves
`app/dist` from the checkout it installed from, and once a box adopts the
release layout (design/deploy.md) every client change arrives as a release,
so client and backend move together and the rollout needs bermudi's OK.
Source edits and these instructions authorize neither.

Conversation state, settings and workspace files live in `GOBLIN_HOME`, not
in the checkout. Updates must preserve them and never silently migrate keys
or deploy the separate memory stack.

## App client development

`bun run app:dev` runs the Vite dev server (HMR on save) at
`http://localhost:5173/app/`, proxying `/api` to the local goblin listener
(config `http.port`; `GOBLIN_HTTP` overrides). The proxy strips browser
origin headers so trust-mode mutations pass — the app talks to the live
backend, so edits there are real. It never writes `app/dist`, and a
dev-tree `app:build` is only a local artifact; getting a client change onto
prod means a release in the approved rollout.
