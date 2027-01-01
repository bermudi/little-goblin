# Shapes

## Sub-features

Goblin calls the `shape` tool; a card shows on its reply and a row under "Shapes" in the chat list. Both open the shape full screen at `/app/s/<id>`, below a bar with "Back to chat" and a delete button.

## Driving it with agent-browser

The home already has the feed page at `skills/feed/feed.html`. Send one message:

```sh
ab fill '[aria-label="Message draft"]' '[tool shape {"action":"create","id":"feed","name":"Feed","page_path":"skills/feed/feed.html","data":{"title":"Your evening","posts":[{"id":"a","title":"A post","text":"Some words.","why":"From your goals","choices":[{"label":"Start now","say":"Help me start."},{"label":"Move to tomorrow"}]}]}}]'
ab click 'button[aria-label="Send"]'
ab wait '.shape-card'
ab click '.shape-card'
ab snapshot -i            # buttons inside the frame have refs too
```

- "Move to tomorrow", then "Undo": `sqlite3 -readonly "$HOME_DIR/state/goblin.sqlite" 'select saved from shapes'` gains and loses `did:a`.
- "Start now": goes to `/app/rolling` with the text in the message box, not sent.
- Send `[tool shape {"action":"update","id":"feed","data":{"title":"Later"}}]` through `POST /api/app/chat` while the shape is open: the title changes in place.

## Gotchas

- The seeded feed page is trusted by exact bytes. A clean chat can create from, read and update it. Reading a skill through `bash` marks the chat and then an update is refused, because a throwaway home enforces the Rule of Two. A changed copy or a page loaded from another file still counts as unknown. Start a new conversation first.
- To check the frame, write a page into `$HOME_DIR/workspace/` that tries `fetch`, `parent.document` and `location.href` against a local listener. The listener must get nothing.
