# Attention

## Sub-features

One page for everything that waits on the operator: broken memory saves,
decisions (programs, bots, mail drafts, skill proposals) and other items
(questions, API-key and sign-in requests, delegation input). Its source is
`GET /api/app/attention`; the page only reads it and links to the owner of each item.
The summary line says how many things are broken, how many decisions wait,
and how many other items need a look, or "Nothing needs you."

Labels below come from `app/src/AttentionView.tsx`.

## How to get to it (user POV)

Goblin's face (top right on a desktop, or the sheet on a phone) opens the panel.
Its **Needs you** list shows the newest 3 items; **See all N** opens the page, but
only when there are more than 3. With 3 or fewer, go direct: `${URL}attention`
(the page header reads **Attention**; there is no profile link for it).
The page's sections are **Broken**, **Your decisions**, **Needs you** and **All clear**.

## Making items appear (no real model)

Use one conversation `$CONV` and the chat recipe in [voice.md](voice.md#driving-it-with-curl).

| Item | Send this | Needs |
| --- | --- | --- |
| question (`ask`) | `[ask Which colour?\|red\|blue]` | nothing |
| program decision | `[tool program {"action":"create","name":"Daily note","charter":"Write a short note each morning.","cron":"0 8 * * *","runIn":"fresh"}]` | nothing |
| bot decision | `[tool bot {"action":"propose","name":"Gardener","instructions":"Track garden work."}]` | nothing |
| mail decision | `[mail Fixture allow]` | `GOBLIN_VERIFY_MAIL=1` |
| skill decision | write `$HOME_DIR/workspace/skills-proposed/<name>/SKILL.md` with `name` and `description` front matter | nothing |
| API-key request | see [task-secrets.md](task-secrets.md) | `GOBLIN_TRY_TASK_SECRETS=1` |
| memory problems | see [memory.md](memory.md#making-memory-fail) | fake upstream |

The decision cards act through `POST /api/app/approvals/{program,bot,mail}/<id>`
(`{"action":"approve"}` or `"reject"` for programs; bots use `approve` or
`decline`). Mail drafts use the form flow in [mail.md](mail.md). A decided
card reads its result with `GET /api/app/approvals/{program,bot,mail}/<id>`
and shows the item's name and state; the mail result shows the subject only.

## Driving it with curl

```sh
curl -sS "$BASE/api/app/attention" | jq -c '.items[] | {id, kind, title, target}'
curl -sS "$BASE/api/app/attention" | jq -c .unavailable
```

Proof: an item shows with `kind` `ask`, `program-approval`, `bot-approval`,
`mail-approval` or `skill-proposal` and a `target` that names the page or the
conversation that owns it. After a decision, the item is gone on the next read.
`ask` closes with `POST /api/app/asks/<id>/close` and `{"by":"tap"}`.

On a fresh throwaway instance `unavailable` is `["memory","delegations"]`. The
page then ends with "Turned off, so not checked: memory, delegations." That is correct, not a fault. With a memory upstream it lists only
`delegations`.

## Gotchas

- The age on a card reads "just now" for anything under an hour, so ordering
  checks must use the order of cards, not the label.
- The memory cards ("Memory can't save N exchanges", with **Try again**, **Drop
  them** and **Open the Memory page**) only appear when memory is on.
- Delegation items need a delegation setup; see [delegation.md](delegation.md).
