# Notes

## Sub-features

Create and edit a note. Filter the Notes manager and move, archive, restore,
or delete a selection.

## How to get to it (user POV)

The Settings gear beside Search → Notes (phones: You → Settings). Little Goblin's Library → All notes also opens
the manager.

## Driving it with agent-browser

```sh
ab find role button click --name 'Settings' --exact
ab find role button click --name 'Notes Move, archive, and restore notes'
ab find role button click --name 'New note'
ab fill '[aria-label="Note title"]' 'verify note'
ab press Tab
ab wait 1500
sqlite3 -readonly "$HOME_DIR/state/goblin.sqlite" 'select title from notes'
```

Proof: the row has the new title and it survives a reload.

Create a second note the same way. Go back to Notes, check both rows,
search for the start of a word in its title and check it appears; a
middle-of-word fragment must not match. Use “Reading list” to check that
`read`, `readi`, `readin`, and `reading` all keep the note visible. Clear the
search, then choose Move to… → Global → Move and filter to Global. Both rows should
show Global. Select both again and archive them. In Archived, restore
one and confirm permanent deletion of the other. Verify that Active shows
the restored note, that neither list shows the deleted one, and check the
database:

```sh
sqlite3 -readonly "$HOME_DIR/state/goblin.sqlite" 'select title, bot_id, archived_at from notes'
```

A Global row has a null `bot_id`. Little Goblin's rows use `little-goblin`.

On a note, fill **Reason for next edit (optional)** and leave the field or
press Enter to finish the reason. Change its title or body and wait for Saved.
Edit it again with the reason field empty.
Open **Versions** and check that Edit history shows two distinct Operator
revisions and that only the first edit shows the reason you entered. Open
both diffs to check the changed text. Restore a snapshot and verify that
the restore appears as another Operator edit.

Change the body, start typing a reason, then switch tabs while the reason
field still has focus. The body saves, and that history row has no reason.
On return, check that the partial reason is still in the field. Finish it,
then change the note again and check that the next history row has that reason.

```sh
sqlite3 -readonly "$HOME_DIR/state/goblin.sqlite" 'select rev, author_bot_id, what, reason from note_edits order by note_id, rev'
```

## To-dos in Activity

In a chat, send `[tool note {"action":"create","title":"Packing","body":"- [x] Hat\n- [ ] Keys\n- [ ] Passport"}]`.
After several creates, the chat may ask for approval. Check that the
request is for the test note on the isolated instance and choose
**Approve** to continue.
In Activity, check that two items appear. Focus Keys and press Space.
Check that Passport stays open and Packing shows two of three done.
Choose Undo, then open Packing from the list and check the boxes in
the editor. Repeat in the phone sheet. Check the stored Markdown after
each change.

```sh
sqlite3 -readonly "$HOME_DIR/state/goblin.sqlite" "select rev,body_md from notes where title='Packing'"
```

With a test model, ask to put a pin in a decision, then ask what's
on the to-do list in a fresh chat. Check the saved note and the panel.
The scripted provider only checks the tool and app paths.

