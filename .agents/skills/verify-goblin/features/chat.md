# Chat

## Sub-features

Send a message, stream a reply, list the conversation in the rail.

## How to get to it (user POV)

The app opens in the [Rolling chat](rolling.md), including at phone widths. On a phone, press **Back to chats** to see the list; select a conversation or **New side chat** to open a composer. On a desktop, **New side chat** is above the list. Type in the composer and press Send.

## Driving it with agent-browser

On a phone, press **Back to chats** first. Use the snapshot ref for the
visible **New side chat** button; the CSS selector can match a hidden copy.

```sh
ab snapshot -i
ab click @eN  # Replace @eN with the ref for New side chat.
ab fill '[aria-label="Message draft"]' 'hello'
ab click 'button[aria-label="Send"]'
ab wait --text 'verify-reply: hello'
sqlite3 -readonly "$HOME_DIR/state/goblin.sqlite" 'select count(*) from conversations'
```

Proof: the reply is on screen, the conversation is in the rail, the meta line names `fake/verify-model`, the row exists, and `fake-model.log` has a `POST /v1/chat/completions`.

A fresh instance has one model. Add a second one first: Settings → Models →
**+ Add custom model**, `fake/other-model`. Then, before sending, open the model
picker and choose it. The control
is for this chat, not the app default. Send a message and verify the new
conversation uses that model; Settings > Models > Default models > App chats
must still show its prior value. An untouched composer must still use the
current default.

### Which chat the message box writes to

Every chat but a main chat has a label on the box's top edge
(`.composer-place`) and a dashed edge. Expect "Side chat" in a side chat,
"Side chat with <bot>" in a custom bot's side chat, "New side chat" before
the first send, "Archived chat" and "Subagent chat". Little Goblin's main
chat and a bot's main chat have no label. Type text and check that the label
stays.

### Context overflow

Drive the overflow rail (overflow, compaction, resume) with no real model.
A marker in the last message makes the fake model answer an agent turn with a
context-length error. A turn counts as an agent turn when its request lists
tools. Side calls such as the chat title are not hit.

- `[overflow-once]`: the first turn with that exact message overflows.
  Goblin compacts and resumes, and the resumed turn gets a normal reply.
- `[overflow]`: every turn overflows. Goblin compacts once, overflows again,
  and ends with a notice that the context window is still full.

