# Hands dial out, and the screen needs a yes

Operator rulings, 2026-12-29 (#1397), about [hands](../../GLOSSARY.md).

**Context.** Goblin could only work on the computer it runs on. The operator
wants it to work on their other computers too, Windows first, and plans to
move Goblin to a rented server later.

**Decision.**

- **The hand dials out.** It opens one encrypted connection to one public
  address. The other computer needs no open port and no private network.
  Tailscale on every computer was the first proposal and lost: each new
  computer would need an account and a second program. Because the hand knows
  only an address, moving Goblin does not touch the computers.
- **A listener of its own.** Hands connect to a separate loopback port. Only
  that port is made public. The app's port can run in trust mode, where every
  caller is the operator, so it must never share a public address with hands.
- **The operator's normal user.** No administrator rights, on purpose. The
  cost: a hand cannot answer administrator prompts or work on the lock screen.
- **No question per command.** Commands and files run without asking, as
  Goblin's own `bash` does while the [approval gate](rule-of-two.md#off-switch-1172-operator-2026-12-19)
  is off. With the gate on, hands are stricter than `bash`: commands and
  copies back are refused, because their effects cannot be bounded. The
  screen becomes view-only: after the first picture the chat has read
  untrusted content, so clicks and typing are refused. Ending a session
  always works.
- **Bots may use hands too** (operator, 2026-12-30). A bot's chat gets the
  same tools as Goblin's own chats. The narrower choice, only Goblin's chats,
  lost: a bot could not work on a computer directly. Accepted risk: a bot
  that a bad web page tricks can run commands there. Subagents, delegated
  chats and guests get no hands.
- **The screen asks each time, then shows.** The computer asks before each
  screen session, or the operator answers in the app. A banner stays up while
  Goblin works. Touching the mouse or keyboard pauses it until the operator
  presses Continue. The hand checks this itself, so a server fault cannot
  skip it.
- **Pairing codes work once, for ten minutes.** The server keeps only a hash
  of each hand's key. Installing again on a paired computer updates its entry.

**Consequences.**

- Whoever controls Goblin can run commands as the operator on every paired
  computer. Removing a hand in Settings cuts it off at once.
- **The screen question is a courtesy, not a wall.** A command runs as the
  same user and could take a picture itself. The tool tells the model never to
  do that, but nothing technical stops it. A real wall would need a second
  Windows user, which loses the operator's own programs and sign-ins.
- The Windows program is not signed, so Windows may warn about it. Signing
  costs money each year; revisit if the warning blocks an install.
- Each release carries the Windows program, about 156 MB. A failed Windows
  build does not stop a release; the app then says the program is missing.

Code: `src/hands.ts`, `src/hands-store.ts`, `src/hand-protocol.ts`, `hand/`.
Tests that hold this: `src/hands.test.ts`, and `hand/windows.test.ts` on a
real Windows machine in CI.
