# Browser sign-in verification for #1017

## Build the isolated image

When the operator authorizes image verification, build only this separate tag from the repository root:

```sh
podman build -t localhost/goblin-desktop-verify:1017 -f deploy/desktop/Containerfile deploy/desktop
```

Do not use or replace `localhost/goblin-desktop:<version>`. The image carries a root-owned managed Chromium policy with JavaScript and network prediction disabled. The launcher refuses to start Chromium if either value is missing, changed, or writable by group or other users.

## Throwaway instance

Create a named throwaway instance with its own `GOBLIN_HOME` under `/tmp`, a fake model, and desktop image `localhost/goblin-desktop-verify:1017`. Do not copy or mount the operator's home, Pass session, browser profile, Telegram state, or live service socket. Use the normal throwaway-instance cleanup flow.

Run a local Bun site on loopback only. Keep `throwaway-user` and `throwaway-password` in server memory. It serves a plain login form, a 2FA page, a JavaScript-only login page, a changed-action form, and an extra-hidden-field form. No route contacts an external service.

## Network containment for the live proof

The browser proof must run in an outer network namespace with only loopback. Start loopback, verify the address and empty route table, and launch the gated test under the memory cap:

```sh
GOBLIN_BROWSER_CHANNEL_LIVE=1 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 unshare -Urn --map-root-user sh -c 'ip link set lo up && exec bun test --timeout 600000 src/browser-channel.live.test.ts'
```

Never start Chromium outside this namespace, not even for a one-line probe, a version check with a URL, or a script of your own. Two verifier runs on #1124 did, and only the host proxy stopped them. Three guards enforce this in code. The gated test, and the CDP launcher in `--run-as-current-user` mode, refuse to start when `/proc/self/net/dev` lists any interface other than `lo`. For your own probes, run them through `scripts/contained-browser/run <command>`: it enters a loopback-only namespace and puts `scripts/contained-browser/bin` first on `PATH`, where `chromium`, `chromium-browser` and `google-chrome` refuse outside such a namespace. Start Chromium by name, never as `/usr/bin/chromium`, so the shim applies.

The harness mounts a temporary managed-policy directory over `/etc/chromium` in a nested mount namespace before starting the launcher. Chromium uses a temporary profile, `--disable-background-networking`, `--disable-component-update`, `--disable-extensions`, `--no-first-run`, `--no-default-browser-check`, `--disable-preconnect`, a host-resolver rule, and a local deny-all proxy. The proxy may open upstream connections only to the two loopback fixture ports; it records every other request and never opens an external upstream. The outer namespace has no non-loopback interface or route, so even a bypass attempt cannot leave the test namespace.

The live test builds only the Go launcher. It does not build or start a desktop container, use a real browser profile, contact a real site, or use real credentials.

## Phase 1: exact request bound with JavaScript off

The channel disables script execution on each page and iframe before resuming it. The managed policy also sets `DefaultJavaScriptSetting: 2` and `NetworkPredictionOptions: 2`. Only code-selected requests can pass: exact method, URL, resource type, top/any frame and, for POST, body hash.

The live test records evidence in `/tmp/sidekick-1017/live-evidence/vectors.json` and checks:

1. Inline, external, iframe, `srcdoc`, `javascript:` URL and event-handler scripts do not run. Their WebSocket, service-worker, dedicated/shared worker, fetch, XHR, beacon, keepalive, EventSource, location and WebRTC attempts produce no marker, server request, worker target or STUN packet.
2. All 19 HTML vectors are blocked before an unbound request reaches A or B: link click, A-to-B redirect, meta refresh, image, iframe, stylesheet, CSS import, CSS background, prefetch, preconnect, DNS prefetch, preload, module preload, form submit, object, embed, video poster, audio source and anchor ping.
3. Same-origin `/account/delete?x=1` as image, link click, CSS background and prefetch never reaches A. Raw TCP accepts and request logs are checked.
4. A plain login form is filled through DOM focus and input events. The exact `POST /auth` URL and encoded-body hash are bound before a real mouse click. A must receive exactly one matching POST, return “signed in”, and B must receive nothing.
5. A changed action and an extra hidden successful control cause handover before any value is filled or any POST is sent.
6. A JavaScript-only login page has no accessible plain form with script execution off, so it hands over after the allowed document load without filling or sending.
7. The evidence records the network namespace, proxy-denial log, A/B request logs, and raw TCP accept counts. Off-loopback connection count must be zero.
8. Form filling only runs on an armed top-level page when `Page.getFrameTree` and the DOM root report the exact reviewed document URL. Re-check this before releasing the submit click. Submitter overrides and controls attached through a `form` attribute hand over before credentials are filled. The card reports submission only after the exact POST continues; a denial or timeout hands over.

Any denied request that reaches either fixture server is a failure. Do not convert an unobserved dispatch into a pass: a vector suppressed by browser policy must be recorded as unattempted, with no server request or TCP accept.

## Phase 2: private sign-in card

The computer child calls `request_login` when the current page has one plain
login form. The tool waits while the private card is shown in the app chat
that owns that child. The card shows the page and form-action origins and
matching saved logins. Matching is exact on scheme and host; a subdomain
does not match. HTTP is allowed only on loopback.

1. Use a fake `pass-cli` on `PATH`. Do not run `pass-cli` against a real
   vault. Prove login metadata can be listed without secret fields, saved
   URLs are read through the `urls` field when absent from list output, and
   username, password and TOTP are read through the adapter.
2. For a saved login, tap its card choice. For manual entry, type throwaway
   credentials into the card and leave “Save to Proton Pass” unchecked.
   Prove values do not appear in model input, stored conversation rows,
   other app responses, screenshots, logs, exceptions or child argv.
3. Prove a stale request, another chat, a changed page, or changed form
   is refused before filling. A restart during `filling` must change the
   state to `uncertain`, never retry.
4. For manual save, repeat with the save box checked. The fake CLI must
   receive the new login payload on stdin only, after the exact POST is
   allowed.
5. For a saved TOTP, serve a second plain code form. The second private
   card fetches the code with the fake `item totp`, then fills and submits
   under an exact body binding. SMS, email and push-code pages hand over.
6. Run the gated browser proof from the owning chat. Prove saved login,
   manual login, TOTP and page-change refusal, with no real vault or
   external network access.

`item list` saved-URL behavior, the exact output shape, TOTP metadata and
login-item creation arguments remain unverified against real `pass-cli`.
Do not remove that limit by testing against the operator's vault.
