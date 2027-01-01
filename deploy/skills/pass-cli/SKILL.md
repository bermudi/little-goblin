---
name: pass-cli
description: >
  Check which Proton Pass items Goblin can access, renew an expired task
  session, or use a secret in a command or config file through Goblin's
  scoped, audited agent. Never use the operator's owner session.
license: Apache-2.0
metadata:
  topic: secrets
compatibility: Requires pass-cli, the goblin-task pass-keys profile for the task session, and an operator-provisioned goblin-dev agent; the bootstrap PAT lives in Secret Service/KWallet as goblin-dev, with per-item viewer grants (owner actions)
---

# pass-cli — Proton Pass secrets during tasks

Use a secret by the least-exposing route. This skill covers finding an
accessible item, passing a secret to a process, rendering a requested
config file, or reading a TOTP code. It never administers vaults,
shares, agents, or grants — those are owner actions.

| Need | Route |
| --- | --- |
| A program needs a secret, you don't | `pass-cli run` with `pass://` refs — output masked, value reaches the child only |
| A requested config artifact needs a secret | `pass-cli inject` to an explicit path (default 0600) |
| An interactive login needs a one-time code | `pass-cli item totp` — the only value allowed into context; it dies in seconds |
| Find what's accessible | Search visible item titles by share ID as shown below |

Never `item view` (it prints values — once a secret enters context it
has leaked), never `--no-masking`, never item/vault/agent/share writes.
If a task seems to need a value in context, restructure so the consuming
process reads it (`run`/`inject`); if impossible, ask the operator to
retrieve it himself.

## Limited access through the broker

The broker runs a fixed command and checks approval. When
`GOBLIN_PASS_SOCKET` is configured, use the exact operation name given by
the operator. Names start with a lowercase letter and contain only
lowercase letters, digits and hyphens. Never supply extra arguments or
credentials.

If the operator needs to see the available names, list them and show the
result. The chat's security policy can block subsequent Bash calls after
a Bash result. If Bash blocks a call, tell the operator and stop.

```bash
curl --unix-socket "$GOBLIN_PASS_SOCKET" -fsS http://localhost/operations
```

For the requested operation, replace NAME with its exact name and pass
these arguments to the Bash tool. The timeout gives the broker time to
return its result.

```json
{
  "command": "curl --unix-socket \"$GOBLIN_PASS_SOCKET\" -sS -w '\\nHTTP %{http_code}\\n' -X POST http://localhost/run/NAME",
  "timeout_ms": 160000
}
```

On HTTP 403 ask the operator to grant access in the separate broker
console. Never retry automatically. A lost response can mean the
operation ran. Never look up or use a broker credential directly,
including after a denial, failure or expired grant.

## The session guard — mandatory before every native Pass call

