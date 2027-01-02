# Auth — goblin design

The trust model is in [Security](../docs/security.md); credential setup is in
[Configuration](../docs/configuration.md). This document records the choices
behind those boundaries.

## Auth

The agent's bash tool inherits the process environment, so provider secrets
must not be placed there. Resolved values must not enter tool environments,
model context or logs.

### Naming discipline (2026-10-10)

Config refers to credential record names, not values. Derived names are
materialized so a provider rename cannot silently change its credential.
Keyless Jina is deliberately excluded from name derivation. A missing configured
record warns at boot and fails at use rather than preventing boot: configuring
before provisioning is legitimate.

### Proton Pass (2026-09-26)

Goblin uses its own narrowly granted agent, never the owner's Pass session.
Direct `pass-cli` auth records are rejected at use rather than blocking boot:
a phone-only operator may otherwise be unable to repair a crash loop.

Foreground credential reads use encrypted local snapshots only: no remote or
owner-session fallback. Failed refresh preserves the last good snapshot;
age alone does not expire it. Missing keys, inaccessible snapshots and locked
wallets fail loud. Linger does not unlock a wallet, and PAM auto-unlock is
not assumed. Successful resolutions are memoized until an approved restart.
Provisioning credentials and refreshing snapshots are operator actions,
not diagnostic side effects. See [Setup](../docs/setup.md) and
[Configuration](../docs/configuration.md).

Task secret access uses a separate scoped agent session; expired task auth
does not fall back to the owner or expose the bootstrap token. Goblin
renews an expired task session itself with `pass-keys login` (operator,
2026-11-28, #1016). The bootstrap token stays inside pass-keys; Goblin and
its shell only learn whether the login worked. Accepted: Goblin can use its
granted items whenever its token is valid, not only after an operator
refresh. Rejected: manual refresh, which made every scheduled job that
needs a secret fail.

The boundary is not same-user isolation: Goblin has full bash access as the
same user, and OS-store encryption cannot protect an unlocked wallet from
arbitrary same-user code. Local snapshot reads do not create remote audit
events. A failed sync can retain old keys; upstream rotation or revocation
is the authority change. Grant narrowly.

### Keys requested in chat (2026-11-28, #1011)

Submitting the app's private key form is the operator's provisioning act.
It creates one item in the dedicated Goblin vault in Proton Pass. The
operator creates the vault, grants Goblin's agent editor access, and views,
renames or deletes items in Proton Pass. The operator confirmed on
2026-12-01 that the vault exists. Adding every item by hand in Proton Pass
was rejected because it interrupts the task.

The form sends the key directly to the authenticated app endpoint, not to
chat. The server pipes the value to the scoped Proton Pass CLI on standard
input. The key does not enter chat history, model context, logs, process
arguments, or the provider credential snapshots. The requesting task
receives only the ID-based `pass://` reference and uses it with masked
`pass-cli run`, without inspecting the value. The continuation is not
sent to long-term memory. A lost or failed result after a write starts is
not safe to retry: the item may exist, so the form asks the operator to
check Proton Pass first. A stopped or edited chat does not regain turn
authority when a previously started write finishes.

This path is separate from Settings → Accounts and does not handle
website passwords. The app writes only to the configured Share ID, with
the task session it shares with the pass-cli skill in Goblin's shell.
Goblin renews the missing or ended session itself with `pass-keys login goblin-task`
and never falls back to another session.
[Operator setup](../docs/setup.md#enable-api-key-requests-in-the-app-operator-action).

### One Pass session (operator, 2026-12-10, #1016)

The key form and the pass-cli skill in Goblin's shell share one task
session in `state/pass-cli-task`, and `src/task-pass.ts` is the only
in-process adapter for that session. Both users are the same `goblin-dev`
agent with the same grants, and `pass-cli` locks its session file across
processes, so a second session added no protection. When the session has
ended, Goblin renews it itself with `pass-keys login goblin-task` before
the next Pass call. Rejected: keeping a separate key-form session with
shared code: one more login for the operator and no extra protection.

### Reusing keys and limiting operations

The private key form can also select an active custom item in the configured
Goblin vault. Selection rechecks the listing and the chat before continuing
with its `api_key` reference. This relies on standing access. The shell
already has that agent session, so a use counter inside the app could not
limit access to those items.

The optional [operation broker](../docs/pass-broker.md) has a different
principal and no app-side grant endpoint. The operator controls a fixed
consumer and Pass field from a separate terminal. A grant applies to every
caller with socket access, across chats. A one-time grant is spent before
launch, even if the result is lost. Replacing a grant invalidates pending
requests. Revocation prevents future launches and cannot undo a running
command or invalidate downstream sessions.

### ChatGPT device-code ownership

Cancellation and sign-out revoke a login attempt's authority, including
while responses are being read. A late response must not install credentials
or alter a successor attempt. Refresh must not resurrect a signed-out file
or overwrite a newer credential pair. Existing fallback credentials do not
make a failed pairing successful; the flow error remains visible.

Creating a provider after sign-in must not overwrite an operator-owned
provider or its model references.
