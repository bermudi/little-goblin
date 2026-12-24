# Settings: the other sections

## Sub-features

**Web**, **Voice**, **Memory**, **Telegram**, **Access**, **Capabilities**,
**System** and **Prompt review**. Models and keys are in
[settings-accounts.md](settings-accounts.md), agents in
[settings-delegation.md](settings-delegation.md).

## How to get to it (user POV)

You → Settings, then a row on the left.

## Driving it with agent-browser

- **Access:** add a word as a user id: "Telegram user ids are positive
  integers." Add a number: it is in `goblin.json5` under `operators`.
- **Capabilities:** switch one on and off; the bar reads **Saved.**
- **Prompt review:** **Show exact text** shows the file.
- **System:** the version matches `package.json`.

## Gotchas

Do not switch **Telegram** on: a throwaway instance has no bot. Changing voice
or web services can make a real outside call.
