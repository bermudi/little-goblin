# Shapes: goblin design

Issue #1391. A shape is a full screen in the app that Goblin makes for what
the operator needs right now, such as a feed or a focus timer. #1390 says why.

## Rulings this lands

- Operator, 2026-12-29 (#1390): Goblin can take any shape, and a shape may
  fill the whole screen over a fixed base. One control always returns to the
  normal chat. A broken shape must not break the assistant.
- Operator, 2026-12-29 (#1390): the first shape is a feed like Muse's, "but
  less 'i want to sell you something'".
- AGENTS.md: code owns the tool, storage, the frame, limits and authority.
  What a shape looks like and when to post in the feed belong to the
  [feed skill](../deploy/skills/feed/SKILL.md) and the operator.

Not ruled yet: whether Goblin may open a shape by itself. Today it cannot. The
operator taps a card in the chat, or a row under "Shapes" in the chat list.

## How it works

- **Tool.** `shape` with `list`, `read`, `create` and `update`
  ([`shape.ts`](../src/agent/tools/shape.ts)). Pages and pictures can come
  from files, so their bytes never pass through the model. There is no remove
  action: a shape holds the operator's own taps, so only they delete it.
- **Two halves, one writer each.** `data` is written only by Goblin. `saved`
  is written only by the screen. A refresh cannot lose a tap, and a tap cannot
  change a post. Both change by key, so two open screens do not overwrite each
  other ([`shapes.ts`](../src/shapes.ts)). The one exception is
  `forget_saved`, which lets Goblin drop taps it has dealt with.
- **Identity.** A shape's identity is its id and `createdAt`. A save or delete
  that carries another `createdAt` is refused as missing. A screen that sees a
  new `createdAt` in the live list reads it again, drops its unsaved taps, and
  shows the new shape in a new frame.
- **Saves.** One `goblin.save()` call is one unit: it is kept whole or dropped
  whole. So a page puts keys that must change together in one call. Each
  mounted screen sends a random `screen` id and a rising `seq` with every
  request. Quick calls go together as a list; the app sends one normal request
  at a time and sends the rest at once on `pagehide` and on unmount. The server
  applies the list as one change, and only its end result must fit: a move into
  a big text that the next call in the list empties is kept, both calls in
  full. When the end result would pass the size limit, it applies the calls one
  by one, drops the ones that do not fit, and says so; the screen then shows a
  note and reads the shape again. The server decides this, not the screen,
  because the screen can be gone by then. A call that arrives after a newer
  request is judged with all its keys, also those a newer call replaced. The
  screen itself drops, with the same note, a call that is bigger than the limit
  alone. While calls wait, a later call for the same keys replaces an earlier
  one. The server keeps the highest `seq` per shape, screen and key, skips a
  lower `seq` for that key, and records a `seq` only when the write was
  accepted.
- **Leaving on a slow upload.** Browsers let a closing page finish only about
  64 KB (`keepalive`). When a request is bigger than that, its small calls also
  go in a copy that fits, with a lower `seq`. Accepted risk: what does not fit
  can be lost. A large call already on its way keeps its place, so a second
  large call made just before a reload can be the one that is lost.
- **Taps.** The app judges `say` and `open` from the browser's user activation
  on the app and, when the browser exposes it, on the frame. A tap in the app
  alone never arms a page; only a tap in the frame does. While an app dialog is
  open, the page's asks are ignored, and a closed dialog counts as a dismissal
  that holds the next ask. In Firefox a tap in the first 5 s after a tap in the
  app acts only when those 5 s are over; a tap within about 30 ms of the app tap
  is dropped, because by then the two cannot be told apart. Refusals are logged
  once per burst.
- **Shipped files.** The seeded feed page `skills/feed/feed.html` is recorded
  trusted as `shipped` under the seeded file's real path with the release's own
  bytes. A clean chat can create from, read and update it. A copy that changed
  has another hash and counts as unknown, as before. Reading a skill through
  `bash` marks the chat, so an update after that is refused.
- **Mounting.** The operator's own app chats and their program runs. Not
  Telegram, guests, or child agents. A bot reaches only the shapes it made;
  Goblin reaches all. An open chat keeps its old tool list
  ([cache stability](../DESIGN.md#cache-stability)).
- **Live.** `shapes` is a live topic. New data changes an open screen in
  place. A new page reloads the frame.

## What a shape cannot do

A page is code that a model wrote, maybe after it read a hostile web page.

- It runs in a frame with `sandbox="allow-scripts"` and no network. It cannot
  read the app, its storage or its token.
- It cannot leave with data. The app sends `frame-src 'none'`, so a script
  that sets `location` gets a blocked page. This also covers the `html` blocks
  in chat replies, on `/app` only. Known hole: today two routes still get data
  out in Chromium, a prerender link and WebRTC. Issue #1404 / PR #1409 closes
  them.
- It cannot act. `say` puts text in the message box and the operator sends it.
  `open` shows the full link first. Both need a tap in the frame, never only a
  tap in the app, and the app's dialogs win over the page.
- It cannot trap the operator. The bar is outside the frame. If a page never
  finished opening, the next try asks first, and each shape keeps its own mark.
  A page error shows a line with "Ask Goblin to fix it".

## Accepted risks

- A hostile page can still draw false words inside its own frame, below the
  bar. The bar names the shape.
- With `ruleOfTwo.enforce` on, a chat that has read outside content cannot
  change a shape. A feed made from the web then cannot refresh in the same
  turn. A chat that reads the feed skill through `bash` is marked too, so with
  the rule on the feed works only when the skill comes with the message (the
  operator picks it with `/`), not when Goblin looks it up itself. Each shape
  remembers the outside sources of the chat that wrote it, so a clean chat can
  still read and change a clean shape.
- In a browser that does not run sandboxed frames in their own process, an
  endless loop in a page can freeze the tab. The app opens on the main chat
  after a restart.

## Rejected

- **A fixed set of built-in screens.** Each new need would wait for code.
- **Shapes as chat messages** (`ui`, `artifact`). They cannot fill the screen,
  change later, or remember a tap.
- **Letting a shape call tools.** A page would then act with Goblin's powers
  and no one's approval.
