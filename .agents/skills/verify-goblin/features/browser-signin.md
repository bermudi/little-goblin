# Browser sign-in verification for #1017

## Build

Run from the repository root:

```sh
podman build -t localhost/goblin-desktop-verify:1017 -f deploy/desktop/Containerfile deploy/desktop
```

Never use or replace `localhost/goblin-desktop:<version>`. This feature build is separate from the operator's image.

## Throwaway instance

Create a named throwaway instance with its own `GOBLIN_HOME` under `/tmp`, the fake model, and desktop image set to `localhost/goblin-desktop-verify:1017`. Do not copy or mount the operator's home, Pass session, browser profile, Telegram state, or live service socket. Delete the instance only with the normal throwaway-instance cleanup flow.

Run a local Bun site on loopback. Keep username `throwaway-user` and password `throwaway-password` in server memory only. It serves a plain login form, a 2FA page, and a variant whose form action can be changed before submit. It must not contact any external service.

## Phase 1: exact request bound

The code-only live test is gated. Run it with:

```sh
GOBLIN_BROWSER_CHANNEL_LIVE=1 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 bun test src/browser-channel.live.test.ts
```

It builds only the Go launcher, starts headless Chromium directly on this host with a temporary profile, and serves both targets on loopback. It does not build or start a desktop container and does not use real browser state or credentials.

1. Launch the local login page through the desktop.
2. Confirm the channel bounds the initial top-level `GET` to the exact URL. That page has no subresources.
3. Attempt an unlisted same-origin GET, a changed query, a subframe request, and a redirect to another URL. Confirm each is stopped before the server receives it and the child stops for takeover.
4. Bind the exact form `POST` URL and SHA-256 of the exact encoded body for this step. Fill and submit the throwaway form.
5. Confirm the server receives precisely that one POST and replies `signed in`; confirm no other request is received.
6. Repeat after changing the action URL or a field value. Confirm the POST is denied before dispatch and the server receives nothing.

Record the vector, whether CDP paused it, the decision, server log evidence, and takeover evidence. A denied request received by either server is a failure.

## Phase 2 placeholder: sign-in card

Not implemented in phase 1. When added, verify the card in the owning app chat; confirm it binds the session, origin, frame, document, fields, form and submission origin; confirm credentials never appear in model input, chat rows, screenshots, logs, or command arguments. Verify stale bindings refuse the fill and stop for takeover.
