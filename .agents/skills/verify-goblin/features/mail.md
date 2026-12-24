# App mail send

Run `GOBLIN_VERIFY_MAIL=1 bun run try gmail-mcp`. This starts a clean app
with fake credentials and a loopback Gmail MCP server. It refuses `--real`
and never calls Google to send mail. It also puts a fake `gws` first on the
instance's `PATH` (see [Gmail watch](#gmail-watch-a-program-with-a-mail-filter)),
so no Gmail read can reach a real account either.

To drive it with no browser, send `[mail Fixture allow]` to a chat through
`POST /api/app/chat` (the recipe is in [voice.md](voice.md#driving-it-with-curl)),
read the draft with `GET /api/app/approvals`, then
`POST /api/app/approvals/mail/<id>` with `{"action":"send"}`. The reply has
`"status":"form"` and a `formId`. Answer with
`{"action":"answer","formId":"<formId>","choice":"ALLOW_ONCE"}` (or
`DENY_ONCE`). `ALLOW_ONCE` returns `"status":"sent"` and the row in
`mail_outbox` is `sent`.

1. In the main chat, send `[mail Fixture allow]`. Wait for the draft card.
   Check `fake-model.log`: no Gmail call has happened.
2. Tap **Send** on the draft card. Check that the Gmail form shows To,
   Subject and Body. It offers only **Allow once** and **Don't allow**.
3. Tap **Allow once**. The app reports that the draft was sent. In the
   fake server's log `gmail-mcp input_required` comes before
   `gmail-mcp complete ALLOW_ONCE`; `mail_outbox` records `sent` and a
   `fixture-sent-` ID.
4. Send `[mail Fixture deny]`, tap **Send**, then **Don't allow**. The
   app reports denial. The log shows a new `input_required` and
   `complete DENY_ONCE`; the row is `cancelled` with no sent ID.

To check the rows:

```sh
sqlite3 -readonly /tmp/goblin-verify/gmail-mcp/state/goblin.sqlite \
  'SELECT id, status, sent_id, decided_by FROM mail_outbox'
```

Stop the instance with `bun run try down gmail-mcp`. The fake checks the
wire shape and decision flow, not Google OAuth provisioning or delivery.

## Corrections

Use the loopback Gmail fixture above. Start a new chat and send
`[mail Dinner at 15]`. Note the pending draft ID. Tap **Send** to open
the form and leave it unanswered. In the same chat, substitute that ID
for 1 in the following message.

```text
[tool mail {"action":"send","replaces":1,"to":["recipient@example.test"],"subject":"Dinner at 16","body":"See you at 16."}]
```

The first card should have no active approval controls. Check the old
row is cancelled, the new row has a different ID and is pending, and the
fixture has no completed send. Approve the correction. Only the new ID
should be sent. Repeat with a new pair of drafts to the same recipient
without `replaces` and check both stay pending.

Edit the message that requested the second draft to plain text and
resend. Verify the second draft disappears from Needs you and the first
one stays pending. Retry a turn that asks for a draft and check the
discarded attempt no longer has a pending approval.

## Gmail watch: a program with a mail filter

Use the same `GOBLIN_VERIFY_MAIL=1` instance. A program with a `mailFilter`
wakes when new matching Gmail arrives. The instance reads Gmail through the
`gws` command; a fake one answers from a small in-memory inbox in the fake
model's process, so it holds only what you add. It handles `getProfile`,
`history list`, `messages list` and `messages get`, and refuses anything else
with exit 2. Filters understand `from:`, `subject:` and plain words.

1. In a chat, send
   `[tool program {"action":"create","name":"Invoice watch","charter":"When invoice mail arrives, tell the operator in one line.","mailFilter":"subject:invoice","runIn":"chat"}]`.
   The change is a proposal. Approve it with
   `POST /api/app/approvals/program/<id>` and `{"action":"approve"}`.
2. A tick runs every 5 minutes and once at boot. The first tick only
   **baselines** the program's cursor (log: `mail filter baselined`;
   `programs.mail_history_id` is set). Wait for it or run
   `bun run try restart <name>`, then check the cursor is not empty. Mail
   that arrives before the baseline never fires.
3. Add a message:
   `H=/tmp/goblin-verify/<name>; curl -fsS -X POST "http://127.0.0.1:$(cat $H/fake-port)/fixture-gmail?subject=Invoice%20123&from=Ann"`.
   `GET` the same URL to list what the fake inbox holds.
4. Run `bun run try restart <name>` to get a tick now, or wait up to 5 minutes.
   The log shows `gws mail call` for `poll.history`, `poll.list` and
   `meta.get`, then `program fired` with `trigger":"mail"` and `mail fired`.
   The chat gets a `[program: … · trigger: mail]` message and a reply.
   `fake-model.log` lists each fake call as `gmail-api …`.

Expect `injection check unavailable` in the log. The fake System One
endpoint does not answer that check, so the mail event goes through the
fail-open path. That is not a bug.

Only the Gmail API shape is faked. Real `gws` auth and the 5-minute timer are not
checked.

## Goblin's own address

Run `GOBLIN_VERIFY_MAILBOX=1 bun run try mailbox-1075`. The fixture binds
IMAP and SMTP to loopback, makes a throwaway certificate and provides a
synthetic local key. It refuses a real database copy or model.
Use the fixture unless the operator explicitly approves a
[live mailbox check](../SKILL.md#mailbox-checks).

1. Send `[tool mailbox {"action":"search"}]`, then
   `[tool mailbox {"action":"read","id":"<exact id from search>"}]`. Save
   the ID for the transport check below. Look for the fixture's
   inline text and the prompt-injection verdict. In `mailbox-wire.log`,
   look for `EXAMINE` and `text part requested`, with no raw or attachment
   fetches or mailbox edits.
2. Send `[tool mailbox {"action":"watch","filter":{"subject":"Pushed fixture"},"reason":"Tell me when the fixture arrives"}]`.
   Reading mail marked this chat, so the watch first shows an **Action
   request** card: tap **Approve**.
   When the watch is active, add a new message to the loopback fixture:
   `curl -fsS -X POST "http://127.0.0.1:$(cat /tmp/goblin-verify/mailbox-1075/fake-port)/fixture-mailbox"`.
   The chat should wake without waiting for the five-minute poll.
3. Send `[tool mailbox {"action":"draft","to":["recipient@example.test"],"subject":"Fixture check","body":"One tap sends this text."}]`.
   The card should show `From: goblin@example.test` and that exact draft.
   `mailbox-delivery.jsonl` must not exist yet. Tap **Send** once. Check
   the settled card, the `sent` row in `smtp_outbox`, and one matching entry in the
   delivery file.
4. Stage another draft with the exact subject `Fixture unknown result`.
   Tap **Send**. The fixture accepts the mail but drops the receipt.
   Both the draft card and the **Needs you** list should tell you to
   verify delivery with the recipient or mail host, not check Gmail Sent.

### Reset the inbox in the watch's creation second

On the same loopback instance, create one mailbox watch for `Mailbox fixture`
and then one for `Reset fixture`. Wait for both to report active. Post a new
message **after** that save, but give it the same IMAP arrival second as the
last watch. The fixture drops its IMAP connections, increments UIDVALIDITY,
and brings back the existing messages with the same identities:

```sh
H=/tmp/goblin-verify/mailbox-1075
STAMP=$(sqlite3 -readonly "$H/state/goblin.sqlite" \
  "SELECT created_at FROM mailbox_watches WHERE state='active' AND json_extract(target_json,'$.filter.subject')='Reset fixture' ORDER BY id DESC LIMIT 1")
test -n "$STAMP" && curl -fsS -X POST \
  "http://127.0.0.1:$(cat "$H/fake-port")/fixture-mailbox?reset=1&arrivedAt=$STAMP"
```

The IMAP fixture reports that timestamp at whole-second precision. After
reconnect, the chat should show an inbox-reset notice and exactly one wake
for `Reset fixture`. The `Mailbox fixture` watch should stay active.

### Change TLS modes without changing accounts

On the same loopback instance, search again after the reset and copy a
fresh message ID. Register a watch for `Long fixture tail`. In the
fixture's `goblin.json5` change the IMAP and SMTP `port` to the
`imapStarttls` and `smtpStarttls` ports from `mailbox-ports.json`.
Set both `encryption` values to `"starttls"`; leave the address, login
and hosts the same. Run `bun run try restart mailbox-1075`.

- Read the copied ID. It still opens the same message.
- Post to `/fixture-mailbox?long=1` on the fixture HTTP port. The existing
  watch fires even though the summary only shows the first 500 subject
  characters, before `Long fixture tail`.
- Stage a fresh draft and tap **Send**. In `mailbox-wire.log`,
  `SMTP STARTTLS` must precede `SMTP AUTH over TLS` and `SMTP accepted DATA`.

Then change only the fixture mailbox's configured `address` to
`replacement@example.test` and restart again. **Do not send a draft**
from that address. The **Mailbox fixture** watch is cancelled with a
notice in the main chat. Reading the old ID must say to search again,
even though the fixture still serves the same generation and UIDs.

The fixture only checks the local app and protocol adapters. It does
not check the cPanel host or provision its mailbox. Stop everything with
`bun run try down mailbox-1075`.
