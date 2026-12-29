# A shapeshifting assistant

Operator rulings, 2026-12-29 (#1390). This record adds to
[one assistant](one-assistant.md): that one says how the work is organized,
this one says what makes Goblin worth using. The
[loop rule](../../AGENTS.md#goblin-is-a-loop-with-tools-and-connectors-thats-it)
still outranks both.

**Context.** "A personal assistant, in one place" is true of every assistant
app, so it did not help to choose what to build. The operator did not rely
on Goblin because it did not feel ready, and nothing said what ready means.
The operator compared Muse, OpenClaw and Pi Roam. Muse has a good feed but
runs on Meta's models and is refused by some sites. Roam's agent can write
new apps and load them while it runs, but Roam is a new alpha with no
scheduled tasks.

**Decision.**

- **Identity.** Little Goblin is the operator's shapeshifting assistant. It
  knows their life and becomes whatever they need to deal with it right now.
  That makes it the way they use AI.
- **For one person.** Goblin is not a product for others to run or buy.
- **Any shape, over a fixed base.** A [shape](../../GLOSSARY.md) can fill the
  whole screen. The chat, menus and settings under it do not change shape,
  and one control always returns to them. A broken shape must not break the
  assistant.
- **One main chat stays.** The operator wants to bring everything to one
  chat, as they do in Muse today. Their Goblin messages go mostly to side
  chats because Goblin is not ready to be the main assistant, so that count
  is not a reason to drop the rule.
- **A shape has no authority of its own.** Spending money and sending mail
  still ask the operator, whatever the screen looks like.
- **The feed is the first shape.** Short posts with pictures, links and a way
  to discuss each one. No posts that try to sell something.
- **A [heartbeat](../../GLOSSARY.md).** Goblin looks at what it knows during
  the day and speaks only when something matters. It is a program the
  operator approves, not a second scheduler.

**Ready means three things.** Other features and general polish wait until
the operator uses these every day. Bugs still get fixed.

1. **It knows the operator:** goals, calendar and YouTube history (#1392).
2. **It has a heartbeat:** it notices when the operator needs something.
3. **It shapeshifts:** it picks a shape, or the operator asks for one (#1391).

**Rejected.**

- *Everything can change shape, menus and chat included*, as in Pi Roam. It
  means rebuilding the core as plugins, and one bad shape could lock the
  operator out. "No plugin SDK" in the
  [non-goals](../../DESIGN.md#non-goals) stands.
- *Move to Pi Roam.* Schedules, memory and phone alerts would need a rebuild
  on an alpha that will change.
- *Import old chats* from ChatGPT, Claude and Gemini. The point is an
  assistant that knows the operator, not an archive.
- *One evening check.* It speaks at a fixed time, not when it can help.

**Consequences.**

- Code owns the screen a shape gets, its saved data, its limits and the way
  back. Which shape fits which moment is judgment, so it belongs to Goblin,
  skills and the operator.
- Shapes need state that outlives one message. The
  [Intelligent UI ruling](../app.md#intelligent-ui-ruling-2026-10-09) kept
  that out until it had its own ruling. This record is that ruling; the
  design is still open in #1391.
- Goblin wrote the shape, perhaps after it read a web page. A shape is
  untrusted content and needs the same isolation as the `html` frame.
- Each heartbeat costs a model run, even when it says nothing.
- A record of the operator's day is private, and the model that reads it
  sends that part to its company. #1392 must settle where it lives.
- Revisit "over a fixed base" if the operator keeps asking to change the
  parts that do not move.
