# Chat list and history search

## Sub-features

**Search history** in the sidebar, side chat **Pin**, **Rename** and **Archive**,
the **Archive** page with **Unarchive** and **Delete**.

## How to get to it (user POV)

The sidebar. The row actions show on hover. **Archive** is in the **You** menu,
and as **Archived N** under the list.

## Driving it with agent-browser

Send two side chats with distinct first messages. Type a word from one into
`[aria-label="Search history"]`: hits are grouped by who said them, and a click
opens that chat at the matching message and tints it for a moment. The start of
a word is enough. A word in no chat shows **No matches.** Escape clears the box.

Press **Rename** on a row, select the old title, type a new one, press Enter.
**Pin** moves the row to the top. **Archive** removes it and shows a toast with
**Undo**. On **Archive**, **Unarchive** brings it back and **Delete** asks first.

## Gotchas

Every row has its own **Pin**, **Rename** and **Archive**, so pick the button
inside the row, not by name alone.
