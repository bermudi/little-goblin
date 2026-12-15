# Browser sign-in verification for #1017

## JavaScript-on policy

The managed Chromium policy contains `NetworkPredictionOptions: 2`. JavaScript is enabled. The site and its scripts are trusted, including scripts and assets loaded from third parties.

The browser channel pauses only top-frame document requests. It checks the full URL and method against an exact step bound when one is present, and against the reviewed origin after sign-in review. These bounds combine with AND. Every redirect hop is checked before dispatch. A denied top-level document request is failed, the guard is disarmed and Goblin hands over.

Subresources are not pinned. Scripts, fetch, XHR, WebSocket, workers, beacons, CDN assets, and iframe documents may reach other origins. This is an accepted risk: trusted or compromised site code can read the filled password. Cross-origin frames are allowed. Goblin reviews and fills only a form in the page's top frame; a form inside any frame hands over.

The form review binds the top-level session, frame, loader, form, fields and submitter. It checks the effective action against the reviewed origin, including `<base href>` and submitter `formaction`. The effective target must stay in the top frame (`_self`, `_top`, or empty); named or new-window targets hand over. Goblin rechecks identity and target before each credential insertion and before pressing Enter.

## Throwaway live proof

Run only through the contained runner:

```sh
GOBLIN_BROWSER_CHANNEL_LIVE=1 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 scripts/contained-browser/run bun test --timeout 600000 src/browser-channel.live.test.ts
```

The runner creates a loopback-only network namespace and uses a temporary profile, managed policy, host resolver rules, and a proxy that can connect only to the two local fixture servers. Never start Chromium another way or use an operator profile, Pass session, real site, real credentials, live service, Telegram, image or container.

The test evidence is written to `/tmp/sidekick-1017/live-evidence/vectors.json`. It must show:

- Classic POST, JavaScript-handled `fetch` POST, and a form built by script each submit exactly one throwaway credential request to A and show “signed in”.
- Top-level link, redirect hop, meta refresh, script navigation, `window.open`, and form navigation to B are denied before dispatch. B receives zero document requests for these vectors.
- Same-URL replacement, changed form identity, an off-origin action, and a named iframe submission target hand over before unsafe input or submission.
- An iframe document from B and a top-frame login with a B captcha-like iframe are allowed and recorded as accepted risk. B must receive the captcha request.
- Image, fetch and WebSocket requests to B are recorded as accepted risk, not treated as a pin failure.
- Off-loopback connections and routes remain zero.

The browser channel does not attempt to block script or subresource traffic. A denial that reaches B as a top-frame document is a failure. Iframe and other subresource requests reaching B are expected.

## Throwaway desktop check

The contained runner above stays the proof for the browser channel. For
the app-level path, drive a throwaway instance with an isolated desktop
container from the verify image (never host Chromium, the live service,
Telegram, real Proton Pass or a real site). Image, session, lease expiry
and cleanup are in [desktops.md](desktops.md).

Start with both fixtures:

```sh
GOBLIN_TRY_DESKTOPS=1 GOBLIN_TRY_TASK_SECRETS=1 setsid bun run try <name>
```

