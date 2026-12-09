# App mail send

Run `GOBLIN_VERIFY_MAIL=1 bun run try gmail-mcp`. This starts a clean app
with fake credentials and a loopback Gmail MCP server. It refuses `--real`
and never calls Google to send mail.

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

## Goblin's own address

Run `GOBLIN_VERIFY_MAILBOX=1 bun run try mailbox-1075`. The fixture binds
IMAP and SMTP to loopback, makes a throwaway certificate and provides a
synthetic local key. It refuses a real database copy or model.

1. Send `[tool mailbox {"action":"search"}]`, then
   `[tool mailbox {"action":"read","id":"101:1"}]`. Look for the fixture's
   inline text and the prompt-injection verdict. In `mailbox-wire.log`,
   look for `EXAMINE` and `text part requested`, with no raw or attachment
   fetches or mailbox edits.
2. Send `[tool mailbox {"action":"watch","filter":{"subject":"Pushed fixture"},"reason":"Tell me when the fixture arrives"}]`.
   When the watch is active, add a new message to the loopback fixture:
   `curl -fsS -X POST "http://127.0.0.1:$(cat /tmp/goblin-verify/mailbox-1075/fake-port)/fixture-mailbox"`.
   The chat should wake without waiting for the five-minute poll.
3. Send `[tool mailbox {"action":"draft","to":["recipient@example.test"],"subject":"Fixture check","body":"One tap sends this text."}]`.
   The card should show `From: goblin@example.test` and that exact draft.
   `mailbox-delivery.jsonl` must not exist yet. Tap **Send** once. Check
   the settled card, the `sent` outbox row, and one matching entry in the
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
  "SELECT created_at FROM watches WHERE state='active' AND json_extract(target_json,'$.filter.subject')='Reset fixture' ORDER BY id DESC LIMIT 1")
test -n "$STAMP" && curl -fsS -X POST \
  "http://127.0.0.1:$(cat "$H/fake-port")/fixture-mailbox?reset=1&arrivedAt=$STAMP"
```

The IMAP fixture reports that timestamp at whole-second precision. After
reconnect, the chat should show an inbox-reset notice and exactly one wake
for `Reset fixture`. The `Mailbox fixture` watch should stay active.

The fixture only checks the local app and protocol adapters. It does
not check the cPanel host or provision its mailbox. Stop everything with
`bun run try down mailbox-1075`.
