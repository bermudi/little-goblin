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
  in chat replies, on `/app` only.
- It cannot act. `say` puts text in the message box and the operator sends it.
  `open` shows the full link first. Both need a recent tap in the frame.
- It cannot trap the operator. The bar is outside the frame. If a page never
  finished opening, the next try asks first. A page error shows a line with
  "Ask Goblin to fix it".

## Accepted risks

- A hostile page can still draw false words inside its own frame, below the
  bar. The bar names the shape.
- With `ruleOfTwo.enforce` on, a chat that has read outside content cannot
  change a shape. A feed made from the web then cannot refresh in the same
  turn. Each shape remembers the outside sources of the chat that wrote it, so
  a clean chat can still read and change a clean shape.
- In a browser that does not run sandboxed frames in their own process, an
  endless loop in a page can freeze the tab. The app opens on the main chat
  after a restart.

## Rejected

- **A fixed set of built-in screens.** Each new need would wait for code.
- **Shapes as chat messages** (`ui`, `artifact`). They cannot fill the screen,
  change later, or remember a tap.
- **Letting a shape call tools.** A page would then act with Goblin's powers
  and no one's approval.
