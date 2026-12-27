# Email — goblin design

See [Setup](../docs/setup.md) and [Operations](../docs/operations.md) for
provisioning and use.

## Email (Gmail) + Workspace

### Read and send authority

Gmail read and send credentials are separate. Gmail's read-only scope is a
mechanical limit on the read path, not merely a prompt rule; Drive is also
read-only because deletes are unrecoverable. Calendar and Sheets have write
access because they have undo history. Do not add other write scopes without
the operator's approval. Reads and the watcher still use `gws`. The Gmail
MCP server has no change-feed tool for the watcher; this change does not
settle the policy for reads or for consumer accounts.

Mail searches, reads and watcher events are fenced as untrusted and scored for prompt
injection. Scoring fails open on outage, with the outage indicated; without
the gate, watcher events are unscored. A model with bash can call gws directly
and bypass the wrapper, so this is not a hard security boundary. Event text
sent for scoring reaches the scoring provider; mail bodies are not logged,
and neither are the arguments of the `mail` and `mailbox` tools.

The mail tool requests a draft, never a send. Only an authorized operator's
approval can trigger a send through the separate send credential. This
protects against a tricked model, not hostile same-user code with full bash.
An app password was rejected because it would combine read and send authority.

### Correcting drafts

Goblin may withdraw its own pending draft when the operator corrects a
message. Both Gmail and the dedicated mailbox accept an explicit
`replaces` draft ID. The sending route and chat must match. Dedicated
mailbox drafts also bind the sender ID and address. Gmail drafts use the
currently configured Gmail account and store no previous account identity.
The current main chat can replace drafts from its earlier rolls. Other bots and side chats
stay separate. Two drafts to the same recipient can both be intentional,
so a matching address or subject never implies replacement.

Replacement cancels the old row and queues a new ID in one transaction.
An approval for the old ID cannot send the revised text. If Send has
already claimed the old draft, replacement fails and queues nothing.

When the operator no longer wants a draft, Goblin cancels it with the
draft's number and queues nothing. The same chat, route and Send rules
apply. Without this, "forget it, don't send anything" left a draft that
one tap could still send.

Goblin can list the drafts that still wait in the chat, with their numbers
and text. Without this, "is anything pending?" got a "no" while a mail
waited for a tap, and a draft from yesterday could not be changed.

Every new draft requires its own operator approval. A correction cannot
recall mail already sent.

Deleting a chat withdraws its pending mail drafts and rejects the program and
bot proposals that wait on it. A deleted day of the Rolling chat still
withdraws its drafts, but hands its proposals on
([programs](programs.md)).

Editing or retrying a chat message also withdraws pending mail drafts
whose approval cards are in the discarded part of the exchange. An edit
cannot interrupt a send already in progress. If that send fails definitively
or asks for another approval, the removed draft becomes cancelled instead of
returning to Needs you. A successful send stays sent. After an unknown
outcome the operator checks before trying again: Sent mail for Gmail, or
the recipient or mail host for Goblin's own mailbox, which keeps no Sent copy.

### Send

In the app and in Telegram, **Send** calls Google's official Gmail MCP
`send_message`. Every send goes through it; there is no REST send path
and no fallback to one (operator ruling, 2026-12-01: Google's rules for
agents apply from 2027-02-01).

