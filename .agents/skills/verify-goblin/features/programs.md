# Programs

## Sub-features

Approve a proposed program, see it on **Programs** and on the panel's
**Scheduled** tab, edit it, disable it, delete it. Mail filters are in
[mail.md](mail.md).

## How to get to it (user POV)

Goblin panel → **Scheduled** → **All programs**. Direct: `${URL}programs`.

## Driving it with agent-browser

In a new side chat send:

```text
[tool program {"action":"create","name":"Morning digest","charter":"Own the morning digest.","cron":"30 8 * * 1-5","runIn":"fresh"}]
```

The chat shows a card with **Approve** and **Reject**, and the same card is on
**Programs**. Press **Approve**. The row reads **enabled** with a next run.
Open it: **Edit** with a bad cron and **Save changes** shows "invalid cron" and
keeps the old one. **Disable** makes the **Scheduled** tab read **paused**.
**Delete** asks first.

## Gotchas

The fake titles the chat from the tool result, so the program's **chat** fact
reads `Tool result: …`.
