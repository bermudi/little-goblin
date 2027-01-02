# Message actions

## Sub-features

**Copy**, **▶ Read**, **Helpful**, **Bad**, **↻ Retry**, **⑂ Branch**, **Edit**,
and **Compact now** in the context gauge.

## How to get to it (user POV)

Under each message. **Compact now** is in the popover of `.ctx-gauge > .ctx-btn`.

## Driving it with agent-browser

The accessible names are `Copy`, `Read aloud`, `Rate reply helpful`,
`Rate reply bad`, `Retry`, `Branch conversation` and `Edit message`.

- **Copy** reads **✓ Copied** for a moment.
- **Read aloud** on a plain instance shows **speech is unavailable**.
- **Helpful** stays pressed after a reload.
- **Retry** runs the newest message again and replaces its reply. It is on
  that reply, or, after `[fail]` or `[hold]` then **Stop**, on the Failed or
  Stopped record, where it shows without hover. The older answer above the
  record has none.
- **Branch conversation** opens a chat titled with ` (branch)`. It also works in Little Goblin's main chat, where the copy opens as a side chat.
- **Edit message**, then **Save and resend**. See [chat.md](chat.md).
- **Compact now** in a short chat answers "nothing to compact".

Edit a message while another session replaces it: the edit box closes on the
new text.
