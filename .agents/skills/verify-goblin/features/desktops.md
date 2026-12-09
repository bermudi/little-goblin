# Live desktop: Browser card, side pane, take control

Driven 2026-12-08 for #863.

## Image

Never build `localhost/goblin-desktop:<n>`: that tag is the operator's.
Build the checkout's image under a verify tag, start with desktops on,
point the instance at it, and restart:

```sh
podman build -t localhost/goblin-desktop-verify:<issue> deploy/desktop
GOBLIN_TRY_DESKTOPS=1 setsid bun run try <name>
sed -i 's|  "desktops": {}|  "desktops": { "image": "localhost/goblin-desktop-verify:<issue>" }|' \
  /tmp/goblin-verify/<name>/goblin.json5
setsid bun run try restart <name>
```

## A child that waits for you

In a new side chat, send these two messages, one at a time:

```text
[tool desktop {"action":"new","name":"shop"}]
[tool agent {"action":"spawn","type":"computer","desktop":"shop","task":"[tool ask_operator {\"question\":\"Please sign in, then hand it back.\"}]"}]
```

The child calls `ask_operator` and settles needs-input. A **Browser** card
shows under the spawn's fold: **Waiting for you** and a live picture. For
something to look at, put a page in the desktop's Chromium (setup, not the
path under test):

```sh
podman cp page.html goblin-desk-shop:/tmp/page.html
podman exec goblin-desk-shop chmod 644 /tmp/page.html
podman exec goblin-desk-shop goblin-launch chromium file:///tmp/page.html
```

## Drive

- **Open preview** puts the desktop beside the chat where the Goblin
  panel was. On a phone width it fills the screen.
- In view mode a click and keys do nothing in the desktop. Check with
  `podman exec --user desk -e DISPLAY=:99 goblin-desk-shop xdotool getmouselocation`.
- **Take control of the browser** shows **You have control**. A click
  moves the desktop's pointer. Type with `agent-browser press <key>`:
  `keyboard type` writes into the app's last text field, not the canvas.
- While you have control, make the child act
  (`[tool agent {"action":"send","id":"<child>","text":"[tool inspect {}]"}]`):
  goblin.log has `desktop refused … controlled by operator`.
- **Done, hand back** closes the control stream (code 4001), clears the
  lease, and posts `[desktop shop] The operator took control …` to the
  parent chat.

## Evidence beside the screen

- `sqlite3 -readonly state/goblin.sqlite "select name, lease_kind from desktops"`
- goblin.log: `desktop lease … holder operator`, `desktop stream opened/closed`,
  `desktop return notice recorded`.
- `podman exec goblin-desk-shop pgrep -c x11vnc` equals the open viewers,
  and is 0 after the browser closes.
