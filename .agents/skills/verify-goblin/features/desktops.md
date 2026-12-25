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

Add `GOBLIN_TRY_TASK_SECRETS=1` to `try` when the task needs the fake
Proton Pass ([browser-signin.md](browser-signin.md#throwaway-desktop-check)).
The instance trusts its seeded prompt inputs at creation, so a new side
chat can spawn a computer child.

## A child that waits for you

Name the desktop `<name>-shop`, after the throwaway instance — never a
bare shared name such as `shop`. A leftover `goblin-desk-shop` from an
earlier run then cannot be adopted under your desktop's name. Keep
`<name>` short enough that `<name>-shop` fits the 31-character desktop
name limit.

In a new side chat, send these two messages, one at a time:

```text
[tool desktop {"action":"new","name":"<name>-shop"}]
[tool agent {"action":"spawn","type":"computer","desktop":"<name>-shop","task":"[tool ask_operator {\"question\":\"Please sign in, then hand it back.\"}]"}]
```

The child calls `ask_operator` and settles needs-input. A **Browser** card
shows under the spawn's fold: **Waiting for you** and a live picture. For
something to look at, put a page in the desktop's Chromium (setup, not the
path under test):

```sh
podman cp page.html goblin-desk-<name>-shop:/tmp/page.html
podman exec goblin-desk-<name>-shop chmod 644 /tmp/page.html
bun .agents/skills/verify-goblin/scripts/desktop-page.ts <name> <name>-shop file:///tmp/page.html
```

`<name>` is the throwaway instance name. `desktop-page.ts` opens the page
through the browser channel only on the container that instance created
for the desktop — its log must show `desktop created` or
`desktop recreated`, not an adoption; it refuses a pre-existing container.
`goblin-launch chromium` now refuses. Never start Chromium on the host.

## Computer child with the fake model

Spawn a background child that calls `request_login` in a new side chat:

```text
[tool agent {"action":"spawn","type":"computer","desktop":"<name>-shop","background":true,"task":"[tool request_login {}]"}]
```

The built-in fake model runs that one marker and settles the child when
the tool returns. For a second tool call or a delayed settle, run
`scripts/login-model-proxy.ts` in front of the fake model; see
[browser-signin.md](browser-signin.md#model-steps).

## cua-driver session

`cua-driver` sessions are named after the desktop and expire when idle.
Then `inspect` and `act` fail and `state/goblin.log` has:

```text
session has ended; tool call 'list_windows' was rejected. Call start_session with session '<desktop>' ...
```

Check with `rg 'session has ended' "$HOME_DIR/state/goblin.log"`. Revive
before spawning a child, or after that line:

```sh
bun .agents/skills/verify-goblin/scripts/desktop-session.ts <name> <desktop>
```

## Lease expiry

On the throwaway DB only (`$HOME_DIR/state/goblin.sqlite`), expire a
desktop lease without waiting the ten-minute TTL:

```sh
sqlite3 "$HOME_DIR/state/goblin.sqlite" \
  "UPDATE desktops SET lease_expires_at = 1 WHERE name = '<name>-shop'"
```

Check `select name, lease_kind, lease_id, lease_expires_at from desktops`.
This is the same state a natural expiry makes. Set it while the child
still runs to test authority loss at the next claim or settlement.

## Drive

- **Open preview** puts the desktop beside the chat where the Goblin
  panel was. On a phone width it fills the screen.
- In view mode a click and keys do nothing in the desktop. Check with
  `podman exec --user desk -e DISPLAY=:99 goblin-desk-<name>-shop xdotool getmouselocation`.
- **Take control of the browser** shows **You have control**. A click
  moves the desktop's pointer. Type with `agent-browser press <key>`:
  `keyboard type` writes into the app's last text field, not the canvas.
- While you have control, make the child act
  (`[tool agent {"action":"send","id":"<child>","text":"[tool inspect {}]"}]`):
  goblin.log has `desktop refused … controlled by operator`. The child's
  report marks the parent chat, so the rule-of-two gate refuses `agent` there.
  For this step only, add `"ruleOfTwo": { "enforce": false }` to the throwaway
  `goblin.json5`, run `try restart`, and remove it afterwards.
- **Done, hand back** closes the control stream (code 4001), clears the
  lease, and posts `[desktop <name>-shop] The operator took control …` to the
  parent chat.

## Evidence beside the screen

- `sqlite3 -readonly state/goblin.sqlite "select name, lease_kind from desktops"`
- goblin.log: `desktop lease … holder operator`, `desktop stream opened/closed`,
  `desktop return notice recorded`.
- `podman exec goblin-desk-<name>-shop pgrep -c x11vnc` equals the open viewers,
  and is 0 after the browser closes.

## Cleanup

`bun run try down <name>` stops goblin and the fake model and trashes
the home. It leaves the desktop container and any verify image:

```sh
podman rm -f goblin-desk-<desktop>
podman rmi localhost/goblin-desktop-verify:<issue>
```

Never remove `localhost/goblin-desktop:<n>` or a container you did not
create.
