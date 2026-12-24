# Rolling chat

## How to get to it

The app opens in it, at the newest roll. The app calls it Little Goblin: it is
the first row of the list, above its side chats and Active. Its mark is that of any of its rolls, and it opens
the roll that has the mark ([home.md](home.md)).

## Driving it

Send a message and wait for `verify-reply: ...`. Two messages sent inside
the one-minute quiet gap join the same conversation. To drive a roll, wait
65 seconds after the reply, then send `[new topic] ...`; the scripted
decision endpoint treats that marker as a new subject and the transcript
opens a fresh roll with a "— new conversation —" marker.
"↑ Previous conversation" opens the prior roll, and "Back to latest"
returns to the current one.

Before the first rolling send, choosing a model in the composer sets the
model for that newly minted roll, without changing app defaults. If another
tab starts the first roll before you send, the draft choice cannot change
that roll. The picker in an existing roll still changes that roll only.
Each later roll, automatic or manual, keeps the model and thinking level of
the roll before it (#1097).

The fake decision model answers `follow_up` with 0.05 when `state.next`
contains `[new topic]`, otherwise 0.9. This affects rolling-chat routing;
ordinary chats still use the scripted chat-completion
endpoint.

## Starting a new roll by hand

In a roll that has messages, open the context gauge
(`.ctx-gauge > .ctx-btn`; the composer's other `.ctx-btn` is the memory
toggle). The popover's last row reads "Compact now", then "New
conversation". "New conversation" starts a fresh roll at once: the
transcript shows "— new conversation —" with "↑ Previous conversation",
the text typed but not sent comes along, and the composer has focus on
every width. When the latest roll is empty already, the action lands in
that roll and keeps the draft that is already there. The action is off
while a turn runs in the conversation on screen or in the latest roll,
and in an empty roll. An ordinary chat does not offer it. The log line
is `app lane rolled` with `decidedBy: "manual"`.

## A custom bot's main chat

Press **New bot**, type `[bot Workshop|Instructions first edition.]` under
**Its job**, press **Send request** and approve the proposal. Open **Workshop** and send `First bot conversation`.
The bot's page shows its folder; write `MEMORY.md` there before that first
send if checking memory. Then change the instructions in **Bot page →
Settings**, and edit `MEMORY.md` in that same throwaway folder.

Send a follow-up without `[new topic]`; the conversation stays open with its
old prompt. After the last reply, wait 65 seconds and send `[new topic] Start
the repairs list`. The new conversation shows the reply, its earlier
conversation is under **Previous conversation**, and neither is a side chat.
Use **Back to latest** to return. Open the context gauge and choose **New
conversation** to test a manual roll. A draft should move with it and keep
focus, also at phone width.

In the isolated database, join `bot_chats` to `prompt_snapshots` on
`conversation_id`. The rows with `main_ordinal` 1 and 2 should contain the
first and second editions, respectively. In `goblin.log`, continuing the old
conversation keeps the same `headHash` with `prefixRelation: "append"`. The
new conversation has its own `headHash`, and `bot main chat rolled` lists the
bot, old and new conversation IDs, and whether it was `check` or `manual`.
