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
