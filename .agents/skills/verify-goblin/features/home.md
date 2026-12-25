# Home screen

## Sub-features

The start page, a mark on each chat (needs you, new reply, working), side chats under Little Goblin, the Active section, and Goblin's face with its panel, which also shows subagents.

## How to get to it (user POV)

Open the app: it shows Little Goblin's main chat (the Rolling chat). On a desktop the list is the left column; on a phone press Back once.

## Driving it with agent-browser

```sh
DB="$HOME_DIR/state/goblin.sqlite"
rows() { ab eval 'JSON.stringify([...document.querySelectorAll(".rail-body .conv")].filter(r => r.offsetParent !== null).map(r => (r.dataset.mark || "-") + " | " + r.innerText.replace(/\n/g, " / ").slice(0, 80)), null, 1)'; }
ab set viewport 1280 800; ab open "$URL"
ab get url                                              # ends in /app/rolling
for t in alpha beta; do
  ab click 'button[aria-label="New side chat"]'
  ab fill '[aria-label="Message draft"]' "$t"; ab click 'button[aria-label="Send"]'
  ab wait --text "verify-reply: $t"
done
sqlite3 -readonly "$DB" 'select title, read_seq from conversations'   # 2: read on screen
```

Working, then a new reply. `[slow]` streams for 16 s, so leave the chat while it runs:

```sh
ab fill '[aria-label="Message draft"]' '[slow] gamma'; ab click 'button[aria-label="Send"]'
ab wait 600; ab click '.rail-body a[href="/app/rolling"]'
rows                    # the side chat under Little Goblin, "working | Working / ..."
ab wait 17000; rows     # "new | New reply / ..."
```

Open the chat: its dot goes away on every device, and `read_seq` moves. The row stays where it is until you leave it.

Needs you. Mail is off here, so write the draft (a fake one, to an `example.com` address) into the throwaway database. With a chat's id as `target` the chat gets the `!`; with `dm:1` it is a row of its own that opens `/app/programs`:

```sh
ID=$(sqlite3 -readonly "$DB" "select id from conversations where title like '%alpha'")
sqlite3 "$DB" "insert into mail_outbox (to_json, subject, body, target, status, created_at, expires_at) values
  ('[\"shop@example.com\"]', 'Order the light', 'x', '$ID', 'pending', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day')),
  ('[\"bank@example.com\"]', 'Ask about the fee', 'x', 'dm:1', 'pending', strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now','+1 day'))"
ab wait 1500; rows
ab eval 'document.querySelector(".goblin-panel-toggle").getAttribute("aria-label")'   # Little Goblin, 2 need you
sqlite3 "$DB" "update mail_outbox set status = 'discarded'"                           # both rows lose the mark
```

A subagent: send `[agent find a hotel]` in `alpha`, then open the child from the Goblin panel and send `[slow] more` there. From any other chat, `alpha` is "working" and the child has no row of its own. The panel shows it under `alpha`, with "Waiting on 1 subagent".

Questions: send `[ask When should the nudge fire?|9:00|11:00]` in an ordinary chat. The question card appears outside Worked and the chat gets the amber `!` with `Asks: When should the nudge fire?`. Tap a choice to send the `[ask]` answer and close it; reopen another question and choose **No answer needed** to close without a message; the next message in that chat carries one `[The operator closed your question …]` line to the model (`model-requests.jsonl`), and the one after adds no second line. Type in **Your answer** and press Enter to send a typed `[ask]` answer. For the context line, send `[tool ask {"action":"open","context":"On 21 Dec you asked for a nudge.","question":"When should the nudge fire?","options":["9:00","11:00"]}]`. Finally send `[ask-close <id>]` in the newest roll to close a question asked in an older roll.

An older roll: make a second roll ([rolling.md](rolling.md)), open an ordinary chat, then set the first roll's `read_seq` to 0. The Little Goblin row gets the dot and opens that roll.

Phone: `ab set viewport 390 844`. A fresh `$URL` shows Little Goblin's main chat, Back shows the list, and a reload there stays on the list.

Side chats: chats that are not part of another bot show under Little Goblin. The `Side chats` chevron (`button[aria-label="Side chats"]`, `aria-expanded`) folds and opens them. Opening Little Goblin's main chat or a side chat opens them; opening another bot folds them. While folded, the Little Goblin row carries the most urgent side-chat mark, with a line such as `New reply in alpha` or `Working in gamma`.

Convert a side chat: open it, open the menu in its title, choose **Convert to bot…**, enter a name, and confirm. Its row moves to **Bots**. Click the row to open the same conversation and see the bot in the right panel. The chat header and panel both have **Bot page**. Open `/app/b/<bot-id>` for Settings or `/app/b/<bot-id>/memory` for Memory. Settings saves the bot name, default model, thinking level and instructions; changes apply to fresh conversations. **Move back to Little Goblin** returns the chat to Little Goblin’s side chats with the same URL and transcript. Branching from the bot chat adds a bot side chat and hides **Move back to Little Goblin**. Expand a bot row and choose **New side chat** to stage a bot chat; its first send creates the chat under that bot.

On **Bot page**, edit Instructions, then switch to Memory and back: the draft stays. Choose **Open main chat** or use browser Back to leave: the app asks before discarding the edit. Keep it once and discard it once. While Save is in progress, the fields do not accept more edits.

Stage separate side chats for two bots and type a different draft in each. Use browser Back and Forward to confirm that each bot keeps its draft. Open an older unmarked bot side chat: its row stays visible even when the list has more than five rows.

The **Bots** section always appears, even before the first bot. In the rail, click the **+** on the **Bots** label. In the **New bot** dialog, enter `[bot Inventory|Track the stockroom.]` and send. The fake model calls the real `bot` tool. The proposal appears in the chat as a card titled **New bot “Inventory”**, marked pending, and in Needs you. Approve it and check that Inventory's main chat is empty and has a folder on its **Bot page**. Submit another proposal and decline it; its bot must not appear.

For an upgrade case, first send a normal message and wait for the reply. On this throwaway instance only, remove the `bot-tool` entry from its saved prompt sources to stand in for an older release. The box asks you to choose **New conversation** and keeps the request. Check that no message or chat was created, then choose **New conversation** from the main chat's context gauge and send the same draft again.

Little Goblin's bot page is `/app/b/little-goblin`; its Settings, Status, Memory, Skills and Log tabs link to the app defaults, operator files and existing profile pages. A bot name another bot uses (trimmed, any capitals, including Little Goblin) is refused with `A bot with this name already exists`; the bot keeps its settings.

Lost line: see [live.md](live.md). The marks turn grey.

Proof: the `rows` output and a screenshot for each state, in both themes (`ab set media light`), and the `read_seq` values.

## Gotchas

On a phone the page also holds a hidden copy of the sidebar. Use `.chatlist-screen` there and `.rail-body` on a desktop.
A `target` that is not a conversation address makes the Attention list fail: the face then shows `?`.
Opening the URL that is already open is a reload, so it does not prove the start page. Go to another page first.