When Google asks for approval, Goblin shows Google's form text and only
the server's **Allow once** and **Don't allow** options. It never offers
either permanent option. The next tap answers that exact form; Goblin will
not reuse a choice for another call. A changed or expired draft, a
superseded form, a different operator, or a restart requires a new form.
No response to the form is stored. An already-authorized Google call can
complete on the initial **Send** tap, but no request starts without an
operator tap. The [December 1, 2026 probe](https://github.com/bermudi/little-goblin/issues/966#issuecomment-7332203338)
confirmed the approval flow on a personal Gmail account.

- **App:** the draft card shows the form and its two choices.
- **Telegram:** the form is posted as a new message under the draft, as
  plain text, with one inline button per choice. Long forms are split and
  truncated like long drafts. Answering a form removes its buttons and
  stamps the draft. Telegram is frozen, so this is the only new
  interaction there.

Both doors use one approval owner (`src/mail-approval.ts`). It re-checks
the draft, its expiry and the send credential at the point of action, and
records send intent before the Gmail request.

Google builds the message from structured arguments. Goblin no longer
builds MIME, so `In-Reply-To` and `References` are Google's to set; a
reply carries only Gmail's thread id.

### Send credential setup

The operator owns this setup. Keep the send credential separate from
`gws` and never expose it to the model.

1. In Google Cloud, enable the [Gmail MCP server](https://developers.google.com/workspace/gmail/mcp)
   and create a Desktop OAuth client. Check **Use this client for an
   AI-powered agent**.
2. Publish the OAuth consent screen to **Production** before authorizing
   the account. The December 1, 2026 probe measured seven-day refresh
   tokens in Testing; Production token lifetime was not tested.
3. Authorize the send account offline with `https://www.googleapis.com/auth/gmail.compose`
   and `https://www.googleapis.com/auth/gmail.send`. Keep read scopes on the
   separate `gws` credential.
4. Set `mail.clientId` to the agent client's ID. Point
   `mail.clientSecretAuth` and `mail.sendAuth` at the operator-managed
   records for that client's secret and refresh token. Follow the
   [key snapshot runbook](../docs/operations.md#key-snapshots); do not
   paste secrets into config or chat.

### Uncertain outcomes

A timeout posting an approval does not prove it failed. Keep the draft
pending and never automatically repost; the operator checks Telegram before
requesting a replacement.

Send intent is recorded before the Gmail request (2026-10-31). A crash
after that point can leave the outcome unknown, including when Gmail
accepted the message. Never automatically resend or mark it unsent; the
operator checks Sent before abandoning the claim. Graceful shutdown waits
for in-flight sends, but power loss and forced termination remain possible.

### Watcher tradeoffs

A new, changed or expired filter starts at the current head: backlog is not
new mail, and mail in the gap may be late or missed. Delivery is at least
once across a crash between firing and checkpointing; consumers must
tolerate repeats. If the checkpoint write fails while Goblin keeps running,
the next poll retries only that write, and new mail waits for it.
Disabling or deleting a program during scoring prevents
the pending submit.

Gmail search indexing can lag history. The watcher holds an unconfirmed
arrival for a bounded grace of about 50 subsequent history records
(2026-10-23); history IDs are not a distance measure. The hold may sit
before mail that already fired, including a record that carries both, so
the checkpoint also names the fired messages past the cursor (#1229).
They are stored beside the history id, so an older release still reads
the cursor and at worst fires those once more. Residual loss is accepted
for arrivals that outlast the grace or fall outside a full search page.
A history record with more matches than one tick fires is taken in
several ticks. The watcher warns when a full page can hide matches.

Each tick reads the history once for every program with a filter,
starting at the oldest stored cursor; each program then takes only the
records after its own cursor, so cursors, the lag grace and at-least-once
delivery stay per program (2026-11-26). A failed or expired read affects
only the programs that share its cursor, and the read restarts from the
next-oldest cursor. A stored cursor that is not a history id fails only
its program. The profile call stays per program, and runs only for a new
or expired filter. History ids are decimal strings and compare exactly.
One shared cursor was rejected: a held checkpoint would hold every
program.

The reason is quota: agents that call Workspace REST directly move to
Standard Tier quotas on 2027-02-01, which Google gives as 5,000 requests
per day, per project, per product. The history read was about 288 calls
per program per day and is now 288 a day in total. The filter's list call
stays per program, about 288 a day in a busy mailbox, so the day quota
is still reached at about 16 programs.

A program whose check still fails 10 minutes after the outage began gets one
notice per outage, like the dedicated mailbox below, on the first check past
that point. The notice goes to the program's own chat: its Telegram chat, or
its app chat under the [alert rules](programs.md) that send some notices to
the Rolling chat. A notice that cannot be delivered, for example while
Telegram is detached, stays owed until the check works again.

Push watch was rejected because Pub/Sub resources and recurring watch
renewals introduce a second system to operate.

## Goblin's dedicated mailbox

**Operator ruling, December 8, 2026 ([#1075](https://github.com/bermudi/little-goblin/issues/1075)).**
Goblin can have its own address on a standard mail host. This is separate
from Gmail and does not change Gmail's decision against an app password.
One local-snapshot password for the dedicated account is allowed because
the host does not offer separate read and send credentials. Code opens
only `INBOX` with IMAP `EXAMINE` and only the app approval owner can submit
SMTP mail. This protects against untrusted mail and a tricked model, not
hostile code with the same host access: anyone who obtains the password can
read and send. Both connections require verified TLS, including when the
host uses STARTTLS. There is no plaintext fallback.

### Submit only the approved draft

The `mailbox` tool stages a draft with Goblin's sending address. It shows
the sender, recipients, subject and exact text on the app card. One Send
tap submits that draft only; the approval owner checks the card's version,
the configured sender and the pending row again before SMTP starts the
message transaction. The existing `mail` tool and old drafts still use
Gmail. No Telegram path, automated reply, attachment, or IMAP write is
added.

Goblin keeps the send result locally. A lost SMTP receipt or only partial
acceptance leaves the outcome unresolved and cannot be retried on that
draft. There is no IMAP Sent copy to check: confirm with the host or
recipients before staging another draft. The host applies its own outbound
limit (300 messages per hour per address on the planned host).

### Roll back without crossing mail accounts

Release rollback restores the old code and its config but keeps the
database. Store dedicated SMTP drafts and mailbox watches in separate
tables (`smtp_outbox` and `mailbox_watches`). Never put these rows where
an older release reads Gmail drafts or thread, PR and time watches.
The older release must see no dedicated draft even when it looks up that
draft's exact ID. Each new row reserves its number in the corresponding
older table's SQLite ID sequence in the same transaction, so an older
release cannot reuse that number. Rolling forward restores visibility
without changing the rows, expiry times or known delivery outcomes.

### Catch missed inbox mail without re-firing

IMAP IDLE wakes a scan on new arrivals. A five-minute poll catches missed
signals; reconnects back off after failure and catch up after every
reconnect, including boot. The client renews IDLE within 25 minutes. If
the host does not offer IDLE, polling still works.

The watcher tells the operator about an outage only when the watch is
still down 10 minutes after it began: one notice per outage, whatever
the error, and no notice on recovery (operator, 2026-12-16, #1170).
Before this, each restart (the network is not up for about a minute)
and each short server drop posted a notice, seven in one day, all for
outages that fixed themselves within two minutes.

The outage clock lives in memory. A restart during an outage starts a new
one, so an outage that spans a restart can post a second notice 10
minutes after the restart. Accepted: it needs a long outage plus a
restart, and keeping the clock on disk is not worth new saved state
(operator, 2026-12-16, PR #1171).

The server's mailbox generation (UIDVALIDITY) and last scanned UID are
the fast path. The per-mailbox [seen record](../GLOSSARY.md)
tracks handled identities for about 90 days. It uses `Message-ID` with a
hash of From, Date, Subject and size so the scanner can identify mail
without an ID and distinguish different messages with the same ID. It
stores hashes and local handling times only. If the generation changes,
Goblin tells the operator in the [Rolling chat](../GLOSSARY.md),
rescans the whole inbox and skips seen identities.

A mailbox [watch](../GLOSSARY.md) is one-shot. A read-only inbox
open at creation takes the generation and the next unique message ID
(UIDNEXT) as the start of the watch. Before saving the watch, Goblin
catches the seen record up to that position, processing older active
watches as usual. Creation and regular scans run one at a time. The
creation scan stops below UIDNEXT, so mail arriving during catch-up can
still fire the new watch. If Goblin cannot reach the inbox or finish
catch-up, it creates no watch and reports that setup must be retried.
It cannot tell existing mail from new mail without that snapshot.

In the same generation, only messages at or above the saved UIDNEXT
can fire the watch. After a reset, a message absent from the seen
record can fire it, including mail from the same whole second. The
arrival-time check excludes only mail from a whole second strictly
before the snapshot started, to keep old restored mail quiet even
after its identity falls out of the seen record. The cutoff does not
move if catch-up takes longer than a second. Test watches saved by
older builds without the catch-up snapshot keep the stricter
later-second check after reset.

The watch and its [wake](../GLOSSARY.md) commit
together before the scanner records that the mail was handled. A crash
between them can repeat the scan but not the wake. Preserve the mailbox
journal and cursor alongside the database if moving a running setup.

Read/search results and watch events are fenced and use the same prompt
injection scorer as Gmail, with a warning if scoring is unavailable.
Search and watches expose headers only; read adds bounded inline text,
not attachments. The scorer sees the text, but the application log
contains only the verdict and connection or delivery status.

Watches match complete decoded From and Subject headers before limiting
the text shown to the operator or scorer. A message reference from search
or a watch includes the inbox account, generation and UID. After a
change of account or generation, search again; never resolve an old
reference against a different inbox.

The address, login and IMAP host identify the inbox account. A change
to the port, TLS mode or local password record does not reset watches,
message references or the seen record. Removing the mailbox config
pauses its watches. If a different account is configured, Goblin tells the
operator in the [Rolling chat](../GLOSSARY.md) and cancels
watches from the old account instead of applying them to the new inbox.
