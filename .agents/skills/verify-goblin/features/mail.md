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
