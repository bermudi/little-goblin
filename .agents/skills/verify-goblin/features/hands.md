# Hands: pair a computer, run commands, use its screen

Commands and pairing driven 2026-12-29 for #1397, with a hand on this machine.

## Start an instance with hands on

Hands are off by default. Pick a free port and add both settings to the
throwaway config, then restart:

```sh
bun scripts/build-hand.ts      # writes the Windows program; the page refuses to pair without it
setsid bun run try <name>
sed -i '0,/{/s//{\n  "hands": { "port": 18790, "publicUrl": "http:\/\/127.0.0.1:18790" },\n  "ruleOfTwo": { "enforce": false },/' \
  /tmp/goblin-verify/<name>/goblin.json5
setsid bun run try restart <name>
```

With `ruleOfTwo` on, `run` and `get` are refused on purpose, and so is screen
`act` after the first `look`.

## Pair and run

1. Settings → **Computers** → **Add a computer**. The page shows a PowerShell
   line. The code is the last part of its `/hand/install/<code>` address.
2. Pair a hand from the checkout. Give it its own home, never yours:

   ```sh
   D=$(mktemp -d); mkdir "$D/home"
   export HOME="$D/home" XDG_STATE_HOME="$D/state"   # in a subshell
   bun hand/main.ts pair http://127.0.0.1:18790 <code> --name laptop
   bun hand/main.ts run
   ```

3. The page reads **laptop is connected.** and lists it as **Online**.
4. In a new side chat, send
   `[tool hand {"action":"run","hand":"laptop","command":"echo hi"}]`.
   The hand prints one `call … exit=0` line.

A command runs as the user who started the hand, so keep it harmless.

## Screen

Screen control exists only on Windows. Two ways to check it:

- **The app's card on this machine:** connect a stand-in hand, a small
  WebSocket client that speaks `src/hand-protocol.ts` and says
  `screen: true` in its hello. Then send
  `[tool hand_screen {"action":"start","hand":"<name>","reason":"Check the invoice"}]`.
  It proves the server and the app, not Windows. The seeded fake model has no
  `hand_screen` tool, because the tool needs a model that takes images in tool
  results. Point the throwaway config at a local scripted Responses API
  provider with an image-capable catalog model id, such as `gpt-6-luna`.
- **Real Windows:** a CI runner has a desktop. Push a scratch branch whose
  only workflow runs your own test or script on `windows-latest`, as the
  `hand-windows` job does. Delete the branch after.

## Clean up

Stop the hand by its process id, run `bun run try down <name>`, and trash
`goblin-hand.exe` from the checkout root.