Unguarded, `pass-cli` resolves to the operator's owner session
(`~/.local/share/proton-pass-cli`): full account, no audit trail.
Every call runs as goblin's own agent token in its OWN session dir —
`$GOBLIN_HOME/state/pass-cli-task`, NOT `state/pass-cli` (that one is the
background pass-keys sync lane's). Never interleave calls within one
session. The operator provisions the OS-store bootstrap PAT named
`goblin-dev` through a process-only helper; never source a PAT env
file, print the PAT, or put it in argv/context. An expired task session
is renewed by `pass-keys login goblin-task`; a failed renewal goes to
the operator; never switch to the owner session.

Provider/MCP consumption is different: `pass-keys get`/`run` read local
encrypted snapshots with no Pass/network fallback. Do not use a snapshot
key to expose the bootstrap PAT or treat `pass-keys run` as a masked
`pass-cli run` replacement — it directly execs with child env keys.
Exports don't persist between bash calls — the guard rides in the same
shell as the command:

```bash
set +x
for name in "${!PROTON_PASS_@}"; do unset "$name" || exit 1; done
export PATH="$HOME/bin:$HOME/.local/bin:$PATH"
export GOBLIN_HOME="${GOBLIN_HOME:-$HOME/goblin}"
export PROTON_PASS_SESSION_DIR="$GOBLIN_HOME/state/pass-cli-task"
# Tripwire: a symlink alias is still the owner's session directory.
[ "$(realpath -m "$PROTON_PASS_SESSION_DIR")" != "$(realpath -m "$HOME/.local/share/proton-pass-cli")" ] || {
  echo "refusing the owner session directory" >&2; exit 1; }
(umask 077; mkdir -p "$PROTON_PASS_SESSION_DIR")
agent='"personal_access_token_name"[[:space:]]*:[[:space:]]*"\[Agent\] goblin-dev"'
info=$(pass-cli info --output json 2>/dev/null) || info=
if ! printf '%s' "$info" | grep -Eq "$agent"; then
  pass-keys login goblin-task
  info=$(pass-cli info --output json 2>/dev/null) || info=
  if ! printf '%s' "$info" | grep -Eq "$agent"; then
    echo "goblin's task session could not be renewed — tell the operator the pass-keys error above" >&2
    exit 1
  fi
fi
unset info agent
# Every call names its task in the audit trail: ≤300 chars, no secrets.
export PROTON_PASS_AGENT_REASON="task: <what you're doing>"
```

`info --output json` must name exactly `[Agent] goblin-dev`; a session
for any other agent counts as no session. Agent
sessions expire after about two hours; the guard renews the session
itself with `pass-keys login goblin-task`, which reads goblin's
bootstrap token inside pass-keys, so the token never reaches this
shell. A login error saying the token is invalid, expired or deleted
means the token is dead — tell the operator; never source a credential
file or display the token. A locked/unavailable wallet also needs
operator repair, not a plaintext-file fallback. NEVER fall back to the
owner session. OS-store encryption is not same-user isolation.

## Check access

For a question about a provider's configuration, use local status only.
A missing snapshot entry says nothing about the contents of Proton Pass.
Never run `pass-keys get`, sync, or search online as a fallback on a miss.

When the operator asks to find an item in Pass, run the guard above with
a task-specific reason. Let it renew and recheck before reporting an
expired session. Use `pass-cli vault list --output json` to identify the
relevant visible shares if needed. Search each requested share explicitly.
An unqualified item list can cover only the default vault.

Append this example to the guard in the same shell, replacing the share ID
and search text. Keep unrelated items and raw list output out of chat.

```bash
set -o pipefail
pass-cli item list --share-id SHARE_ID --filter-state active --output json |
  bun -e '
    const data = await Bun.stdin.json().catch(() => null);
    const items = Array.isArray(data) ? data : data?.items;
    const query = process.argv[1]?.trim().toLowerCase();
    if (!query || !Array.isArray(items) ||
        !items.every(item => typeof item?.title === "string" && typeof item.id === "string")) {
      process.exit(1);
    }
    const matches = items.filter(item => item.title.toLowerCase().includes(query));
    process.stdout.write(JSON.stringify(matches.map(({title, id}) => ({title, id}))));
  ' 'SEARCH_TEXT'
```

- A failed command means the search is incomplete. Report the failed
  step without forwarding raw output or guessing which grant is missing.
- No match means no matching active title visible in the shares checked.
  Ask for the saved title or a viewer grant for that single item if needed.
  You cannot tell whether an unshared item exists.
- Confirm ambiguous matches with the operator. Use the share and item IDs
  in references because names can collide. Discovering an item does not
  authorize its use or configure a provider.

## Usage

```bash
export DEPLOY_TOKEN='pass://SHARE_ID/ITEM_ID/token'
pass-cli run -- bun scripts/release.ts        # masked; child-only value

pass-cli run --env-file .env.secrets -- ./cmd   # refs in a gitignored file

pass-cli inject --in-file tpl.yaml --out-file .runtime/cfg.yaml
# inject only to an explicit path the task asked for, and --force only
# with the operator's explicit OK for that file. Treat output as secret.

pass-cli item totp --share-id ID --item-id ID            # needs the reason
```

`--show-secrets` is refused in agent sessions — don't work around it.
Report an explicit permission denial separately from an item lookup miss.
The audit trail is `pass-cli agent monitor goblin-dev` — owner-side only;
you never run it.