Set `desktops.image` to the verify tag and restart per
[desktops.md](desktops.md#image). `GOBLIN_TRY_TASK_SECRETS=1` seeds
`taskSecretVaultShareId: "verify-share-1011"` and `fake-task-bin/pass-cli`.
Replace that link with the login fake after the instance is up:

```sh
HOME_DIR=/tmp/goblin-verify/<name>
ln -sfn "$PWD/.agents/skills/verify-goblin/scripts/fake-pass-logins.ts" \
  "$HOME_DIR/fake-task-bin/pass-cli"
```

Write `$HOME_DIR/state/fake-pass-items.json` — `{share_id, id, title,
username, password, urls, has_totp, totp?}` entries on share
`verify-share-1011`, throwaway values, `urls` matching the loopback page.
Use an `id` of 16 to 256 ASCII letters, digits, underscores or hyphens,
such as `plainLoginItem0001`; a short id such as `login-1` is silently
skipped by the saved-login picker.
`state/fake-pass-mode` with `list-fail` or `create-fail` makes that call
exit nonzero (empty is normal). The fake logs argv to
`state/fake-pass-argv.log` and created logins to
`state/fake-pass-created.jsonl`; a login saved through the card is kept
with its generated id, so the next sign-in can list and read it.
A fresh `try` reseeds the link; `try restart` keeps it.

Start the loopback HTTP fixture inside the desktop container. Chromium's
`127.0.0.1` is the container's loopback: a fixture started on the host
shell is unreachable there, and the desktop stays network-disconnected.
Copy the shipped fixture in, run it detached binding `127.0.0.1:<port>`
inside the container, check it from inside, then open its login page.
The fixture (`scripts/login-fixture.py`, python3 standard library only)
serves `/login` with exactly one form: one username input, one password
input, one submit button, and a same-origin `POST /auth` action. The
posted page is a visible signed-in page (`fixture home`, text
`signed in`), which the after-submit `inspect` can see. Pick one
`<port>` and use it in the fake Pass urls above, here, and in the
`desktop-page.ts` URL.

Allocate `<desktop>` on the throwaway instance first, so its container
exists. Use `<name>-shop` as `<desktop>` (see [desktops.md](desktops.md#a-child-that-waits-for-you)),
never a bare shared name:

```sh
podman cp "$PWD/.agents/skills/verify-goblin/scripts/login-fixture.py" "goblin-desk-<desktop>:/tmp/login-fixture.py"
podman exec -d "goblin-desk-<desktop>" python3 /tmp/login-fixture.py <port>
podman exec "goblin-desk-<desktop>" python3 -c 'import urllib.request; urllib.request.urlopen("http://127.0.0.1:<port>/login")'
bun .agents/skills/verify-goblin/scripts/desktop-page.ts <name> <desktop> http://127.0.0.1:<port>/login
```

`<name>` is the throwaway instance name from `bun run try <name>`.
`desktop-page.ts` acts only on the container that instance created for
`<desktop>` — its log must show `desktop created` or `desktop recreated`,
not an adoption — and refuses a pre-existing container. Do not connect the
desktop network to reach a host fixture.

In a new side chat, send:

```text
[tool agent {"action":"spawn","type":"computer","desktop":"<desktop>","background":true,"task":"[tool request_login {}]"}]
```

The built-in fake model runs `request_login` once and the child settles
with its result. For `submitted` + inspect, a delayed settle, a parallel
`request_login` or an inspect after handover, use the scripted proxy.
To catch a card that settles almost at once, first install a
`MutationObserver` in the chat that records the states it sees.

### Model steps

```sh
setsid bun .agents/skills/verify-goblin/scripts/login-model-proxy.ts \
  "$HOME_DIR/login-proxy-port" \
  "http://127.0.0.1:$(cat "$HOME_DIR/fake-port")/v1" \
  "$HOME_DIR/model-bodies.jsonl" "$HOME_DIR/proxy-mode" &
```

Point `providers.fake.baseUrl` in the throwaway `goblin.json5` at
`http://127.0.0.1:$(cat "$HOME_DIR/login-proxy-port")/v1`, then
`bun run try restart <name>`. Write a mode to `$HOME_DIR/proxy-mode`
(empty is the normal flow):

| Mode | Child step after `request_login` |
| --- | --- |
| empty | If `submitted`, wait 8 s, call `inspect`, then report. A terminal outcome reports without `inspect`. |
| `slow-settle` | Same, then wait 8 s after `inspect` before the final report. |
| `inspect-terminal` | Call `inspect` 8 s after any outcome, including `handover` or `dismissed`. |
| `double-login` | The first child call returns two parallel `request_login` calls. |

The proxy matches only computer-child requests whose task contains
`[tool request_login`; every other model request goes to the fake model.
Stop the proxy with its PID; `try down` stops only goblin and the fake
model.
