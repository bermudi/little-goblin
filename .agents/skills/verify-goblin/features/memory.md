# Memories

## Sub-features

The Memories page: a health line, a card for exchanges that could not be saved,
a **Recent saves** list with a filter, one saved exchange with its facts and
**Forget this**, and **Nothing kept** (chats whose exchanges memory decided
not to keep). Source: `GET /api/app/memory/{status,documents,saves}`,
`POST /api/app/memory/blocked`, `DELETE /api/app/memory/documents/<id>`,
`POST /api/app/memory/forget-thread`.

Labels come from `app/src/MemoryView.tsx`. The API recipes and the page were run on
a throwaway instance against the fake upstream below.

## How to get to it (user POV)

Goblin's face → the panel's profile links (**Settings**, **Status**, **Memory**,
**Skills**, **Log**) → **Memory**. The page header reads **Memories**. Direct: `${URL}memory`.
With memory off the page shows **Memory is off** and no list.

## A throwaway instance has no memory stack, but it can have a fake one

[`fake-hindsight.ts`](../scripts/fake-hindsight.ts) is a small stand-in for the
Hindsight upstream. It keeps saved exchanges in memory, lists them, returns them
on recall, deletes them, and can be told to refuse saves. It proves Goblin's side
only (queue, status, browse, forget). It proves nothing about Hindsight itself.

```sh
bun run try mem-1
HOME_DIR=/tmp/goblin-verify/mem-1
bun --no-env-file .agents/skills/verify-goblin/scripts/fake-hindsight.ts "$HOME_DIR/hindsight-port" verify &
echo $! > "$HOME_DIR/hindsight.pid"        # stop it later: kill "$(cat "$HOME_DIR/hindsight.pid")"
sleep 1; HP=$(cat "$HOME_DIR/hindsight-port")
jq --arg u "http://127.0.0.1:$HP" '.memory={baseUrl:$u,bankId:"verify"}' "$HOME_DIR/goblin.json5" > "$HOME_DIR/cfg.tmp" \
  && cat "$HOME_DIR/cfg.tmp" > "$HOME_DIR/goblin.json5"
bun run try restart mem-1                  # keeps the home; memory is now on
BASE=$(bun run --silent try url mem-1 | sed 's#/app/$##')
curl -sS "$BASE/api/app/memory/status" | jq -c '{state,queued,blocked}'
```

Stop the fake with `kill`, never `pkill -f`. `try down` does not stop it.

## Driving it

1. Send a normal message in a new chat (recipe in [voice.md](voice.md#driving-it-with-curl)),
   wait about 10 s. The exchange is saved after the turn: `status` goes
   `pending`, then `healthy` with `completed: 1`.
   `curl -sS localhost:$HP/fixture/documents` lists what the fake received.
2. `curl -sS "$BASE/api/app/memory/documents"` lists it (`conversationName` is
   the chat title). `.../documents/<url-encoded id>` returns `originalText` and `facts`.
   `/api/app/memory/saves` returns `kept` and `nothingKept`.
3. Forget: `curl -sS -X DELETE "$BASE/api/app/memory/documents/<encoded id>"`
   returns `{"ok":true,…}`. In the page, **Forget this** asks first
   ("Forget this exchange?") and then **Forget**.

### Making memory fail

- Refused saves: `curl -sS -X POST "localhost:$HP/fixture/fail?status=401"`, then send
  a message. After about 10 s `status` is `degraded`, `blocked` is 1 and
  `blockedCauses` names `Hindsight http failure (HTTP 401)`. The page shows
  **Memory can't save**, with **Try again** and **Drop them**; Attention shows the same
  card. With `status=500` the save is not blocked: `state` is `pending`, `queued` is 1, it keeps
  retrying, Attention shows `memory-outage`, and the page reads **Memory can't reach its
  service**.
- Heal and retry: `curl -sS -X POST "localhost:$HP/fixture/ok"`, then **Try again**
  (`POST /api/app/memory/blocked` with `{"action":"retry"}`). `blocked` returns to 0.
  `{"action":"dismiss"}` is **Drop them**.
- Outage and recall failure: `kill "$(cat "$HOME_DIR/hindsight.pid")"` and send a
  message. Attention then has `memory-recall` ("Memory can't recall") and
  `memory-outage` ("Memory can't reach its service"). The page reads **Memory can't
  recall**. They clear on their own once an upstream answers again.

## Gotchas

- Memory is off on a plain throwaway instance: `state` is `disabled`.
- The fake keeps its data only in its own process. If you kill it, saved exchanges are gone.
- The `retry` block in `status` is only set after a retry; it is `null` before.
