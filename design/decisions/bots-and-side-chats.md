# Bots and side chats replace projects and loose chats

Operator rulings, 2026-11-27 (#976, #926). Built, except goals. This record amends
[one assistant](one-assistant.md). The [loop rule](../../AGENTS.md#goblin-is-a-loop-with-tools-and-connectors-thats-it)
still outranks it: code gives bots chats, pages, messages and limits;
skills and instructions say how a bot does its work.

**Context.** The app had four places to talk: the Rolling chat, loose
chats, project chats and, soon, bot chats. Nothing said which one a thing
belongs to. Example: Goblin kept a list in a note, but the Rolling chat's
prompt shows no note titles, so the operator had to ask for the list by
name. The project page was hard to use, and bots need settings such as a
default model. The operator compared Grok Bot, Orca and DS-Bot. Each has one
main bot, bots with one job each, and no projects.

**Decision.**

- **[Little Goblin](../../GLOSSARY.md) is the main bot.** The
  Rolling chat becomes its [main chat](../../GLOSSARY.md). The app
  shows the name in the list row, the right panel and the chat header.
  SOUL.md stays the operator's file.
- **Every bot has one shape:** a main chat, [side chats](../../GLOSSARY.md),
  a bot page and the right panel. Little Goblin has this shape too.
- **No projects.** The Projects section, New project and the project page
  go. A bot page holds the bot's settings, such as its default model and
  thinking level. It is a new page, not the project page.
- **No Chats section.** New chat stays, as "New side chat". A side chat
  belongs to one bot. It shows under that bot's row in the left list, and
  only while that bot is open. A closed bot's row carries the most urgent
  mark of its side chats, in the order the list uses today. Search history
  still finds side chats and names their bot. A chevron on the bot's row
  also opens and folds its side chats by hand, so a phone can reach them
  (lead's pick, 2026-11-27, #978).
- **Three columns stay.** The left list holds Little Goblin and the bots.
  Little Goblin stays at the top and custom bots have their own **Bots**
  section. A bot's row opens its main chat.
  The centre holds the chat or the bot page. The right panel shows the open
  bot: its avatar, status, activity, schedule and memory. Needs you still
  shows every item.
- **Bots may message each other.** A [handover](../../GLOSSARY.md)
  is one bot asking another to do work. Its rules:
  1. Only Little Goblin reads every bot's chat and memory. Other bots
     message; they do not read.
  2. A handover is a request, not the operator's word. Spending money and
     sending mail still ask the operator, whichever bot asked.
  3. After 5 handovers in a row without the operator, the chain stops and
     asks the operator.
  4. Every handover shows in the chats of both bots.
- **Handover delivery and stops (operator, 2026-11-28, #1004).** The
  `handover` tool lists bot names and IDs, and sends a work request to a
  bot's main chat. Little Goblin receives it in its current main-chat
  conversation. The sender's card stays in the chat that sent it. The
  receiving chat appends the request as bot text, not operator authority;
  it does not rewrite earlier model input or ring the operator for each
  background reply. The sixth attempted handover
  opens one question in the sending chat and marks it Needs you. The
  intended receiver gets no card or turn. The operator can start a
  fresh chain by replying; the refused request never sends on its own.
  Editing or retrying text does not undo a handover or remove its card.
  On model routes that resend every tool declaration, an older chat can
  receive requests immediately but gets the send tool at its next prompt
  snapshot rebuild. Codex and Claude Code can add the tool without that wait.
- A chain counts all accepted handovers from the same work, including ones
  sent in parallel or from different bots. The check and both chat records
  commit together, before the receiving bot runs. Independent scheduled
  runs and watches start their own chains. A watch set during a turn keeps
  the chain of the work that set it, even if it fires after other work.
- **Group chats stay out.**
- **[Goals](../../GLOSSARY.md) come after the first bot.** Bots are
  designed so they can update a goal's status line.
- **Moving existing chats.** Loose chats become side chats of Little
  Goblin. Project chats become ordinary chats, so they also become side
  chats of Little Goblin, and the Archive page needs no change. A project
  the operator names becomes a bot instead, and its chats become that bot's
  side chats. The bot starts with a fresh, empty main chat (operator,
  2026-11-28, #1003). A project's instructions become the instructions of
  the bot it turns into; otherwise they are kept as a Little Goblin note.
  Project notes move to the same owner as the chats. Pins stay if the chat
  can still reach the note, and otherwise show one loss notice.
  A moved chat keeps what its project gave it:
  - **Memory.** A chat that the project kept out of memory stays out. The
    operator can turn memory on for each chat later.
  - **Working directory.** A chat keeps the project's directory as its
    working directory, because its sent prompt already names it. A project
    that becomes a bot gives it that directory as the bot's folder.
  - **Archive.** Chats of an archived project become archived chats, so
    they stay hidden and show on the Archive page.

### Converting a side chat

Operator rulings, 2026-11-27 (#983). An active Little Goblin side chat
becomes a bot's main chat. Conversion keeps the conversation ID, history,
model settings, working directory and system prompt snapshot. It drops the
bot-proposal tool, since only Little Goblin may propose a bot: one cold reply
on routes that resend the tool list (operator, 2026-12-06, #1059). Use the chat
title as the suggested bot name. When the bot starts a fresh conversation,
it uses the app's model and thinking defaults unless overridden, a dedicated
bot folder, and the bot's instructions, initially blank. Later changes to
those defaults and instructions apply to fresh conversations.

Little Goblin's ID is `little-goblin`. Other bots have server-generated UUIDs.
A bot keeps its ID across renames and conversation rolls. The conversation
has one owner, so notes can use the same bot ID for all its chats.

The converted chat can search its bot's history. Previously recalled
Hindsight context still replays at its original position. New bot turns
skip Hindsight recall and retention (#926).

The bot page saves the display name separately from the original chat title.
**Move back to Little Goblin** is available while the converted chat is the
bot's only chat and the bot has no notes. A branch made from a bot chat is a
side chat of that bot. Moving back returns the same conversation to Little
Goblin and retires the bot ID. Converting the chat again creates a new bot ID.
The button asks first in the app's confirm sheet, and says what is kept (the
chat's messages and links as a Little Goblin side chat, and the files in the
bot's folder) and what is lost (the bot, with its name, instructions and
model settings) (operator, 2026-12-25, #1244).

**Rejected.**

- *A list of bots in place of today's layout.* The operator ruled that the
  three columns have room.
- *Side chats in the app-wide list*, and *a header switcher for them.* The
  first fills one list with every bot's side chats. The operator tried the
  second in a mockup and chose the left list.
- *Keep "Goblin in the middle" for messages.* The operator chose direct
  handovers, as Grok Bot and DS-Bot have. The four rules carry the risk
  that one-assistant named.
- *A bot's memory as a note.* Grok Bot, Orca, DS-Bot and the 2026-11-24
  ruling all keep it as a markdown file.

**Consequences.**

- A page that tricks one bot can now message every bot. Rule 2 limits what
  that message can do; it does not stop the message.
- Each handover costs a model run. Rule 3 bounds a loop between bots.
- Rule 1 is a tool rule. A bot with a shell can still open other files; a
  wall needs a sandbox (same as one-assistant).
- A closed bot hides its side chats. The mark on its row is what keeps their
  work visible, so a missing mark is a bug, not a style issue.

### Scheduled reports (#1111)

Operator ruling, 2026-11-24 (#926): a scheduled report shows in the Rolling
chat as written, with the bot's name; Goblin does not run again to relay it.
Built 2026-12-21 for `chat`-mode programs in a custom bot's chat; see
[bot reports](../programs.md). Only Goblin reads every bot, so the report is
a notice in the Rolling chat, not a handover: it asks for no work and wakes
no turn. The bot's chat stays the full record. A bot chat that is off the
record posts no report, and one that read outside content marks the Rolling
chat, as a received handover does. **Proposed 2026-12-21, #1111; needs the
operator's yes at merge:** the mark rule (a notice from such a chat marks the
Rolling chat; the model sees only the notice text) and the look
(`**<bot> · <program>:**`, the reply, an "Open <bot>'s chat" link).

### Bot pages and new bots

Operator rulings, 2026-11-28 (#1005). The chat header and right panel link
to **Bot page**. A custom bot's page has Settings and Memory; its settings
hold the display name, default model and thinking, instructions, and the
folder path. A converted chat can move back while eligible. Little Goblin
shows the app defaults and links to its operator files, and has the
existing Status, Memory, Skills and Log pages under the same header.

The right panel has Activity, Scheduled, Memory and Library. **Needs you**
still covers all bots. A custom bot's Memory shows `MEMORY.md` in its
folder; a new prompt snapshot takes a bounded copy, just like `USER.md`.
Little Goblin's Memory shows recent Hindsight entries. A custom bot can
start a side chat with its own defaults. Its main chat uses Little Goblin's
quiet-gap rule and **New conversation** action (#1006). A fresh conversation
takes the bot's current defaults, instructions and memory; earlier
conversations keep their own history and prompt. Wakes from any of the
bot's main conversations join its latest one, not another bot or a side chat.

**Ask Little Goblin for a new bot** sends a request to its current main
conversation. The `bot` tool records a proposal for the operator to
approve or decline; it does not create a bot. Approval creates its folder
and empty main chat. A conversation whose prompt was frozen before the
tool became available keeps its original declaration. The app asks the
operator to start a fresh main conversation instead of doing it for them.

**Bot names are unique among active bots (operator, 2026-12-25, #1252).**
Create, converting a side chat, rename, a model proposal and approving
that proposal all use one check in `src/bots.ts`: names compare trimmed and
case-insensitively, `Little Goblin` always counts as used, and removed bots
(no active chat) do not. Saving a bot's own name, changing only its
capitals, or saving another setting on an existing duplicate still works.
There is no database constraint, so existing duplicates still open. A
conflict answers `409` with `A bot with this name already exists` in the
app and the same sentence to the model.