Open a preview step's text or the footer title to enter detail in place
(#1406): the preview step opens selected, the footer opens the whole
task, the panel header and tabs are replaced, the route stays put, and
the heading gets focus. Check long intro/update prose shows about 230
chars at a word boundary with Show more/Show less, and the completed
disclosure, reopen, Open note and selected Reply label (`Reply about
step` vs `Reply to task`) work. Open chat appears only for an existing,
unarchived linked app chat in scope and opens old rolls at that roll.
Reply fills the real composer after any existing draft with `Re: <title>
— <step>` and leaves sending to you. On a phone, focus an empty composer
before opening Activity. Reply to a task in that same chat and type
`yes` without tapping the composer again. Check that the sheet closes
and `yes` appears on the line after the reference. Repeat with a draft
and a selected step. Check that the draft still comes first.

Create a checklist in a [custom bot's main chat](rolling.md#a-custom-bots-main-chat),
start a new conversation and type a draft there. Open chat should take you
back to the original conversation. Reply should take you to the latest
conversation with the draft intact and the reference appended.

Repeat with a note linked to Little Goblin's main conversation and more
than 50 newer conversations. Open chat should show the original with
Back to latest. Reply should return to the newest one.
Hold the note request after choosing Open chat. Switch to a side chat
and type a draft. Release the request. The side chat and draft should
stay in view. Check that choosing Open chat again still works.

Hold the messages request when replying to a linked side chat. Go Back
before the composer appears, then release the request. Reply to another
task. Check the new reference arrives once and the abandoned reference
never appears, even after revisiting the side chat.

Hold the note save after ticking a step in Activity. Open the list title
and release the save. Undo in detail must restore the original text.
Repeat in reverse by ticking a step in detail and going Back before the
save completes. Change bots and check the other panel has no such Undo.
To force a conflict, tick a step and edit that note elsewhere before
choosing Undo. Check the warning in the list and the affected detail.
Open a different checklist and check that it has no warning.

Save these steps as Markdown. The first two should show literal backticks
and the full bracketed link syntax in Activity, detail and the draft.
The last should read “Normal code docs”.

~~~md
- [ ] Use \`literal\`
- [ ] Read \[docs](https://example.org)
- [ ] Normal `code` [docs](https://example.org)
~~~

Expand enough lists to scroll past the first screen. Use Enter to open
a step near the bottom, then Back. Check that the focused step is visible
in both the column and the phone sheet. With 1,000 newer plain notes,
check that the same lists still count, open and update in Activity.

Save this note and check that Activity and Library show two of three
done. Ask Goblin to list notes and check that one step is open.

```md
- [x] Hang the print
  - [x] Choose hooks
    - [ ] Buy wall anchors
      Waiting for the wall thickness.

The gallery opens on Friday.
```

Open the list and complete the last step. Expand completed steps and
check that the waiting reason follows the step there. Only the gallery
opening should appear as an update. Undo and check the indentation and
checkboxes in the stored Markdown.

Try a tab before a child checkbox, then a child after a fenced code
block in a list. Each child should count, and checkbox examples inside
the fence should stay out of the count. Start the fence on the same
line as a bullet, put a sample checkbox in it, then add a real task
after it. Check that the sample appears inside a single code block.
Tick the real task and check the sample stays untouched in the saved
note. Save a blank paragraph between two updates in the editor. Check
that Activity still shows the code block and both updates, with no
literal `<br />` between them. Keep a literal `<br />` inside a code
sample and check it survives. Repeat the bullet fence inside a quote
before opening the note in the editor. The quoted block should contain
the sample.

Press Enter once at the end of a checklist step and let the editor
save the empty row. Check that Activity and the note tool skip it
until you type a label. Tick a real step and undo it. The saved note
should still include the empty row. Repeat with Shift+Enter on the
empty row. It should stay out of progress. Type a label after the
break, then use Shift+Enter again for a reason. Check the label appears
once, the reason sits below it, and Reply uses just the label.
Start the reason with a space and add a second line with Shift+Enter.
The two lines should stay separate in Activity. Check that neither
shows `&#x20;` and that the same characters in a code sample stay literal.

Save a note with a single newline halfway through a sentence in both
a step explanation and a closing paragraph. At desktop and phone widths,
check that each sentence wraps to fit the panel. Repeat with two spaces
before the newline and check that the break stays where you put it.
In the editor, use Shift+Enter below a step to type these four lines.
Activity should show the text as typed, with no extra backslashes,
headings, quotes or bullets.

```text
Frame is 5*7, file IMG_2041 [draft]
> 40 cm wide
- 2 spare hooks
# 12 on the ticket
```

Add a long update with a Shift+Enter break just before the preview
ends. Make the next word long enough to cross the cutoff. Check that
the preview ends with an ellipsis and no backslash. Show more should
restore the break and the full word. Check again after Show less.

Save a note containing a bare HTTPS link, then edit a different line
in the editor. If the editor adds angle brackets around the link,
check that Activity shows only the URL and keeps its destination.
Angle brackets in a code example should stay visible.
Repeat with a link in an open step and another in a completed step.
Check the preview, both step labels, checkbox names, reply draft and
the note tool's next item. The labels should stay plain and omit the
link delimiters. Complete and undo the step, then compare the saved
Markdown with the original.

Start a step explanation with a URL longer than 230 characters. Compare
its full destination before and after Show more and Show less. Only
the visible text should shorten. Repeat after the editor saves the URL
in angle brackets. Check that an uppercase HTTPS link in an update
also keeps its destination and displays without the brackets.
Repeat with the long link in parentheses and in bold. Both previews
should keep the full destination. Put an em dash and a word immediately
after the closing bold marks. Check that neither becomes part of the
link. In a step label, try bold inside strikethrough around a URL and
follow it with punctuation. The punctuation should stay and the
formatting marks should disappear. Repeat with a wildcard in the path
or query and two styled links on the same line. Check that every address
stays intact. Put a word before the long link inside bold text and
check that the preview keeps the word bold without showing asterisks.
Try a named link with literal stars in its name and two query parameters.
Edit a different line, then compare the name, formatting and full address
before and after Show more and Show less. Check a literal star in a step
label also survives the save, Reply, completion and Undo.
Type a Windows path with a backslash before an underscore in the editor.
Check that the step shows one backslash. Put a link name across the
230-character preview cutoff, with its address after the cutoff. Check
that the shortened name stays clickable and hides the Markdown brackets.

Put a reason below a child task, indented to match the
parent’s text. Complete the parent and check the reason follows it
while the child stays open.

Try the waiting reason aligned under the label, as an indented
paragraph, and as a nested bullet.
In the editor, press Shift+Enter at the end of a step and type a reason.
After it saves, check that the step, its checkbox label, the reply draft
and the note tool’s next item all omit the Markdown line break marker.

Change a note's label while detail is open and check the
selection clears; mark the last open step, check detail stays, then Undo.
Simulate an owner move or stale `stateRev` and check the 409-style "note
changed" alert and Retry leave the body intact.

## Chat pins

Create a fake note with a distinctive title and body. Send a message to
start a roll, open the composer's **Add** (+) menu → **Notes**, and
search for that note by the start of a word. Pin it and check the button's count
and its hover list of pinned names. The chat header has no Notes button. Send another message and check the
model request or its stored input for the pin notice. The title, ID, and
revision appear there. The distinctive body is absent.

Edit the note with a reason and return to the chat. Under **Notes**, the
pinned row says who edited it; hover that line for the change and reason. Send a message, then send another without editing.
The first new input has the actor, change, and reason. The second has no new
notice. Previous input retains its prior notices. Unpin from the panel and
check that the next input reports it once. Pin again, then archive the note
and check for the unavailable notice and the cleared count. Restore the note
and pin it again. Use the [rolling journey](rolling.md) to start another roll
and confirm its count is empty. An ordinary chat keeps a separate pin list.
At phone width the + button shows a dot and its menu reads
**Notes · N pinned**, which opens a sheet.

A new side chat stages pins before the first send: search by a word start
in the staged picker, pin a note, send, then check `chat_note_pins` for the
new conversation and its first input for the
pin notice. Little Goblin's chat on a fresh instance (`/app/rolling`, before
any message) stages the same way. **Chat with this note** on a note page lands on the new-chat
composer with that note staged and creates nothing until you send.
For each composer, type a draft and pin a note, then reload: both return.
Hold the first send at the request boundary and open Notes: pin and unpin
are disabled, but opening a note still works. Release a failed request:
the text and pins remain and edits unlock. Release a successful request:
only that draft's pins clear, and the new chat has the original selection.
An invalid or archived note is refused; the draft stays and only the refused
note is removed. Another draft's selection is unaffected.

Open the same composer in two tabs. Pin or unpin in one tab and check that
the other tab updates without a reload. Hold a send in the first tab and
pin a second note in the other tab. The pending send still uses its original
selection. On success the new chat has only the sent pins, and the other
tab still has the second note selected.

## Gotchas

Saving isn't instant, so wait before reading the row.
`fill` with an empty string does not clear **Search notes**; select the text
and press Delete.

The app groups restore snapshots for quick edits. Each content revision still
has its own history entry. To seed more restore snapshots, insert
extra rows into `note_versions` in the throwaway database (fiction, label it).
Give them revs below the note's own `rev`: the server snapshots the current rev
on the next save, so a row at the current rev makes every save fail with a
UNIQUE error ("Offline — retrying").
Use a long note: the list once drew over the text only when the note was taller
than the pane.
