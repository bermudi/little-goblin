---
name: gws
description: >
  Drive, Calendar, and Sheets through the gws CLI. Discover services,
  read schemas, and run commands via bash. Mail goes through Goblin's
  own mailbox and mail tools, never through bash.
license: Apache-2.0
metadata:
  version: "1.0"
  topic: google-workspace
compatibility: Requires gws CLI v0.22.5+ plus `gws auth login` with the four scopes below (gmail/drive readonly, calendar/sheets read-write); if the entry point reports a missing piece, its error names the fix
allowed-tools:
  - Bash(gws:*)
---

# gws — Drive, Calendar, and Sheets through the gws CLI

## Scopes

| Scope | Why |
| --- | --- |
| `gmail.readonly` | Goblin's own mailbox tool and mail watcher read through this login; do not read mail from bash |
| `drive.readonly` | files list/get without write (Drive deletes are unrecoverable) |
| `calendar` (read-write) | event reads AND writes — both have undo history |
| `spreadsheets` (read-write) | sheet reads AND writes — both have undo history |

Login with exactly these four scopes:

```bash
gws auth login --scopes https://www.googleapis.com/auth/gmail.readonly,https://www.googleapis.com/auth/drive.readonly,https://www.googleapis.com/auth/calendar,https://www.googleapis.com/auth/spreadsheets
```

(`--readonly` would under-grant calendar/sheets writes — don't use it
for this login.) Never `--full`, never add a write scope beyond calendar/sheets,
unless the operator explicitly asks for that scope by name.

## Other services

This file is a discovery stub, not the usage guide — each service
serves its own version-matched instructions:

```bash
gws <service> --help                    # helpers (+) vs raw resources
gws calendar +agenda --today            # upcoming events, readonly
gws sheets +read --spreadsheet ID --range 'Sheet1!A1:D10'
gws drive files list --params '{"pageSize": 10}'
```

Write helpers (`+insert`, `+append`, `+upload`) exist but need write
scopes — don't reach for them unprompted. Raw `users messages get`
and friends are the escape hatch when a helper can't express the
call; `gws ... --dry-run` shows the request without auth.

## If the entry point complains

`gws is not in PATH` means the capability is down, not gone — install
gws v0.22.5+ and re-login. An exit-2 auth error surfaces gws's own
stderr (missing/invalid credentials): re-run `gws auth login` with
the scopes above. `injection check unavailable` means goblin's HTTP
server is down or unconfigured — the mail is still readable, just
unscored; say so.