Compaction needs old history to fold: it keeps the newest ~10,000 tokens
verbatim. In a fresh chat, send one long message first (about 60,000
characters), then a short one, then the marker. Without that, the log says
`compaction skipped … nothing worth compacting` and the turn fails. With no
browser, send each message with `POST /api/app/chat` (recipe in
[voice.md](voice.md#driving-it-with-curl)) and wait a few seconds between them.

```sh
LONG=$(head -c 60000 /dev/zero | tr '\0' 'x' | fold -w 80 | head -c 60000)
# send "$LONG", then "second", then "third [overflow-once]"
```

Proof for `[overflow-once]`: `goblin.log` has `context overflow — compacting
and resuming turn`, `history compacted` and a later reply. In `turn_runs` the
first run is `error` and `undelivered` and the resumed run is `completed`. The
chat shows the reply to the marker message. Proof for `[overflow]`: the chat
gets a system notice `context window still full after compacting once`.

While compacting, the fake model answers any request that carries Goblin's
compaction instruction with a five-heading summary that passes the audit (only
the overflow path was driven; "Compact now" was not). The fake cannot fail a summary on purpose,
cannot act as a fallback model, and no route injects a journal write fault.

### Actions in a marked chat

The fake's shell output counts as outside content, so the rule-of-two gate
refuses the second `bash` and the `send_file` in `[sent-media]`, `[work]` and
`[long]`. For those three, set `"ruleOfTwo": { "enforce": false }` in
`$HOME_DIR/goblin.json5` and run `bun run try restart <name>`.

### Sent files

Send `[sent-media]` and wait for `verify-sent-media: sent both copies`.
The app should show two `verify-sent-media.txt` download buttons. Each
follows the closed tool activity that sent it, with `First copy.` and
`Second copy.` on opposite sides of `Sending another copy.`. Click either
button to download the file, then reload and check the order again.

Send the marker again in the same chat. There should now be four buttons,
two per reply, even though the fake model reuses its tool call IDs.

### Quotes

Send `Quote check: the benchmark is on Friday`. Type `Before after` in the
next draft and put the caret between the words. Drag across some of
Goblin's reply and release. **Quote** appears below the selection; if the
selection is near the bottom edge of the transcript, the button gets its
own row below it. On touch, adjust a selection at the bottom edge: the
transcript must not move to make room until the selection settles.
Click **Quote**: the chip goes between the two words and
no comment field opens. Click the chip text, then **Go to message** to
return to the source. Click the chip's **Add quote comment** pencil, type
`Which benchmark?`, and save. Reload and verify the chip and comment are
still there, with the comment field closed.

Send. The transcript shows a normal blockquote, not a chip. The fake
model's reply echoes `[quoting Goblin's earlier reply]`, the quote, and the
comment, in that order between `Before` and `after`.

Paste a copied quote into an edit of a sent message. Open its comment,
press Enter to add a line, then press Escape. The comment closes but the
message edit and its unsaved text stay open.

### Working reply

Send `[work]`. The waiting card shows a timer and Thinking. The live fold
shows the newest thought and running call. Reload during work and check
the timer continues. `Between calls.` is followed by 4 seconds of silence.
Check that Thinking shows under it during the silence. The line between
calls uses the present tense. Check that the final reply has a Worked timer
and closed activity folds. Repeat on
phone width. Send `[think]` and check the settled reply has no timer.

### Steering

Turn the rule of two off first ("Actions in a marked chat" says how), or the
later commands are blocked.

Send `[work]`. While it runs, type `[work] steer check` in the composer and
press **Send**. A right-aligned bubble appears after the work with the label
`Steer · waiting to be read` and its edit and remove controls; no Copy /
Branch footer sits between the work and the bubble. When Goblin takes it, the
label becomes `Steer` inside the reply, between the work before and after it.
After the turn ends, the work after it is headed `Continued for`. Reload and
check the bubble stays in place. In a new side chat, send `[work]`, steer
`[slow] stop check`, wait for the `Steer` label, then press **Stop**: the
Stopped record shows the bubble where it landed.

### Return before confirmation

Hold the successful response to POST `/api/app/chat` in the browser.
Open another chat and return in the same tab. The draft stays visible
with Send disabled. Append text and release the response. Only the new
text should remain, including after reload. Check for one user event
and one reply. Repeat with the first message in a new chat.

### Dropped connection

Before sending, use `set offline on` and press Send. Check that the draft
remains and the app says it could not confirm delivery. Use `set offline off`,
check the chat, then send if the message is missing. Verify one user event
and one reply. Repeat in an existing chat.

For a lost confirmation, let the server accept the first message but
drop the 202 response in the browser. Hold the event connection and
fail history reads until the reply is saved. Restore reads and release
the connection. The saved exchange should appear without another POST.
The warning and draft stay available for the operator to check.

At phone width, repeat with a side chat. Leave and return before dropping
the confirmation. Verify the warning, draft and one POST. For an empty
Rolling chat, let the new chat appear before dropping the confirmation.
The warning should stay with the chat until the next accepted send.

Hold a history response across **Save and resend**. Release it after the
edited reply appears. Only the corrected exchange should be visible.

To fail only the first send of a new chat, use
`network route "**/api/app/chat" --abort` before you press Send. The chat
opens with the text back in its composer. Reload: the text stays. Run
`network unroute` and send: one chat, one user event.

Editing a message that has later messages asks first; press **Edit anyway**.
Edit a sent message, use `set offline on` and press **Save and resend**. The
edit box stays open with the new text. Use `set offline off` and save again:
the message is replaced once. Open the same chat in a second browser
session and retry the answer there. Check that the first session shows
one revised message and one reply after the retry settles.

`set offline on` does not cut a stream that is already open. Put a small
TCP proxy in front of the instance, open the app through the proxy's port,
and destroy its sockets to cut the connection.

Send `[slow]` and cut after about 4 seconds. No error shows; after 3 more
seconds "Reconnecting. This chat may be behind." shows above the composer.
Restore while the reply still runs: each word shows once. Do it again and
wake the page while still offline with `document.dispatchEvent(new Event("visibilitychange"))`, then restore after the turn ended (16 seconds): within about 3 seconds the full
reply shows, the timer and the line are gone, and no error is left.

A fast turn can end while the event connection is away (#1123). Use an HTTP
proxy that cuts `/events` just before it forwards the POST to
`/api/app/chat`, then refuses connections for 4 seconds. Also hold the first
`/events` request of a new side chat for 3 seconds. In both cases the reply
shows and **Stop** goes away soon after the connection returns, with no reload.

To miss a rewind, send two messages through the proxy, then cut its sockets
and refuse new ones. In a second session, retry or edit the last message.
Let the proxy connect again: the first session shows each question once, in
order, with only the new answer. Repeat with `[slow]` in the edit and let the
proxy connect while the new answer still runs.

## Gotchas

The fake model takes the rail title from its own reply, so the title starts with `verify-reply:`. Tool calls can be exercised through the markers: `[agent <task>]`, `[delegate <harness> <cwd> <task>]`, `[post <text>]` (see [posts.md](posts.md)) — see [delegation.md](delegation.md).

To test Stop or a failed turn, put `[slow]` in the message (one word every 400ms, so there's time to press Stop) or `[fail]` (a few words, then the connection breaks). The fake checks the last user-role message as goblin sends it, and an unlanded-turn record from a previous turn quotes that turn's text. So after a `[slow]` turn is stopped, a `[fail]` turn also streams slowly before it fails.

`[quota]` ends the turn with a used-up quota: the Failed record says "Try again after" and a time 3 hours ahead, with the date if that is tomorrow. Use a new side chat after it, because its record quotes the marker. `[quota <model-id>]` refuses only requests whose body `model` is that id; another model in the fallback list still replies normally.

To keep a turn busy until Stop, send `[hold]` and wait for **Stop** to appear. Type a draft to show the **Queue** and **Send** controls. Clear the draft to bring **Stop** back, then press it. A later message in the same chat can hold again because it quotes the stopped turn; start a new side chat for a normal reply.

To watch a long reply stream after tool calls, put `[long]` in the message: two `bash` calls a second apart, then a reply several screens long, one line every 60ms. It starts with `verify-long: the head of the answer` and ends with `verify-long: the tail of the answer`.
The live line stays under the text until the reply ends.

`agent-browser fill` on the composer (`[aria-label="Message draft"]`) puts its text in front of the draft that is already there; it does not replace the draft (2026-11-26). Send from an empty composer, or read the composer's text before you rely on it.

### Long Worked list

An open "Worked" list is capped at 40vh and scrolls inside itself (#936). The fake model stops at two calls per turn, which is below the cap. To see the cap, open the fold and copy a row inside the page: clone a `li`, set `data-fill="copy"` on the copy, label it "a copy made in the page", and insert the copies before the first row so the real calls stay at the end. Check `ul.clientHeight` against `0.4 * innerHeight`.

`agent-browser mouse wheel` moved nothing on this page, the chat included (2026-11-25). To scroll the list, click a row inside it and press PageDown.

To check that the list follows new calls, arm the copies before the send: a `MutationObserver` opens the new fold and fills its list as soon as the first call's row appears. Fill until the list overflows by more than 48 px, or "at the end" and "scrolled up" read the same.
