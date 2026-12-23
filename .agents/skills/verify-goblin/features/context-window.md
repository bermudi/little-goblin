# Context window

## Sub-features

What the model was sent for one conversation: the newest captured prompt
(system prompt, tool schemas, every message) and the model-call history.
Read-only. Two tabs: **Window** and **Trajectory**. Source:
`GET /api/app/conversations/<id>/window` and `.../context` (the gauge's
numbers; the page works without it).

Labels come from `app/src/WindowView.tsx` and `app/src/App.tsx`. The API recipes
were run on a throwaway instance; the page itself was not run in a browser for this
file.

## How to get to it (user POV)

In a chat, header **Chat tools** (the three dots) → **Context window**. The
header then reads **Context window** and the page ends with **‹ Back to <chat title>**.
The menu is in a conversation or in the Rolling chat. It is not on other pages.
Direct: `${URL}c/<id without "app/">/window`.

## What the page shows

- Before the first turn: "No model call yet — the window appears after this
  conversation's first turn." After a turn it says
  `Captured <time> · <model> · N step(s)`. If the model changed since, it adds that
  the next turn rebuilds the window.
- **Refresh** reloads. A summary row has tiles for tokens used, percent of the limit,
  messages and tools. A "read from cache" tile shows only when the provider reported
  cache reads. Without token usage the tiles read "—" and the note says "No token count
  for this window: the provider reported no usage…".
- **Window** tab: **What takes the space** (identity, environment, AGENTS.md,
  USER.md, skills, tool schemas, history; biggest first), then **Raw parts**:
  folds **System prompt**, **Tools** and **Messages**. **Messages** has role chips
  (**all**, **you**, **goblin**, **tools**), **thinking & tool bodies**, **raw JSON**
  and a **filter messages** box.
- **Trajectory** tab: **Model calls over time** (a chart; legend: same prefix,
  append, rewrite · cache lost, first call) and a **Model calls** table with
  columns when, model, in, out, cache read, cache write, prefix, shared, purpose, status.
  If a conversation has calls but no captured prompt, the page opens on this tab.

## Driving it with curl

```sh
S=<conversation id without "app/">
curl -sS "$BASE/api/app/conversations/$S/window" \
  | jq -c '{model,capturedAt,steps,segments,tools:(.tools|length),messages:(.messages|length),calls:(.calls|length)}'
curl -sS "$BASE/api/app/conversations/$S/window" | jq -c '.calls[] | {purpose,status,prefixRelation,sharedMessages}'
curl -sS "$BASE/api/app/conversations/$S/context" | jq -c .
```

Proof: after one turn `capturedAt` is set, `tools` is the mounted tool count,
`messages` holds the messages as the model read them, and every model call
has a row in `calls`. `model-requests.jsonl` (see [SKILL.md](../SKILL.md#what-the-model-received))
has the matching request body.

## Gotchas

- The fake model reports no token usage, so `/context` has `input: null` and `pct: null`
  and the gauge and token tiles show "—". Sizes in characters are real. To see a
  percentage, use a real model.
- A failed model call (for example the overflow marker in [chat.md](chat.md#context-overflow))
  shows as a row with `status` `failed` and `prefixRelation` `rewrite`.
- Media is stubbed in the capture: images and files show as a count, never bytes.
