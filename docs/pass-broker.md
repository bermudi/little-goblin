# Limited Proton Pass access

For a key Goblin already has, choose **Choose from Proton Pass** in a private
API key request. This lists active custom items in the configured Goblin
vault. Pick one with an `api_key` field. The picker only sees metadata and
cannot confirm that the field exists. This path uses standing access.

For a credential Goblin must never receive, give it permission to run a
specific trusted program. The optional broker exposes operation names and
completion status over a Unix socket. Only the operator terminal can grant
or revoke access. No password, program output or Pass reference goes back
over the socket.

## Operator setup

1. Use a dedicated unprivileged broker account on a host where Goblin
   cannot become root, access that account or change its code, dependencies,
   binaries, startup files or program inputs. Docker administration can
   defeat local account separation. Use a separate host with a forwarded
   Unix socket if needed. Keep the operator terminal outside Goblin's reach.
2. Provision a separate Proton Pass agent named `goblin-broker` with viewer
   access only to the required items. Keep these items out of Goblin's other
   grants, snapshots and accessible owner sessions. As the broker user,
   create private directories `~/.goblin-pass` and `~/.goblin-pass/session`
   with mode 0700. Authenticate the agent using the
   [Proton agent instructions](https://developer.proton.me/pass-cli/reference/agent)
   with `PROTON_PASS_SESSION_DIR="$HOME/.goblin-pass/session"`. Renew there
   when needed. Never give Goblin the token. The broker refuses a different
   agent and has no owner fallback.
3. Create a broker-owned socket directory such as `/run/goblin-pass` with
   mode 2710 and a dedicated group shared only with the intended caller.
   Set `GOBLIN_PASS_SOCKET=/run/goblin-pass/broker.sock` in Goblin's shell
   environment. The socket group controls caller access. The numeric UID
   argument below guards against accidentally running as Goblin.
4. Write `~/.goblin-pass/operations.json` as the broker user. Replace the
   example IDs and executable with real, operator-reviewed values.

```json
[
  {
    "name": "refresh-catalog",
    "command": ["/opt/trusted/refresh-catalog"],
    "share": "REPLACE_WITH_SHARE_ID",
    "item": "REPLACE_WITH_ITEM_ID",
    "field": "api_key"
  }
]
```

The command runs as the broker account with `GOBLIN_SECRET` resolved by
[pass-cli run](https://developer.proton.me/pass-cli/reference/run). Trust
it as much as the broker. Use a fixed, short-lived program with a fixed
destination. Keep any children in its process group and wait for them before
exit. The program must avoid persisting credentials and reject
Goblin-controlled code, paths and arguments. Do not use an
interactive interpreter. Protect the installation and working directory
against modification. Revoke grants before replacing a program in place.

From the trusted checkout as the broker user, start one console, replacing
the last argument with the Goblin account's numeric UID.

```sh
bun scripts/pass-broker.ts /run/goblin-pass /usr/bin/pass-cli 1000
```

## Using the console

A blocked request prints the operation name. Check its command and item
before granting. Ask Goblin to run it again after approval. Nothing queues
for automatic execution. Any process with socket access can use the grant.

| Command | Effect |
| --- | --- |
| `allow refresh-catalog once` | One launch attempt within 15 minutes |
| `allow refresh-catalog session` | Until `end`, console exit, restart or two hours, whichever comes first |
| `allow refresh-catalog 15m` | Repeated use for 15 minutes. Also accepts `1h` or `24h` |
| `allow refresh-catalog always` | Survives restart until revoked or the operation definition changes |
| `revoke refresh-catalog` | Blocks new launches |
| `list` or `history` | Show current permissions or the last 30 events |
| `quit` | Stop serving requests |

Session means the broker console session. All modes require valid Proton
access. On Linux, the broker uses `flock` to guard its state and socket
directory, and reclaims its stale socket after an unclean exit. The broker's
supervisor keeps the state locked until the command exits or the supervisor
kills the process group at 120 seconds. A failed or timed-out launch may have
had side effects. Check the destination before approving another attempt.
Revoking a grant does not log out a website or terminate an already launched
program.

The [seeded skill](../deploy/skills/pass-cli/SKILL.md) contains the socket
calls. Existing installations require a separately reviewed workspace
skill update as described in [operations](operations.md#key-snapshots).
