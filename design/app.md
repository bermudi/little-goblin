# App channel — goblin design

## App channel (PWA → APK)

Ruling 2026-09-30, operator ask: a second, disjoint channel beside
Telegram — the app.

**Why.** Telegram's client is wrong for reading: 4096-chunked replies, topic
lists desyncing between devices (a client cache bug goblin cannot fix), Mini Apps
cold-starting in 4-5s on Android — the WebView container, not our payload.
Arrival is fine; reading moves.

**The shape: disjoint channels.** Two conversation pools, one store; a
conversation is born where it starts and stays there. No mirroring, no
fan-out, no cross-surface reading — routing is the address kind alone; the
channels share the turn loop, tools, config, memories, skills and nothing
else. No aliasing: once "where does this answer appear" has any answer
longer than "where you asked", the thinking is the bug.

**Protocol.** Keep a shared storage and stream shape so a parallel
translation layer cannot drift. Stop means stop server-side work, not just
disconnect the browser. Manual compaction belongs in the gauge rather than
a chat command grammar (2026-10-16), and so does starting a new
conversation by hand (2026-11-26, #957): the app has no `/new` command.

**The context gauge measures occupancy, not cost.** Counting all billed
steps once showed 223k tokens in a 37k window. Only the last call measures
occupancy; itemized shares are estimates. Show the last settled measure
rather than flashing an empty state while the next call is in progress.
A failed read says it failed, with the server's reason, and offers a
retry; kept figures are marked as possibly out of date (#236). Only a
successful read with no usage is blamed on the provider.
After a compaction, or a turn cut off before it reported, the last measure
no longer matches what the next request sends. The read then sizes the
change from stored history, and the gauge shows `~` and says "An
estimate" until the next reply reports the exact size (#194).
The denominator is goblin's compaction limit, not the model's window
(2026-11-21): a 1.1M model compacts at 272k, so 100% means "the next
fold" ([triggers](compaction.md#triggers)). The model's per-step context
note uses the same limit. The model's own window shows in the popover
only for reference.
See the [gauge tests](../app/src/chat/ContextGauge.test.tsx).

**Auth (#75).** See [Security](../docs/security.md#the-app-channels-auth) for
the trust-mode choice, browser-origin limits and when to require a token.

**Client.** A missing build is a fail-loud 500 plus log line, never a
silent empty page; the transcript's single "Worked" fold is openclaw's
mechanism, zero code. Folds never open or close by themselves (operator,
2026-11-21, #837; replaces the 2026-10-24 auto-open ruling): the
"Worked" fold and each tool row start closed, and only the operator
toggles them. An automatic open and close moved the text under the
reader on every call. The closed summary carries the failure count when a
call fails. An open fold's list takes at most 40vh of the window and scrolls inside itself (#936). While the run is live
the list follows its newest row only while the reader is exactly at its
end: any scroll up switches the follow off until the reader is back at
the end (operator, 2026-11-25, #936). A 48 px zone near the end, like
the transcript's, was rejected: a smaller scroll snapped back at the
next call.

Live state is in the work block (operator, 2026-11-25, #934; replaces the
"Working for Ns" summary): one header per reply, "Working for Ns" over a
rule, counted from the turn's start on the server, so a reload or text
between calls does not restart it. The start travels as elapsed time, not a
timestamp, so a wrong device clock cannot change the timer.

Under it, at the tail of the reply, one closed fold shows the newest thought
(its bold title, else its first sentence; one line on desktop, two on phone)
and the call that runs now. The height is fixed, also before
the first thought, because t3code's growing thought would move the text
(#837). Between calls the line keeps the newest call, in the present tense
("Reading goblin.log"): the past tense, and "Thinking", were rejected
(operator, 2026-11-25, #934).

The fold stays at the tail of a busy reply until the turn ends, also under
text that Goblin still writes, where it says "Thinking" (operator,
2026-11-25, #934). A model can be silent after text, and no line then read
as a stopped turn. Rejected: no line under text, and a line only after about
a second of silence. Accepted: it says "Thinking" while Goblin writes, and
the end of the turn can move the text when the fold goes away.

When the turn ends, the header stays as "Worked for Ns" if the reply used
a tool.

**A dropped connection is not a failed reply** (2026-12-20, lead's pick;
the operator has not ruled on it yet). The turn runs on the server, so a
phone that loses its connection loses only the view. The chat shows no
error for it. After 3 seconds, the same delay as the chat list's line, it
says "Reconnecting. This chat may be behind." above the composer. It does
not say that Goblin still works, because the page cannot know that. A
turn that fails on the server still shows its error. Reconnecting waits at
most 3 seconds between tries, and tries at once when the browser reports
that it is online; the old 10 second limit left a finished reply
"Working". A resumed stream replays the turn from its start, so the replay
replaces the partial reply.

**A failed history re-read** (#277) retries by itself, after 1 second and
then at growing gaps up to 30 seconds. One failure that the retry fixes
shows nothing. If the retry fails too, the chat says it may be out of date
and offers "Try again". The next successful read clears the line.

**Sent files (ruling 2026-11-21, #866).** Files sent by `send_file`,
`generate_image`, and `speak` are openable immediately below the collapsed
tool activity that sent them. Each new media message records the reply and
call IDs. The model does not read these rows; rows stored before #1322 keep
their place in its prompt.
Old media without those IDs stays where it was. If a page does not contain
the matching call, keep the file visible in its original place.

**Packaging ladder.** PWA first, on the tailnet URL through `tailscale serve`
(installable, ~1s open; zero APK churn — the operator evaluated twenty-APK
development and declined). APK via Capacitor when stable: the same build wrapped, plus
the Android share-target intent — what PWAs cannot do (the share sheet
lists only installed apps, observed 2026-09-30). TWA is rejected on mechanism:
assetlinks verification cannot pass on a tailnet-only domain. PWA and APK
are one channel in two shells with separate notification registrations.
The APK is in `apk/`; [apk/README.md](../apk/README.md) has the build and the link setup.

**Downloads in the Android app (ruling 2026-12-24).** The WebView ignores a
page's download links, so every Download button hands the bytes to a native
bridge in pieces and the app saves them to the phone's Downloads. The page
says "Saving…", then the name the file got, or why it failed. The page does
the server request, so the native side never sees the app token or a URL. It
takes only a file name from the page, makes it safe, and never writes outside
Downloads. Two files of one name are both kept. A failed save removes the
half file. Browsers keep their own downloads.

**Photos open inside the app (ruling 2026-12-24).** A tap on a photo (in
the chat, on a composer or sent chip, in the document reader, on the Files
page) opens one viewer on top of the page. Nothing under it unmounts, so
typed text, a recording and an upload carry on. Close, Escape and Back close
it and focus returns to what opened it. The viewer holds one history entry
so a browser's Back closes it instead of leaving the chat. A tap or a pinch
zooms; its Download button is the same one as everywhere else. A modified
click on a chat photo still opens a browser tab. The Android app hides the
reader's new-tab button for images, because a new tab there replaces the app.

**One player for sound (ruling 2026-12-25).** Sent sound files, recordings and
the reader's Listen button share one player. It opens as a
[player bar](../GLOSSARY.md) under the header and keeps playing while the
operator scrolls, changes chat or opens another page. It has play/pause, seek,
back and forward 10 s, speed and close.
The bar sits in the page flow under the header so it never covers the composer
or the keyboard. Each sent sound file is a small card (title, length when
known, play/pause and Download) instead of a browser audio element; a recording
carries the title the `speak` tool gave it. An in-message player was rejected:
it scrolled away and stopped when the chat changed.

**Text files open in the reader (ruling 2026-12-25).** A tap on a sent text,
markdown, HTML or video file opens the document reader instead of downloading
it; PDFs, archives, SVG and files with no reader open still download. The
reader header offers Download for every loaded document that does not already
show its own download link, and Listen for markdown and `.txt` documents with
text. Listen reads the text aloud in the same player bar, which also sits under
the reader's header because the modal makes the page behind it inert; closing
the reader leaves playback running.

**Take a photo (ruling 2026-12-24).** In the Android app the add menu has
"Take a photo" next to "Attach a file"; the wide layout and the message
editor have the same action. It is a plain `capture` file input, so the
app's own camera takes the picture and it uploads like any attached file.
Android asks for the camera once. A refusal is said in the composer, with
where to allow it, like the microphone line. Other phone browsers, and
Android Chrome without `showOpenFilePicker`, get no extra item: their file
picker already offers the camera. An installed app built
before this gets no "Take a photo", and a refused microphone there says to
install the newest app: that app asks Android for neither.

**Three attach items in Android browsers (proposed 2027-01-01, #1427).**
On Android Chrome and the installed PWA, when `showOpenFilePicker` exists,
the add menu and the message editor show "Photos", "Take a photo" and
"Files" instead of "Attach a file". Photos opens the photo picker for
images and video. Take a photo opens the capture input. Files opens the
system file picker directly with `showOpenFilePicker`. The single "Attach a
file" item stays everywhere else: desktop, iOS, Firefox, older Android
browsers, WebViews (including Telegram), and the Android app. Why: an
unrestricted file input opens Android's generic app chooser first, and
Android 13+'s photo picker has no camera tile, so the camera needs its own
item. Accepted costs: two more menu items, and no direct "record a video"
item any more; record in the camera app, then pick the video under Photos.
If merged, this replaces that part of the 2026-12-24 ruling.

**Never lose a recording (ruling 2026-12-24).** Three things could destroy
a voice note.

- *A new release.* The reload waits while the app records, while anything
  uploads, and while a voice note that failed to upload is still kept.
- *A notification tap.* The running app switches to the linked chat itself:
  the service worker posts the link to the page, and the Android shell
  calls `window.goblinOpen`. A page that does not answer is loaded as
  before.
- *Leaving the app or the chat.* A hidden page stops the recording and
  uploads it into that chat's message box; it is not sent. Switching chats
  does the same. A hidden browser tab counts. A failed upload keeps the note
  with "Try again" and "Discard"; it does not survive closing the app. When
  the rolling chat starts a new conversation, the note goes with it, like
  the draft.

**Android Back.** Back closes an open sheet, menu or dialog first. Then it
goes to the previous page. With no earlier page it goes to the chats screen,
and only from there does it leave the app. The WebView does not send Back to
the page, so the shell asks the page through `window.goblinBack` and uses
WebView history when the page does not take it.

**Offline shell (ruling 2026-11-03, operator ask).** The service worker
precaches the app shell only — the static `/app/` file list stamped per
build as `goblin-shell-<hash>` (`app/sw-precache.ts`, injected at
`vite build`). Navigations are network-first with a 3s timeout: any
network response wins, errors included; only a rejection or a stall
serves the cached `/app/index.html`. Data is never cached — `/api/` sits
outside the worker's `/app/` scope. Where the browser supports static
routes, the worker registers them at install so a worker that hangs on
start cannot hold the app on its splash (#1440, 2027-01-01). Page
requests race the network against the worker, so the network still wins
when it answers, and a rejected or stalled request still gets the saved
copy from the worker. Saved files come straight from the cache, and all
other requests go to the network. Accepted residuals: with both a hung
worker and an unreachable server the app still waits, and a reply that
stalls after its first bytes is not rescued. Accepted residual: on a bad link a
cached older shell can open against a newer backend until the next
successful navigation updates the worker. A page already controlled by a
worker reloads when a replacement worker takes control after a deploy;
the first worker to control a page does not cause that reload. While the
page is open, it asks the browser to check for that replacement every five
seconds. This keeps an online SPA from running an old client against the
new backend. That reload waits until no recording and no upload is running
(ruling 2026-12-24), and while an Android share is pending: the phone hands
it over once (operator, 2026-12-27, #1374). A page asks to
reload once for each release, so a cancelled reload prompt does not stop the
next one.

**App-native Web Push (ruling 2026-10-22, operator ask: closed-app app
turns must ring without Telegram).** Enablement is explicit per browser on
the Attention page — it is device state, not server-wide configuration.
Each app open hands the server the subscription the browser holds, so a
rotated or lost one heals without a visit to that page, and one made for
an older server key is replaced.
The VAPID pair is generated lazily and lives only in `auth.jsonl`;
subscriptions and sent markers live in SQLite; API state exposes endpoint
hashes, never endpoints or subscription keys. Payloads are generic
(title/body + `/app/c/<id>`) and contain no reply text or authority.
A turn whose model returned nothing rings with the chat's own line for
that, not with "Your reply is ready".
Background app turns notify on terminal success or failure, except agent
children, which never ring the operator (design/agents.md → Visibility);
fenced turns stay silent. A reply cut by a restart rings once at the next
start (Interrupted turns, below). A foreground app reply notifies at turn end only
when no conversation `/stream` reader and no `/events` subscriber is attached
(#678); reply streams never double-ring while someone is watching. Work
still waiting on the operator also rings, with Telegram as the fallback
(`design/programs.md` → Reports and stages). `404`/`410`
prune an endpoint; a transient send failure is tried once more about a minute
later, only to devices still missing it. The push of a repeating reminder or
a program alert is stored with its chat line, so a restart before the first
or the second try does not lose it (decided by the operator, 2026-12-27,
#1369). Each send is counted before it starts, so a crash during a send uses
one of the two. After two failed sends it is dropped with a log line. It is also
dropped when the operator has read the chat. Telegram
stays the bell for its own conversations and still rings app turns as the
companion channel; Web Push is the app-owned path, not a replacement.

**Android alerts (ruling 2026-12-06, #1045).** The APK uses Firebase Cloud
Messaging (FCM), not the browser's Push API. It opts in on the same
Attention page. The server uses the same eligible terminal turns and
generic payload for both types of device. Firebase also receives an
opaque installation ID so Android can ignore late alerts for a
registration that was disabled or belonged to a previous server. Android
shows the alert outside the WebView and accepts a tap only for the saved
server and a single `/app/c/<id>` path. When the APK goes into the
background it releases the open conversation's readers; those readers
would otherwise suppress the server's alert. Reopening or returning online
refreshes the registered token. Gone or invalid tokens are pruned;
temporary failures do not remove registrations. No Firebase configuration
in the APK, or no FCM sending key on the server, leaves the rest of the
app available. A separate background connection was rejected because
Android can stop it; a separate notifier app was rejected to keep alerts
in the APK itself.

**Out, explicitly:** mirroring or cross-channel reading of any kind (revisit
needs a ruling here — Spin-off is the one ruled crossing: a copy plus a
bell, not mirroring), home-screen widgets, in-app voice mode, iOS.
(In-transcript interface blocks are a different thing — Intelligent UI
below.)

## Operator console in the PWA (ruling 2026-10-09)

Operator ask: the PWA becomes the operations surface, because Telegram is
the wrong client for long reads and state edits. Two doors onto one surface
share validation and persistence — a write lands identically either way —
and differ only in the self-lockout guard: the mini app refuses to remove
the *requesting* Telegram id from `operators`, the app door (no requester)
an empty list while Telegram is enabled. With `telegram.enabled: false`,
the app door may save `operators: []`.

**Boot independence (ruling 2026-10-22).** The app channel is the primary
door and never waits on Telegram: boot stands HTTP and every `/api/app/*`
surface before the deferred Telegram init task even resolves the bot
token — a held or rejected `getMe`, or a poll that dies mid-run, leaves
the PWA fully usable. The mini-app door (`/t/`, initData validation)
fails closed with 503 until a live `botToken` attaches.

**Non-chat page layout (ruling 2026-11-07, #168, operator pick).** The narrow reading column is the
chat's, not every page's. Non-chat pages use the full pane width, in one
column:
- Lists of like things are tables with columns (e.g. program | schedule |
  lateness | last run | next run | status), not stacks of cards.
- Long text keeps a readable line length (about 70ch) inside its own block:
  instructions, notes, diffs, file contents.
- A decision shows its evidence next to its reason, already open. An
  approval shows its diff without a click.
- Opening an item replaces the list in the same pane, with a back link. No
  detail panel: a third column reads as a double side panel (operator,
  2026-11-07). The Goblin panel beside chat pages is not a detail panel
  (#862, App navigation).
- A summary strip (counts that need attention) is allowed on top where it
  helps, e.g. Programs, Memory, Status.
- Chat stays as it is.

**Reminders on the Programs page (2026-12-21, #1195).** A "Reminders" table
sits above the programs, only when one exists. It lists every active
reminder, one-time and repeating, with its text, when it comes next in words
and Cancel. Cancel acts at once; it has no Undo, as the page has none. The
list is the `reminders` live topic, so a reminder the chat sets or cancels
appears or goes while the page is open. Routes: `GET /api/app/reminders` and
`DELETE /api/app/reminders/<id>`; a second cancel answers 404 with a plain
reason.

Restoring dropped memory exchanges ("Save them now") is design only; it
waits for memory tuning and is not built. Dropping them cannot be undone.

**State viewer (ruling 2026-10-11, operator ask).** Read-only view of
`$GOBLIN_HOME` beyond the console — reads, never writes; `auth.jsonl` is out
forever (no route may ever render it, structure included). Two layers, each
sufficient: zod validation of every name/path/param, then containment in
**realpath space**, so neither lexical traversal nor symlink indirection
escapes; symlinked skill dirs don't list or read, the base must be a real
directory inside the catalog root, and a link resolving back inside its
base serves. The log is a bounded server-side tail (no whole-file pull, no
wide-open dump). Attachments: svg absent from the content-type map (it
downloads rather than renders same-origin), read-back serves inert bytes.
An attachment's object URL belongs to the row's lifecycle, not render state
(ruling 2026-10-13, #19): a fetch resolving after unmount mints nothing,
unmount revokes. Tails mount on both doors; the mini app gets no pages. The
app settings editor is the only settings UI; the Telegram door renders its
telegram mode (design/telegram.md → Mini Apps, ruling 2026-10-10). Dirty
settings ask before discarding, browser Back/Forward included; unrecoverable
direction/distance retains the draft with a warning — never overwrite
history or guess. "Dirty" is the departure flag, not the serialized diff
(ruling 2026-10-13, #15): a blur-commit provider name is draft state no
serialized field sees; a pending name holds autosave and refuses explicit
Save. The ask is an in-app sheet, not a blocking `window.confirm`, so the
page keeps running under it (ruling 2026-11-20, #802): the host tells the
editor "asking", then the answer (`app/src/leaveAsk.ts`, both doors).
Autosave holds while the sheet is open, never writes after Discard, and
resumes after Cancel — a write under the sheet made Discard a lie and
cleared the "unsaved" pill under a declined ask; a late answer whose target
is gone (Back then Forward under the sheet) releases the hold and is dropped.
Async creation retains no navigation authority after dismissal;
composer restores go only into their originating composer, never over
newer text; memory pagination belongs to the loaded filter.

**Composer drafts are durable (ruling 2026-10-20, operator ask: the
Ctrl+W emacs habit closes the tab mid-composition).** The composer's
text persists per scope — the conversation or the empty start state —
in same-origin localStorage beside the note draft:
restored on mount, stored on every change (no debounce — a close at
any instant has the last keystroke), removed by an accepted send; a
declined or fenced send keeps it, so it survives navigation and
remount until sent or typed over. Returning in the same tab while a
send awaits confirmation keeps that draft editable and blocks a duplicate
send. Acceptance removes the sent prefix and preserves later edits.
No close guard rides on it: closing
costs nothing once nothing can be lost, and the settings/note
beforeunload prompts exist precisely because those edits have no such
persistence. Storage always holds the latest local draft, so a restore
can never land over newer text; the one-shot restore rulings stand
unchanged beside it. The message that starts a chat is saved as that chat's
draft before it is sent, so a failed first send returns it to the composer. An unreadable record stays in place behind an
error line until the first write replaces it. The draft holds its chips
too (below).

**Attachments sit in the text, as in T3 Code (ruling 2026-12-29, #1399;
replaces the files-above-the-text ruling of 2026-12-28, #1388).** An image is
a thumbnail above the text and a chip at the cursor. The chip is only a
mention: deleting it keeps the thumbnail, and the image is still sent. The
thumbnail's × removes the image and its chips, and asks first if the text has
one. An image added while the message has no words gets no chip. Any other file
is only a chip in the text, and goes when its last chip goes. Backspace at the
start of the text removes the last image, as × does; a held Backspace stops at
the text. Undo and redo cover files and text in one order. Rejected: a chip
whose deletion also drops the image, because then a mention cannot be taken
back alone.

A skill or a [quote chip](../GLOSSARY.md) is added at the cursor, and is cut,
pasted and deleted like one character (rulings 2026-11-25, #942; 2026-11-26,
#954). Click a quote's text to see it and go to its source. Its comment
box starts closed and only opens from the pencil on the chip (operator,
2026-12-01, #950). On send, the chip becomes the #182 text
(annotation line, `>` block, then its comment), so the stored message, the
model, memory and Telegram see exactly what they saw before. The sent
bubble shows a normal quote.

- *The box* is one small ProseMirror editor: paragraphs, text and one chip
  node, no marks. ProseMirror is already in the client for notes. A
  textarea cannot hold a chip; markers inside a textarea were rejected
  because an edit can break a marker in half. Another editor library was
  rejected in #1388: none of its bugs came from ProseMirror.
- *A chip in the box is laid out as text*, joined to the word before it. A
  chip that is one solid block wraps alone, and the cursor before it is then
  drawn a line too low.
- *The draft owns its chips and files.* They stay with their own chat and
  survive a reload. Rejected: the old lists shared by every composer, where a
  file staged in one chat went out with the next one.
- *A failed upload is an error, not a file* (operator, 2026-11-26). It leaves
  the box, and an error line above the box names the file and the reason. An
  upload cut off by a reload fails the same way: the bytes are gone, so the
  line says to attach the file again. A send waits for running uploads.
- *A file saved above the text* (a draft or message from 2026-12-28) that is
  not an image becomes a chip after the words.
- *Stored shape:* a chip is the same part as before with `inline: true` in its
  data, at its place between text parts. Images without a chip
  follow the text without the flag. Old messages keep their bytes for the model and their look in the
  transcript.
- *Model view:* only for a flagged message, one text part with a label at
  each chip's place (`[image 1: a.png]`), then each item once, files behind
  the same label (`src/inline-parts.ts`). Part order alone was rejected:
  the Claude prompt adapter sends images ahead of the text.
- *Plain readings* (title, search, memory, copy) show a chip as its name in
  brackets.
- *A message given back* (Stop, Not sent, a cancelled send) puts its chips
  back in their places and its images above the text.

**The thread view's composer steals focus when it can (ruling
2026-11-07, operator ask).** It claims keyboard focus at the moments
the next keystroke is a reply — mount (thread open, branch switch,
the lazy create swapping the empty state), every busy → idle settle
(send accepted, stream done, stopped, failed), and the window
returning to the foreground (window focus; no busy check there —
coming back to steer a streaming turn is still typing into the box) —
so typing never needs a click first. "When it can" is a guard set:
the claim stands down while another text entry holds focus (sidebar
search, an inline note editor, a picker's filter), while a composer
popover is open — picker states and the context gauge's popover alike,
the latter matched by its `.composer-pick` class since its state lives
in the gauge — while any dialog is open, and on phone widths,
where focus() pops the on-screen keyboard over a thread the operator
just opened to read. The conversation-less composers keep their
explicit paths (the focusSignal of the sidebar's "New side chat"), and the
Rolling chat's "New conversation" takes that path once for the roll it
lands in (below) — stealing is a thread-view property, opt-in per
mount.

**A quote records its speaker (ruling 2026-11-08, #182).** The Quote
button knows which message bubble the selection lives in, so the quote
lands attributed: an annotation line above the blockquote —
`[quoting Goblin's earlier reply]` for assistant text, `[quoting the
operator's earlier message]` for the operator's own — with the wording
pinned in `quoteSourceNote` (app/src/chat/QuoteFab.tsx). The annotation is
draft prose, not metadata: it rides the sent message so both readers
see the source — Goblin in chat recognizes its own earlier words, and
memory extraction stops saving a quoted block as the operator's
statement (design/memory.md → quoted-speech ruling; the annotation
above a surviving blockquote is the only layout that measured zero
misattributions). A selection with no single bubble — spanning
messages, in transcript chrome, a system notice — quotes unattributed,
as before: the button records the speaker, it never guesses one. The
Quote button appears below the selection after the mouse is released.
It may cover a few words on the line below (operator, 2026-11-26, #954).
If there is no room below the selection inside the transcript, the
button gets its own row below the transcript instead of covering the
selected text or flipping above it (operator, 2026-12-01, #950).
On touch, the row waits for the drag and selection changes to settle
before it can move the transcript.

**Transcript rendering (ruling 2026-10-21, operator ask: tables blow out
the column, the column wastes the desktop, machinery tags read as
prose).** Three transcript fixes, all render-side — history text is
never rewritten. Pipe tables render inside a scroll wrapper whose cells
carry `overflow-wrap: anywhere`, so an unbreakable cell (a sha256 in
code) shrinks the table's min-content and fits, and a genuinely wide
table scrolls instead of pushing the transcript column past its width —
the ui tool's tables already had the wrapper. The chat column width is
a selector, not a fixed cap: narrow (46rem, the default) and wide
(72rem) in the chat header's Chat tools menu, persisted per device in localStorage — a
phone and the desktop PWA legitimately want different columns; the mini
app door honors the stored choice read-only and the menu has no width item
on phone widths. A machinery tag line (`[delegation: …]`, `[program: …]`,
spellings owned by src/tags.ts) at a block start renders fenced as
`status`, not as a transcript paragraph — it is the event envelope, and
the prose after it in the same paragraph continues as text.

**System notices read like a message.** A system message that has words
of its own (a bot report, a reminder, news from a quiet job, an alert) is
drawn as a notice: a reply's size, colour and markdown, left aligned, with
a thin rule on its left to tell it from Goblin's own replies. It is often
the main thing the operator came to read, so it is not drawn small and
muted. The client tells the two apart by the text part alone; the server
has no notice kind. A system message with no text (a card) and the
"turn stopped" record keep the small muted event line.

**One-time reminders read as a notice line (operator, 2026-12-25, #1252).**
A fired one-time reminder is stored as the watch wake a time watch
produces, and the model still reads that envelope. On screen it draws as
one notice line, `Reminder: <reason>`, with no bubble and no Edit; the chat
list preview says the same words when it is the newest message. Reminders
that fired together share one stored wake and draw one line each; a wake
that also holds another event stays whole, so nothing is hidden. It is
recognized by the machinery origin stamp and the time-watch event shape,
never by its text alone, so the operator can type the same words as an
ordinary message. Older fired reminders with that stamp and shape render
the same way; thread, pull request and mailbox watches stay as they are.

**Small text keeps 4.5:1.** Every text token (`--app-fg`, `-muted`,
`-subtle`, accent, danger, success, warning) reads at 4.5:1 or more on
the page, the raised grays and the control fill, and at 3:1 or more when
hovered or pressed, in both themes. Muted and subtle stay apart from each
other and from the main text. `app/src/styles.test.ts` resolves the tokens
from the stylesheet and fails when one drops under. Change a shade in the
shared tokens, never in a single rule.

**A cramped column drops the width selector (ruling 2026-11-22, #891).**
The chat header never wraps. When the chat column is too narrow for it,
the Chat tools menu drops its Wide column item; the stored choice is kept. "Too narrow"
is the column's measured width, not the window's: the list and the
Goblin panel can each be open or hidden, so one window width gives
several column widths. A ResizeObserver on `main` sets `data-cramped`
below 400px (`CRAMPED_COLUMN_PX` in App.tsx) and the app leaves the item
out there. 400px keeps about 6rem for the chat title beside the
header's other controls; the header overflowed at about 290px.
Below 400px the column is far narrower than the 46rem narrow width, so
the selector changes nothing there anyway. The composer bar is
one row: a long model name is cut short, and below 560px
(`NARROW_COLUMN_PX`) the context figures become the ring. A desktop column
below 400px still wraps the bar instead of spilling past the box. During a turn, Queue sits directly left of
Send at every width (#901): the two share one group at the bar's end,
and a wrapped bar carries both to the next row together. In a child
chat, the `↑ parent` link gives
up space first, down to 2.5rem, before the chat's own title shrinks: the
chat's own name matters more than its parent's. Accepted limit: at
721–790px with a chat and both side panes open, the title gets 0–60px;
hiding a pane gives it room, and rename stays available from the list.

**One title on phones, no strip in own bubbles (decided by the operator,
2026-12-27).** At phone width a page names itself once. The top bar keeps
the title and the page's own heading stays for screen readers only. A bot
page is the other way round: its header keeps the name beside the avatar.
Where a pointer can hover, Copy and Edit sit to the left of the operator's
bubble, stacked in a cramped column, so the bubble holds no hidden row.
On touch they stay inside the bubble, always visible. Desktop titles do not
change.

**Chat header (ruling 2026-11-27, #984).** The chat title is on the left;
on chat pages it is the heading, and the word "goblin" stays only for
screen readers. Every tool is in one group on the right: a ⋯ Chat tools
menu (Context window, From this thread, Wide column), a divider, then
Goblin's avatar. Before this, each icon pushed itself right on its own, and
the controls spread across the whole bar. Not chosen: the tools as separate
icons beside the avatar. The operator tried both on a throwaway instance and
picked the menu. Accepted cost: the tools take two clicks.

**The phone bar folds three tools into a + menu (ruling 2026-11-22,
#897).** Desktop uses the same menu since 2026-12-28 (#1386). On phone widths, the attach items (Photos, Take a photo and Files on Android browsers; Attach a file elsewhere), Notes and Invoke a
skill sit behind one **Add** (+) button; Mic stays on the bar, since
voice notes are a main phone action. The tools are gated in JSX on
`usePhoneWidth`, not hidden by CSS. Send, Stop and Queue never shrink;
the model knob cuts its name short with an ellipsis and gives up the
remaining space. At 360px the bar has 326px of room; summed from the
measured item widths, the unfolded bar needed 409px idle and 463px
during a turn with a draft (Queue beside Send). The fold saves 72px;
the knob gives up the rest, down to about 28px during that turn, where
it is disabled anyway.
Rejected: wrapping onto two rows (takes transcript room on a small
screen), a ⋯ menu for memory and thinking (hides whether memory is on),
and shrinking alone (cannot fit the busy bar without going under the
2.25rem tap minimum). Accepted limit (ruling 2026-11-23, #904): the
supported floor stays 360px. Under it the knob has no room left and
Send sits past the composer box — 2.6px at a measured 320px; that
spill is accepted, not fixed.

**The message box says when it is not a main chat (operator ask,
2026-12-31, #1424).** The operator kept typing in side chats as if they were
the main chat; the title and the list row are not where the eyes are. Every
chat but a main chat has a small label on the box's top edge and a dashed
edge. The label says "Side chat", "Side chat with <bot>", "New side chat",
"Archived chat" or "Subagent chat"; the empty box also names the chat. A main
chat has no label, so its box does not change. While the app does
not know the chat yet, as when a link opens, there is no label: no label is
better than a wrong one. A side chat you just started keeps its label while
the list reloads. The words stay after
text is typed, and the label and dashes do not need colour. The label takes no
height, so the transcript does not move. Not chosen: a strip inside the box
with the label and the chat's name. It says more, but takes a line of the
transcript and repeats the header.

**Box-drawing runs (ruling 2026-10-24, operator paste rendered as
proportional-font noise).** A pasted ╔═╗ table, a file tree, a
diagram — alignment-dependent art that collapses in proportional
type. Two box chars open a run, any box char extends it, and a lone
stray stays prose. A run that tabulates cleanly (every rule line
agrees on column edges; every body line carries a vertical on each —
the right border alone may fall past a trimmed end) renders through
the same `.md-table` path as pipe tables: mid-rules name the first
band the header, a band's physical lines merge into wrapped cells,
and a separator-less table renders headerless rows where an empty
first cell marks a continuation. Any other run keeps its fixed-width
shape inside a `text` fence — scrollable, clippable, intact.
Render-side only; history text is never rewritten.

## Conversation outline (ruling 2026-10-24, operator ask; feel replaced 2026-11-07)

Operator ask: conversation navigation should be a joy. The outline
borrows t3code's timeline minimap feel, not its screenshots; see
[`Outline.tsx`](../app/src/Outline.tsx).

## Following a streaming reply (ruling 2026-11-21, #837)

Operator ask: when a reply is longer than the screen, show its head,
not its tail. On send, the view follows the reply only until the reply's
first line reaches the top of the transcript, then holds there; the
rest arrives below, and a "↓" button jumps to the end. Scrolling to the
end by hand follows the tail again; any upward scroll lets go.

A queued follow-up is held the same way when its message reaches the
transcript, unless the operator has scrolled up (#855). A steer joins the
running turn and keeps following the tail.

The follow mode changes only on the operator's input, a mechanism
borrowed from t3code's chat scroll: wheel, touch and page keys release it
at once, and any upward scroll the app did not make is the backstop
(scrollbar drags, keys outside the transcript). A scroll event that
ends at the end is not a reason to switch from following the reply to
the tail: the browser clamps the scroll position when content above
shrinks (the "…" row unmounting), and that is not the operator's input.
Content growth re-sticks in the same frame through a ResizeObserver, not
an effect a frame late. Replies already below the asked message when the
follow starts are never its head.
Turn-end is remembered in reply-follow state, so the follow resolves when
the reply head appears even if it mounts later.
The transcript turns the browser's scroll anchoring off
(`overflow-anchor: none`, as t3code's timeline does): the follow and the
older-page restore own the scroll position, and anchoring kept the view
at the end while a retried reply grew, so its head never held.
See [`useTranscriptFollow.ts`](../app/src/chat/useTranscriptFollow.ts).
One assistant card per reply: the waiting card shows only until the
reply has a part to draw (#415).

## Chat rail rows (ruling 2026-11-21, #838; #894)

Conversation rows are thread links with icon buttons on hover or keyboard
focus: Pin or Unpin, Rename, Archive; archived rows show Rename, Unarchive,
Delete. The buttons are a ui-sdk Toolbar, so each row adds one Tab stop and
Left/Right move between its buttons. Touch screens show no row buttons.
Pressing and holding a row opens a sheet with those actions through ui-sdk
`bindHold`, touch only; a held press never opens the chat. The open chat's
title is a menu with the same actions, which is also the path without
gestures. Swipe actions were considered and not taken. The list stays a
list, not a listbox, and Rename stays inline.
Projects no longer exist in the app. Old chats keep their links and now
show as side chats or on Archive. See the
[retirement decision](decisions/bots-and-side-chats.md).

## [Rolling chat](../GLOSSARY.md) (ruling 2026-11-21, #840)

> **Amended (operator, 2026-11-27; built in #978):** the Rolling chat becomes
> [Little Goblin](../GLOSSARY.md)'s main chat, and loose chats
> become its side chats ([decision](decisions/bots-and-side-chats.md)).

The chat list keeps all existing chats and adds one Rolling chat entry. The
DM's quiet-gap routing rule is shared in `src/rolling.ts` (`routeLane`). Each
[roll](../GLOSSARY.md) is an ordinary `app/` conversation tracked in
`app_rolls`, but it is hidden from the ordinary chat list. The gap reuses
`telegram.dmGapMinutes`. A roll starts a fresh conversation; it does not
rewrite the previous conversation's events or prompt prefix. The client shows
one roll at a time with a link to the previous one. Stitched scrolling across
rolls is a follow-up, not part of this work. The Telegram DM and the app
Rolling chat never share a current-conversation pointer.

**Wakes (2026-11-24, #923).** Work started in a roll wakes the newest roll
while its source remains a roll: programs, delegation notices, subagent
results and watches. A wake joins the newest roll and never starts one. The
destination is read when the wake is delivered, not when the work starts. A
durable wake moves in the transaction that appends its trigger; after that it
stays where its trigger is, so a later roll cannot run it twice. Mail and
program approval notices stay beside their card, because
they start no turn. Ordinary app chats keep their own wakes.

Rolls with the same wake destination share the active watch list, cancellation
rights, the 32-watch limit and the list of agent children. The original
conversation still owns each record. Side chats remain separate (#927).

**Starting a new conversation by hand (2026-11-26, #957).** `/new` and
`/back` are Telegram commands; the app's send path parses none. The Rolling
chat's context gauge offers "New conversation" beside "Compact now" on the
popover's last row. It starts a new roll at once,
after the latest roll, also while an earlier roll is open; the quiet gap and
the new-subject check do not apply. It is off while a turn runs in the
conversation on screen or in the latest roll; the server refuses it while a
turn runs in the latest roll. It starts nothing when the latest roll is still
empty: the operator then lands in that empty roll. Either way the landing
puts focus in the composer, on every width: it takes the explicit focus path
above once — opening that roll again later does not take it a second time —
and the phone-width guard does not cover that path. The draft of the
conversation that was on screen moves to the roll the operator lands in, and
it never replaces a draft already there; a draft in another roll stays there.
The earlier roll keeps its history, its pending input and its settings. The new
roll keeps the model and thinking level of the roll before it, like any
roll, and wakes follow the rule
above.

When a chat moves on without that button (a send, a voice note or another
device starts the new conversation), the typed text and the message box move
with it, and the box keeps the keyboard focus (operator, 2026-12-27, #1367). A
draft already in the new conversation stays, below the text that moves in.
This covers the Rolling chat and a send in a bot's main chat. A device that
was closed when the new conversation began keeps the text under the earlier one.

**Custom bots (#1006).** Each bot's main chat uses the same quiet-gap rule
and manual action, and keeps its own chain. Each new conversation keeps the
model and thinking level of the one before it. Saving a model or thinking
level on the bot page also sets the latest conversation, so it carries
forward. The bot's defaults (or the app defaults) seed only the first
conversation (ruling 2026-12-13, #1098). The first turn
builds the prompt with the bot's current instructions and `MEMORY.md`.
Earlier conversations keep their settings and prompt snapshots. Open them
with **Previous conversation**, or use **Back to latest** to return. Their
links still identify the same conversation. A plain send targets the latest
conversation even while reading an earlier one; retry and edit still target
the conversation on screen. Wakes follow the newest conversation in the same
main chat. Side chats do not roll.

**Client.** The PWA shows loose chats as side chats under the Little Goblin
row, which uses Goblin's avatar. `/app/rolling` shows one roll
at a time; when a newer roll begins, its transcript starts with
"— new conversation —" and a link to the previous conversation. Older rolls
show an "Earlier conversation" bar with "Back to latest". A `/app/c/<id>` link
to a roll opens it in Rolling chat and normalizes the URL to `/app/rolling`.
Plain sends on this page always go through the rolling lane, even while an
older roll is open; retry and edit act on the roll on screen.
A send that lands in another conversation hands its reply follow to the view
mounted for that conversation.
When the app becomes visible again (a phone PWA resumed from the
background), the live store reconnects its feed and re-reads every list
topic whose announced version moved, and the open chat re-reads its
transcript and reopens the conversation's event stream, so a roll or reply
that landed while it was hidden shows without a force close.

**Side-chat page size (ruling 2026-11-27, #1000).** Little Goblin's open
side-chat list starts with five conversation rows. Marked, pinned, and
currently open rows stay visible even when they fall outside that first page.
"Show more" adds five rows at a time and counts the rows still hidden. The cap
is a sidebar presentation rule: it archives or deletes nothing, older chats
remain searchable, and a reload starts at five again.

## Streaming members & resumable streams (ruling 2026-10-04)

The reply belongs to the conversation, not the connection that submitted
it. Two defects shared that root (audit 2026-10-04): a second client
submitting mid-turn received an empty stream; a reload mid-turn showed
a finished-looking chat whose next send steered a ghost turn (#43).

- **Chunk fan-out.** Every *streaming* member receives the chunks; a
  throwing streaming sink is detached, never fatal; a streaming head
  claims the whole queue — one burst, one reply.
- **Join replay.** A member attaching mid-turn first receives everything
  the wire already saw, from sentence one; the wire log survives overflow
  recovery, so the resumed attempt continues the same wire.
- **Attach/reconnect (#678 PR1).** `GET /api/app/conversations/:id/stream`
  serves the wire log + live tail, 204 when idle. A separate
  `GET /api/app/conversations/:id/events` remains open per conversation,
  reports current live state, and emits turn-start/turn-end; the client
  reconnects with backoff. `POST /api/app/chat` only admits the durable
  submission and returns 202. The transcript reader is not owned by a send.
  The wire log is in-memory, live turns only — after a crash, history and
  no stream.
- **Idle reconnect reconciles (#79).** An idle 204 promises durability: the
  runtime persists a reply before retiring the wire, so history is final
  for every reply that could have been live at snapshot; the client
  re-reads history once on idle resume and merges by message id, never
  dropping a live local tail.
- **A stopped or failed turn reconciles too (2026-11-09, #408; pre-content
  2026-11-10).** Its one durable record is a `system` event under the
  streamed assistant message's id (design/runtime-turn.md → Unlanded-turn
  progress), so the merge compares role as well as id: the durable record
  replaces the local partial instead of standing beside it — including an
  empty optimistic assistant when the turn ended after the wire's `start`
  but before any part. A turn that never opened the wire records under a
  fresh id and draws as a plain system message; either way exactly one
  record shows, immediately and after reload. The record draws as the
  reply the operator watched, marked Stopped / Failed / Interrupted, with
  the model-facing text in a closed fold; a tool part with no result
  reads "no result recorded", never a running shimmer. Its one action is
  Retry, below (Editing a prompt & branching).
  Stop answers after the turn settled (`settled` in the response, false
  only past the 5 s bound) and the client refreshes then.
- **Conversation subscription (#678 PR1/PR2).** The `/events` subscription
  stays open while the view is idle and sends its current live state, then
  turn-start, turn-end, and pending-input notifications. The transcript
  reader is separate: it attaches to `/stream` on a live state or
  turn-start, and turn-end reconciles durable history by message id,
  preserving #79/#408 merge rules. A dropped event connection reconnects
  with backoff and its state event resynchronizes the reader. Sending never
  owns or replaces that reader.
- **A missed rewind reconciles from the history window (#1183).** An edit
  or retry can happen while the event connection is down, and the state
  event does not replay it. The client remembers which rows the server is
  known to store, and since which history read. A later read that lacks
  such a row discards it. A row the server is not known to store, such as
  a pending send or a live reply, stays after the history. When a turn
  ends, or a newer reply starts, earlier streamed replies count as stored.
  Rows above the window stay only while the window's first row sits at the
  same absolute index in the loaded rows; otherwise the client starts over
  from the newest page. A read older than the last applied one is ignored.
- **An idle state settles a send only from a newer connection (#1123).** The
  server emits turn-start before it answers 202, so an idle state from a
  connection opened after the 202 proves the turn ended: the chat stops
  Working and re-reads history. An idle state from an older connection
  proves nothing. If that connection was not in step before the send, the
  client opens a new one after the 202. A send without its 202 stays Working.
- **Pending input (#678 PR2).** Every app submit names `whenBusy:
  "steer" | "followUp"` (default `steer`; ignored on an idle lane). A busy
  send writes an `app_pending_input` row, not a history event. A waiting
  follow-up appears below the transcript as **Pending input** with a Queued
  badge; a waiting steer draws as a right-aligned user bubble after the
  running reply or its waiting card, labelled `Steer · waiting to be read`,
  with its edit and remove controls. The operator can edit a row back into
  the composer or remove it until a lane claim; a delete after claim returns
  409. The pending list also names the newest removed inputs, also after the
  turn ended, so every device can tell a removed steer from a taken one: a
  taken one stays on screen until its landing marker arrives. The claim
  splice and pending-row deletion plus history append run synchronously in
  one SQLite transaction. A steer may fold into the running
  turn; follow-up does not fold and runs as the next turn. A steer the
  turn took shows as a user bubble inside that reply at its landing point,
  live and after reload, labelled `Steer`; the work after it is headed
  `Continued for X`. Back-to-back steers in the same state show the label
  once. Old chats without a saved landing point keep the steer above the
  answer (ruling 2026-12-30, #1405). Telegram is unchanged: its message
  enters history at intake. Mechanism sources: Pi
  `packages/durable/src/harness/submissions.ts:148-161,253-300` and
  `inbox.ts:73-96`, with app transcript subscription from
  `apps/p2/plugins/chat/web.tsx`.
- **Stop gives waiting input back (ruling 2026-11-25, #941).** Stop used to
  move unclaimed input to history without running it: it looked sent, and
  nothing answered it. Now Stop, shutdown, a crash and a claim that cannot
  be written all leave the row where it is. A row with no turn in the lane
  is **Not sent**. The status
  is derived, never stored, so no restart can make it wrong, and no later
  turn claims it. The client that pressed Stop puts every returned message
  in its input box, in send order and ahead of newer text, and deletes the
  rows only after the box holds them: a lost response can leave a
  duplicate, never a loss. An edit keeps the text on the device until the
  box holds it, so a lost answer or a reload brings it back; a message a
  turn already took does not come back. The saved text belongs to the tab
  where Edit was pressed. Another tab takes it only once that tab is gone
  (Web Locks); when several tabs are open, one of them claims the text
  first. A browser without Web Locks keeps the old behaviour. When no box
  can take it, the row waits under the chat on every device until the
  operator taps it back or removes it.
  A steer the running turn already claimed stays in history; the model may
  have read it. A Not sent row stays with the roll it was typed in.
- **The composer (#678 PR1/PR2).** Send during a turn POSTs as a steer;
  Queue POSTs as a follow-up (Alt+Enter is the alternate action). Neither
  action stops or replaces the live transcript reader. The Stop action
  still stops the turn. An aborted reader doesn't ring the done bell.
  On phone widths or a coarse primary pointer a bare Enter breaks a line
  instead (ruling 2026-12-02, #1041): the on-screen keyboard has no
  Shift+Enter chord, and Send and Queue already sit on the bar. The pointer
  rule covers tablets and rotated phones past the width breakpoint.
  In newline mode Ctrl+Enter (Cmd+Enter on Apple keyboards) sends or
  steers from the editor, and Alt+Enter remains the queue shortcut for a
  hardware keyboard; otherwise Enter sends or steers and Shift+Enter breaks
  a line.

## Model/thinking scope (ruling 2026-10-06)

Each app conversation stores its model and thinking level at creation and
retains both until the operator changes that conversation. An untouched new
chat uses **app defaults**, never Telegram's selection. A model or thinking
choice before the first send (ruling 2026-11-23, #911) stays in that composer:
preview validates and clamps it without writing defaults, then creation
receives the pair before the first turn. The first rolling send can carry the
same choice. If another tab has already started the first roll, the send
refuses the draft choice rather than changing that roll. Each later roll,
automatic or manual, keeps the model and thinking level of the roll before
it, and app defaults cover standalone chats and the first roll (ruling
2026-12-12, #1097). A bot's main-chat conversations follow the same carry
rule; saving on the bot page also sets the latest main conversation, and
bot or app defaults seed only its first conversation (ruling 2026-12-13,
#1098). Telegram spin-offs also use app defaults; Spin-off
copies history and memory policy, not model settings. Patches never
create rows or expose Telegram settings and precede any snapshot/config
mutation; favorites and the provider registry stay shared, not
per-conversation. Removing a provider moves every app chat still using it —
archived chats and agent chats included — to the app default model. Messages
stay; the old model choice is lost. Renaming a provider carries its chats
along to the new name. A running turn keeps its captured model, but its next
model step fails if that provider was removed or renamed. (ruling 2026-12-09, #1082,
#1085) App-default edits change only future
conversations (the Telegram mini app can edit both scopes; whole-file writes
preserve both).

Changes apply at the next admitted turn, not the next model step — no epoch
bump, abort, or interrupted answer. Running turns keep their captured
settings, queued successors use the latest, manual compaction resolves at
its lane job; a model change legitimately makes the next turn's cache cold.

An open composer follows a change made elsewhere (#1115): the live chat
list carries each chat's stored model and thinking level, and the composer
re-reads its config when they change. It waits while the operator's own
change is saving. The memory toggle does the same.

**Switch feedback rides the wire, not just the log (ruling 2026-11-13, #529).**
The config PATCH response adds `appliesFrom: "next-turn"` whenever a turn is
running on that conversation, and `thinkingClamped: {from, to}` whenever the
stored level moved onto the destination ladder; the composer renders each as a
one-line note — the same fields on the app-defaults PATCH carry the clamp.

**The memory toggle follows the same rule (ruling 2026-10-29).** A flag
write, never an epoch bump — a running turn finishes and
its retention is refused at the live gates (design/memory.md → exclusion).
Turning it on stops new recalls and new saves; recalls already sent stay
in the chat's requests (2026-12-15, #1138).
The composer's toggle also shows before the conversation exists — the
new-chat composer stages the choice locally and it rides into
`POST /api/app/conversations` as `memoryExcluded`, so the flag is decided
before the first message, not retroactively after it. The field is a
create-time assertion: on an existing id a conflicting value is a 409,
never a silent drop. A matching flag reopens plainly.

**Model picker (ruling 2026-10-21).** The settings sheet lists the
models.dev catalog for every configured provider — matched by exact
provider name, the openrouter kind, else the catalog provider's API host —
with favorites and the current ref pinned, newest release first and the
friendly name above its exact ref. One search field filters favorites and
catalog across id, name, and full ref; Enter picks the exact match or the
first hit. The typed `provider/model-id` path survives as the fallback for
anything the catalog doesn't know or when it is cold. The catalog is a
memory-or-disk read served on the settings response, never waited on:
opening settings cannot stall on models.dev (the boot warm refreshes the
catalog like it already does for openrouter), and a failed or stale
catalog degrades to the typed fallback rather than blocking a save.

**Codex catalog source (ruling 2026-11-01).** Codex-kind providers
are the catalog's one exception to models.dev: their list is the
ChatGPT backend's own account-scoped /codex/models (design/model.md →
Codex model catalog), so a signed-out codex lane still degrades to the
typed path.

**Picker scope (ruling 2026-11-01).** The provider dropdown filters
every model row — favorites and the current ref included — not just
the catalog groups: an unscoped Favorites block under a filtered
provider reads as the filter not working (scope "codex" used to show
only other providers' stars).

**Favorites are stars (ruling 2026-10-23).** The shared `ModelPicker`
sheet (Settings and composer) carries a star on every model row; a star
never picks. The composer's model knob is a menu — current model,
favorites by friendly name, then "All models…" opening the sheet — so
switching to an unfavorited model never needs a Settings round-trip.
Composer stars write one ref through `POST /api/app/favorites`
(`{ref, on}`, idempotent; adding requires a configured provider,
removing accepts anything so a stale entry can always leave). Settings
stars edit the draft instead, so its autosave never races its own etag.
The app config view carries the cached catalog for friendly names.

**Picker membership (ruling 2026-11-03).** Settings → Models owns a
curated membership list for the chat pickers, in one card: filter,
"Disable all", a shown/hidden count, "+ Add custom model", and rows
carrying star, ↑/↓ (segment-local — stars reorder stars, the rest
reorders the rest, never across), and a visibility switch, with the
rest under "Hidden from picker". The state is `pickerModels` in config
— **absent = the whole catalog is offered** (a plain settings save never
materializes it; the first toggle pins the display order the operator
was looking at), present = exactly these refs, in order, custom
catalog-unknown refs included, `[]` = none. Custom refs carry a second
config list, `customModels` (omit-when-empty): the inventory that keeps
a hidden custom — or a removed provider's retained ref — recoverable
from the hidden section; only the row's × drops it from the inventory.
Stars are orthogonal: they pin first *within what is shown*, so a
hidden favorite leaves the pickers until re-enabled — and a star
mutates the stored favorite spelling, not the row's display casing.
The composer knob menu reads current, enabled stars, then the enabled
rest (uncurated = today's favorites-only list); the sheet renders the
curated list flat instead of provider groups when one exists, and the
current ref keeps its row whenever the Favorites block doesn't render
it. The typed `provider/model-id` path survives any curation — exact
Enter resolution consults the catalog and the stored favorites
regardless of visibility, so a hidden model is always reachable without
a settings trip. Custom refs split at the first slash like every ref
(`splitModelRef`): namespaced ids carry slashes. Role-binding sheets
(app/telegram defaults, title, vision, image, fallback) still see the
whole catalog: curation governs the chat picker, not job picks.

## Visible controls (ruling 2026-11-07, #170)

A field, select or button must read as usable at rest, in both themes,
before it is touched.

## Settings shape (ruling 2026-10-23)

Operator choice: put routine settings in the form without exposing or
discarding advanced fields. Show credential status, not credential record
names or command text, and never replace a Pass-backed command from the UI.
Use presets for known providers. ChatGPT is an account, not a provider type;
its in-app login must not take ownership of the CLI's credentials. See
[Auth](auth.md#chatgpt-device-code-ownership) and the
[login contract check](../src/agent/codex/login.live.test.ts).

Switching a capability off does not mean deleting its setup. Restore it,
including fields the form does not edit, and do not invent missing setup.
Keep restart requirements visible; unavailable status is not confirmation
that a saved change is live. See the
[config save tests](../src/http/app-config.test.ts).

## Spin-off (ruling 2026-10-03)

Operator ask, paired with Rolling DM: durable work — something that runs,
reports back later, gets followed up on — needs a durable, named home in
the app; the DM stays the quick lane.

**Trigger: automatic, on delegation launch from the DM.** A `delegate` call
launched from a rolling DM (operator ask or goblin's judgment) spins off —
no model choice, no command. Nothing else triggers it: scheduled programs
post into the DM like any message, group topics keep their delegations,
app-conversation delegations stay put.

**A copy, not a move.** Moving would strand the operator's next DM message
("also make it use bun") — its answer appearing in the app, not where it
was asked. At launch goblin seeds an app conversation with a copy of the
DM's model view so far (summary + tail); the two diverge and are never
synced. The delegation pins to the app conversation, titled from the copied
exchange (fallback: the delegation's name); the tool result hands the model
the title and link, so the DM reply says where the work went.

**Background turns.** Notices (done, blocked, a question) wake headless
turns in the app conversation — they run and persist like client-driven
ones, nothing streaming; the app shows them on next open. For this, the
app channel mounts `delegate`; `program` and configured `mail` mount too,
with their decisions routed through the shared approval owners.

**Program updates show what changes** (#167). An update approval is a
comparison, not a bare candidate: the approvals response carries
`changes` — per changed field `before`/`after`, plus a collapsed line
diff for instructions — computed against the proposal's immutable base
(the same snapshot the Telegram card renders), never the live row. Unchanged
fields are omitted; the Attention card names the changed fields. The full
candidate stays one fold away. The diff is open next to the Approve/Reject
buttons (non-chat page layout rule), drawn by the same `DiffView` and
`src/line-diff.ts` as the skill-update diff — one differ, one renderer. A
schedule reads in plain words with the cron beside it ("Daily 07:00 →
Weekdays 06:30"); shapes `src/cron-words.ts` does not cover show the raw cron.

**A decided approval keeps its name and result (operator, 2026-12-25, #1252).**
A program, mail or bot card that left the pending list asks for its decided
item by the same authenticated door and id checks as the action route:
`GET /api/app/approvals/{program,mail,bot}/<id>`. The settled card shows the
program or bot name (or the mail subject, never the body) and its stored
state in plain words — Approved, Declined, Sent, Cancelled,
Expired, Uncertain, or Changed for a superseded proposal. A row a chat
delete rejected says Declined, never Approved; a missing row keeps
`Approval #N is no longer available.` A failed read keeps the same error and
Try again as an action. An approved action leaves the pending list before it
has run: the approvals response lists it in `workingActions` until it ends, and
its card reads the stored result again when it leaves that list.

**Telegram rings.** Every completed background turn that is not an agent
child pings the *current* DM — `<title>: <head of the reply>` plus a
link, appended as an assistant event (answerable in chat) and counted
for the gap rule. A chat with memory off rings with one plain line and the
link, with no title, reply or error text, because the DM copy is searchable
(operator, 2026-12-27, #1347); restart notices and the `sent to` line call it
"a private chat". A swipe-reply routes to the app conversation
(headless, so it rings back); the DM acknowledges `sent to <title>`
(delivery only). The ping → conversation mapping is durable by the
ping's message id, so replies after a restart still route.

**Links.** `{publicUrl}/app/c/<appId>` opens one conversation; the APK will
claim links under `/app/`. Unverified until then: Android's automatic link
claiming needs Google domain verification, which cannot reach a tailnet-only
host (the same wall as TWA) — expect a one-time "open supported links"
toggle.

**One URL list (#180).** `src/http/app-routes.ts` is the only list of client
paths (pages, `/c/<id>`, `/c/<id>/window`, `/p/<id>`, `/n/<id>`). The server
serves the shell for exactly what `parseAppPath` accepts, and the client
parses and pushes through the same function, so a URL the client pushes
always loads on reload. Anything else under `/app/` is an asset or a 404.

**Landing rulings (stage 2, 2026-10-03).** Every operator id gets the ping
as a private chat, one per account. A deleted app conversation drops the
notice with a warning (no retry loop). The fork takes the delegation's name
first (what the DM reply quotes), then the title model retitles; operator
renames always win. A launch that doesn't start (cap reached, failed)
deletes the fork. The ack goes once per replying chat (coalescing can merge
replies). Deep links apply once after the first list load; an unknown id
falls back to `/app/`.

## Editing a prompt & branching (ruling 2026-10-24, operator ask)

The PWA gets the two chat affordances the operator expects from ChatGPT:
rewrite one of his own messages, and fork the conversation at a reply.

**Edit is a rewind in place, not a version tree.** The edited user event and
everything causally after it are deleted; the replacement is appended as a
fresh turn in the same chat, and the same assistant lane answers. A tail the
edit will drop is confirmed client-side first — `branch` is the
non-destructive path, so the prompt names it. Nothing keeps the old tail:
that is the point, and it is why the write is one transaction. Rendering is
the message box inside the bubble, so chips can be moved, added and removed
(ruling 2026-11-25, #942; replaces "only text is rewritten"). Parts that the
box cannot show ride into the replacement unchanged.

Retry is an edit with the same text: the same rewind, so the reply it
replaces is deleted, not kept above the new one (operator, 2026-11-21).

**Retry sits on what the newest message got (ruling 2026-12-24).** That
is its reply, or the Stopped, Failed or Interrupted record of a turn that
ended without one, because Retry always runs the newest message again. The
record's button is always shown, not only on hover: it is the way on from a
dead end. An older answer above such a record has no Retry: there it read
as "redo this answer", and it did not. A message with neither a reply nor a
record has no Retry; Edit, then **Save and resend**, does the same.

After a Retry or Edit commits its rewind, the conversation event stream
sends `rewound` with the cut message id and its replacement id. Other open
views drop the deleted tail and reload history, so the old reply does not
remain visible until a full reload.

A failed edit keeps its box open with the new text. If the answer was lost
but history shows that the edit landed, the box closes; if the text changed
since, the box moves to the landed message. If the message is gone, the text
goes to the composer. The open box is not saved, so a reload drops it.

**The cut is causal, not positional.** Events are cut at
`COALESCE(anchor_seq, seq)`: a late answer to an earlier question belongs to
that question's span and survives an edit below it, exactly like the
compaction boundary rule. The dependent sweep is part of the same
transaction and keys on the same causal event set, not the raw seq —
compactions whose `boundary_seq` reaches the cut, `memory_contexts`
anchored at or after it (a recall anchor is a user-event seq, already the
causal key), the `event_projections` of the cut events — the overlay rides
the event it rewrites — and app `reply_ratings` on the cut events, whose
rows denormalize the event's seq and anchor so the causal key evaluates on
the row. A surviving late answer keeps its projection and its rating.
Queued retention for the dropped exchanges is cancelled after commit
(`cancelAnchoredFrom`); **already-retained memory is out of scope** — the
memory service owns it, and the store cannot unpublish what has landed. An
archived chat auto-unarchives, like any other activity.

**Seqs are never reused.** `conversations.seq_highwater` records the highest
seq the conversation ever wrote; an append starts above `MAX(seq)` and the
high-water mark. Without it, a rewind would re-mint the deleted tail's seqs
and silently re-bind stale rating and journal rows to new events.

**Branch is a copy through one durable message.** `POST
/api/app/conversations/:id/branch` with `{messageId}` creates a new app
conversation holding the source's causal prefix through the selected event,
then returns 201 and the client opens it. The source is never modified. A
branch copies the source's bot ownership, working directory, memory
exclusion, settings, contexts
anchored at or below the cut, and the projections of the events it copies,
and its compaction only when
`boundary_seq < throughSeq` — a summary reaching past the cut describes
events the branch does not hold. Ratings never copy. The title is
`<title> (branch)` and explicit, so the auto-title path leaves it alone; an
untitled source keeps a null title.

Both writes refuse while a turn is running (`runtime.busy` → 409): an edit
would race the lane's tail, and a branch would copy a half-written exchange
or an answer still owed to an interrupted run. Editing also abandons
interrupted runs whose anchor the cut drops before the store write, and
refuses 409 if one cannot be abandoned; runs anchored before the cut
survive. Telegram is
not in scope: `editMessageId` names a durable event, which only the app
channel addresses.

## App navigation (ruling 2026-11-21, #862, operator pick)

> **Amended (operator, 2026-11-27):** the left list holds only
> Little Goblin and the bots, with side chats under the open bot. Projects
> and the Chats section go. The right panel shows the open bot
> ([decision](decisions/bots-and-side-chats.md)). Built.

Goblin is someone you message. The chat is the main surface, and one panel
shows Goblin itself. This replaces the glyph gutter and thumb bar of
2026-10-24: thirteen equal glyphs made the app read as an operations
console.

**Start** (operator ruling 2026-11-24,
[decision](decisions/one-assistant.md), #919). The app opens in the Rolling
chat, at its newest roll. New chat is a small button, and old chats stay. This
is for a fresh open of `/app/`, on a desktop and on a phone, and the URL becomes
`/app/rolling`. A link or a notification opens its own page. A reload of the
chats screen or of New chat stays there: its history entry already carries the
app's tag.

**Desktop.** No glyph gutter and no icon rail. Three quiet columns
(operator, 2026-12-28, #1386, approved mockup; the reference was Meta's
Muse):
- Left list: a Search pill with a Settings gear beside it; then **Main
  chat**, **Side chats**, Bots and [Active](../GLOSSARY.md) (see [Home
  screen](#home-screen-rulings-2026-11-23-919)). The Side chats heading
  folds the list and carries two icons: Archived chats and New side chat.
  A chat is one line: no preview, time or avatar. Active rows keep their
  second line, because it says what waits. There is no menu or link at the
  bottom; the operator rejected loose "Archived" and "Settings" text there.
  The sidebar toggle still hides the whole list.
- Centre: the chat ([below](#desktop-chat-column-ruling-2026-12-28-1386)).
- Right: the [Goblin panel](../GLOSSARY.md), beside chat pages
  only. Non-chat pages keep the full pane width (#168). The panel can be
  hidden; open or hidden is a per-device preference in localStorage, like
  the chat width. An open desktop pane (below) takes its place.

**The Goblin panel**, top to bottom:
- Goblin's avatar, name and status. "Working · N jobs" puts a spinning ring
  round the avatar; otherwise it says "Idle". N counts busy conversations
  (a running turn, queued input or a compaction: `runtime.busyConversations()`)
  plus delegations that are starting, running or need input. Under
  `prefers-reduced-motion` the ring stands still.
- [Needs you](../GLOSSARY.md): the Attention items, newest first like
  the sidebar (operator, 2026-12-10, #1089). "See all" opens the Attention
  page, newest first inside each of its sections. Each item opens its
  target, where its evidence already shows. The panel never decides an
  approval: an approval shows its diff before the decision (#168).
- Three icon tabs (operator, 2026-12-28, #1386). Activity starts with
  open [to-dos from Notes](projects.md) when there are any. It previews
  three items per list and two lists at first. The count and expanded
  view include checklists beyond the first page of active notes. Tick
  an item in place or open its text to select it for a reply (#1406).
  The title opens the whole list. Detail stays beside chat, with a
  summary, progress, open steps, collapsible completed steps and updates.
  Back brings the step or list back into view and returns focus to it.
  Undo stays available when switching between the list and detail in
  the same panel, even if the save finishes after the switch.
  Open note leads to the editor. Open chat opens the exact conversation
  linked to the note if it is unarchived and in the current bot's scope.
  This includes earlier main conversations beyond the history list.
  Reply adds the title and any selected step to the existing draft.
  It uses the linked side chat or the latest main conversation, even
  when the link points to an earlier main conversation. Without a link
  it uses the bot's main chat. Leaving before the composer loads cancels
  the pending reply. The operator sends the reply.
  Scheduled work follows, then busy conversations, delegations, program runs and
  [feed posts](posts.md) (#845). Scheduled work is programs and active
  reminders, each with its next time, soonest first together, with paused
  programs last (operator, 2026-12-25, #1244). It shows two and hides the
  rest behind "Show N more". "Nothing scheduled." shows only when both are
  empty; a load failure says so. A bot's panel shows only what belongs to
  that bot. Memory: recent memories, or a bot's `MEMORY.md` (#1005).
  Library: notes and files. Each tab ends with a link to its full page.
  Activity shows eight rows; when it hides any, "See all" opens the
  Activity page (`/app/activity`), which lists every row and pages through
  older posts ([posts](posts.md#shape), #892).
- Activity rows (ruling 2026-11-24, #931; 2026-12-28, #1386). A delegation
  shows its name, never its brief: one long brief filled the panel and hid
  that the work had failed. "Running", "Today", "Yesterday" and "Earlier"
  group the rows. Each row is short: an icon tile, a title, one or two
  lines and a time. The tile and the words show running, needs input, or
  failed (red). A post shows the short title Goblin wrote
  ([posts](posts.md)) and opens in place to its full text. A program row
  opens Programs.
- The avatar opens [Goblin's profile](../GLOSSARY.md): the
  Status, Memory, Skills and Log pages under one header that links them.
- No Computer tab: a desktop shows from its Browser card instead (#863).

**Desktops in a chat (operator, 2026-12-08, #863).** A computer child's
spawn shows a Browser card under the fold: its status ("Working",
"Waiting for you", "You have control", "Finished") and a small live
picture while the child is active. Open preview shows that desktop in a
pane beside the chat, where the Goblin panel was; on a phone it fills the
screen. The pane has Stop (while the child runs), Take control of the
browser, Done, hand back (while the operator has control) and close. It
closes when the operator opens another chat. Closing the pane, leaving
the chat, or showing another desktop in it hands control back, exactly
like Done (operator, 2026-12-08, #863): a held lease would pause the
child for up to 10 minutes and then lapse without telling Goblin. If the
tab dies or the phone sleeps, control stays until the lease runs out,
with no notice (accepted). While the pane shows a desktop, its card drops
its own live picture. The transport, the lease
rules and the hand-back notice are in
[agents](agents.md#live-view-and-operator-control-operator-2026-12-08-863).

**Phone.** No tab bar and no More sheet. The chats screen is one back step
from every page, the Rolling chat included. Goblin's avatar, in the chats bar
and in a chat's header, opens the Goblin panel as a bottom sheet. The Telegram
door keeps its drawer: its two pages don't warrant more.

**Data.** The panel's lists are live topics: attention, delegations,
programs, reminders and activity refetch when `/api/app/live` announces
their version moved (see "Live state" below). The activity route lists busy app
conversations and counts busy conversations on other channels, so a
Telegram turn still counts as work.

**Subagents (operator, 2026-11-26, #961).** A subagent is never its own row.
Running, it nests under its parent's row, which stays in Running while any
subagent runs ("Waiting on 2 subagents"). The chevron opens and closes the
nest; it starts open. When the open chat has subagents, a This chat group
lists all of them, finished ones too, so the panel is the way into a finished
subagent.

### Desktop chat column (ruling 2026-12-28, #1386)

- Replies and the operator's messages are bubbles; the operator's is tinted
  blue. Work headers and tool folds stay outside the bubble.
- A centred time label shows before the first message, after a gap of 30
  minutes, and at a new day.
- Model, token and speed text shows on hover or keyboard focus, with the
  reply's actions. Errors and "the answer was cut" always show.
- The composer keeps its controls on a row under the message box, always:
  **+**, memory, model, thinking, context, then Mic and Send at the end
  (ruling 2026-12-28, #1388; replaces one shared row, where the controls
  jumped as the draft grew and floated beside an attachment).
- Attach, Take a photo, Notes and Invoke a skill sit behind **+**, as on
  phones (#897). The Notes button shows on the row when a note is pinned or
  the panel was opened.
- While the panel is open, the header drops the "Bot page" link and the
  "Little Goblin" title, which the panel already shows, and the avatar
  button becomes a panel icon.

The phone layout does not change. It shares the panel sheet's new rows and
tabs, and the new dark grey background and blue accent. The Android app's
edge strips match the new background only from the next APK build.

### Home screen (rulings 2026-11-23, #919)

The list could not say which chat was busy, waiting or unread, and Goblin's
avatar stood for both the agent and the Rolling chat: its ring meant "busy
anywhere", so a tap on it opened a chat that was not the busy one. The list
is now the home screen, and the avatar means only the agent.

- **Order.** The Little Goblin row (always first), its side chats when open,
  Active, Bots.
- **[Active](../GLOSSARY.md)** holds items that need the operator
  and do not belong to a listed chat. It shows only when there is an item.
- **[Needs you](../GLOSSARY.md)** (amber `!`). The second line is
  what waits. It stays until answered; opening the chat does not clear it. An
  approval or delegation question without a chat is a row of its own and opens
  its target. A memory problem is not a row: it has no answer to give, it
  counts in the avatar's number and shows in the Goblin panel.
  A skill proposal's row scrolls the Skills page to that proposal, and both
  lists show the newest first (operator, 2026-12-10, #1086).
- **New reply** (accent dot, bold title). `read_seq` on the conversation is
  the newest event the operator has seen; a newer assistant event is new. The
  app marks it when the chat is on screen in a visible tab and no reply runs,
  so one device clears it for all. It marks the seq it showed, so a reply that
  lands meanwhile stays new. A chat that ends in a notice is marked through
  that notice, so its stored push does not ring again. The upgrade stamps every old chat as read. A
  branch or spin-off is born read. A subagent chat is never new: its parent
  relays the result.
- **Working** (accent ring). A reply, a subagent or a delegation of that chat
  runs. If one chat could have several marks, the first of these wins: needs
  you, its own reply runs, new reply, a subagent or delegation runs. So an
  unfinished reply is not "new", and an unread one is not hidden by work
  behind it.
- **The list item carries `busy` and `newReply` together**, from one read, so
  a chat does not drop its mark between "working" and "new reply".
- **A row you open stays where it is until you leave it.** The client holds
  the place the row had when it was opened. Pinning and archiving still
  act at once.
- **Subagents** never show in the chat list, pinned or not (operator,
  2026-11-26, #961). A running subagent still marks its parent working, and
  its question marks the parent needs you. The Goblin panel shows subagents
  under their parent chat. The Archive page skips them too. Deleting a chat
  deletes its subagents with it, after the same Undo window (operator,
  2026-11-26): a subagent has no place without its parent.
- **The Little Goblin row** shows the mark of any of its rolls (the newest 50)
  and opens the roll that has it, otherwise the newest.
- **[Side chats](../GLOSSARY.md) (2026-11-27, #978).** Every chat
  outside the main chat and other bots is a side chat of Little Goblin.
  Side chats show under their bot's row only while the row is open. Marked side chats come first, by mark and
  then newest; then pinned chats; then the rest, newest first.
  - **Open and fold.** A chevron on the row opens and folds the side chats by
    hand, so a phone can reach them (lead's pick, 2026-11-27). Opening
    a bot's main chat or a side chat opens that bot's row and folds the
    others. A fold by hand stays until the operator goes to another chat.
    The device remembers the last state for Little Goblin.
  - **Folded row.** The row carries the most urgent mark of its rolls and
    side chats. Its line names the side chat: "New reply in …" or
    "Working in …", or the question that waits. A click opens that side
    chat; a mark from a roll opens that roll, as before.
  - Search still finds side chats.
- **Row layout (operator, 2026-11-27, #984).** A row's mark, or its pin
  when it has no mark, sits between the title and the time, in every list:
  side chats, Active and the phone chats screen. Rows have no empty
  mark column on the left. The Little Goblin row always shows the avatar
  (28px), with its mark beside the time. Side chats have no indent; a thin
  line under the avatar joins them to the Little Goblin row. Project rows
  keep their chevron on the left. Search hits are matching messages, not
  chat rows, and carry no mark, as before. Since 2026-12-28 (#1386) the
  desktop list drops the avatar, time, line and indent; the phone chats
  screen keeps this layout.
- **Goblin's avatar** is in the chat header, and on a phone also in the chats
  bar. It opens the Goblin panel. Ring: busy anywhere, Telegram included.
  Number: the Attention items; `?` when they cannot be loaded.
- **Connection lost:** the marks go grey and stop.
- Marks differ in shape, not only in colour, and carry words for screen
  readers. Moves animate, except under `prefers-reduced-motion`.

Not chosen: the same marks with rows that stay in place; today's layout with
correct marks. Accepted limits: another device can show a new reply for a
moment before the open one marks it read. The open chat marks a reply read
only after its own history read reached that reply.

### Questions (rulings 2026-11-24 and 2026-11-26, #930; 2026-12-25, #1243)

A chat whose last reply asked the operator something looked like any other
new reply, and opening it cleared the mark. Goblin now asks with the `ask`
tool, and an [open question](../GLOSSARY.md) marks its chat
as [needs you](../GLOSSARY.md) until it is closed.

- **The model decides.** Code shows, keeps and closes questions. When a
  question is worth asking this way is Goblin's call, tuned by the operator
  through memory or AGENTS.md. The tool description says what the tool
  does, not when to use it, as for `post`.
- **The tool.** `ask` has three actions. `open {question, context?, options?}` adds a
  question to this chat, with up to four buttons. `list` shows the open
  questions of this chat; in a [roll](../GLOSSARY.md), those of every
  roll. `close {id}` closes one from the same set. App turns only, never a
  subagent, never a guest.
- **The card.** The question shows at the end of the reply that asked it,
  after all its text and above the reply actions, outside the Worked fold
  (operator, 2026-11-27, #984). It used to show where the call happened,
  so the question came before the reply that explains it. A button sends `[ask] <question> → <label>` as
  the operator's message, then closes the question. "No answer needed"
  closes it without a message. Buttons are off while a reply runs; "No
  answer needed" is not. A closed card says "Closed".
- **The card makes sense alone** (operator, 2026-12-25, #1243). It is often
  read days later. A real card packed background, news and question into one
  text, in shorthand from Goblin's notes, and never said why it had
  appeared. `context` is now its own quiet line above the question, and the
  tool description says the card is read alone. The Needs you item shows
  the context under the question. Rejected: better instructions with the
  one text field, because background and question still run together.
  Accepted limit: code makes room for the context, the model writes it.
  Chats that began before this keep the old declaration
  ([cache stability](../DESIGN.md#cache-stability)).
- **Typed answer** (operator, 2026-12-25, #1243). The card has a box for an
  answer that no button fits. It sends the same `[ask]` message as a button
  and closes the question. It is off while a reply runs, but keeps its text.
  The text survives a reload and a change of chat (operator, 2026-12-27,
  #1374). It is kept in this browser's localStorage, one entry per question.
  It is removed when the answer is sent, the box is emptied or the question is
  no longer open. Archiving the chat also removes it. If the question closes
  elsewhere while the app is shut, the text goes the next time the app opens.
- **A dismissal reaches Goblin quietly** (operator, 2026-12-25, #1243). "No
  answer needed" still sends nothing and starts no reply. The next turn in
  that chat, or in the newest roll for a rolling-chat question, carries one
  line that says which question was dismissed. This replaces the
  2026-11-24 rule that Goblin was never told: a plan or note that still
  said "pending" could ask the same thing again. The line is added to that
  turn's new input and replays at the same place, like a pin notice.
  Only the newest roll gets it: a retry in an older roll does not use it up.
  Editing the message that carried it makes it due again. Dismissing a
  paused handover tells nothing.
- **Closing.** A question stays open until a tap, "No answer needed", or
  Goblin's `close`. A message about something else does not close it. In
  the Rolling chat a plain send goes to the newest roll, so a question
  asked in an older roll is closed from the newest one. A bot's main chat
  days count as one chat in the same way.
- **The mark.** Each open question is a Needs you item, `Asks: <question>`,
  that opens its chat. Archiving hides it; unarchiving brings it back.
  Deleting the chat deletes it. Editing or retrying drops the questions that
  the dropped replies asked.
- **Not chosen:** marking `ui` buttons and forms (Goblin rarely uses them,
  and three of four sets were menus where nothing waits); marking replies
  that end in `?` (half are offers such as "Want me to…?"); the operator's
  next message closing every question (in the Rolling chat it is often
  about something else); the AI SDK's client tool without `execute`, which
  holds the call open until the answer. `ui` buttons stay as they were.
- **Accepted limit:** a question asked by a reply that never landed (a
  crash mid-turn) marks its chat with no card to answer it. Goblin can
  still close it.

### Live state (ruling 2026-11-23, #918)

App lists went stale. A chat started on another device never appeared, a
subagent appeared only when its parent's reply ended, and Programs,
Delegations and Skills loaded once and stood still. The server now
announces which list moved, on one stream. Each list route still serves
its own body.

- **The [live feed](../GLOSSARY.md).** `GET /api/app/live` sends
  `{type:"versions", versions}`: one version for each topic in
  `app-live-topics.ts`. The first event comes on attach. Every later event
  is the whole map again, so a missed event or a reconnect needs no
  catch-up path.
- **A version is the body.** It is a hash of what the topic's GET would
  serve now, made by the same function. The GET echoes it as
  `x-goblin-version`, so the client re-reads only what moved. The `notes`
  version covers active and archived notes, because the app shows both;
  only the unfiltered notes GET carries it.
- **Why versions and not an event from each store.** No store calls an
  emitter, so no store can forget to. Other processes and other
  connections to the same file are covered the same way.
- **When the server looks.** Every 500 ms it reads `PRAGMA data_version`
  (commits from other connections), `total_changes()` (its own writes) and
  `runtime.busyConversations()` (lanes live in memory). If none moved, it
  reads nothing more. Every 10 s it reads all topics, for facts outside
  the database. Skills and skill proposals read many files, so they are read
  only then and when the first subscriber arrives. A new proposal can thus
  reach Attention up to 10 s late; the rest of Attention has no such delay.
  With no subscriber both timers are off.
- **It never counts as a watcher.** Push asks
  `runtime.conversationEventSubscriberCount`; the feed subscribes to no
  conversation, so an open app still gets its notifications.
- **A topic that cannot be read** gets an `error:` version, with one warning
  when it starts and one line when it recovers. The other topics still
  announce. The client re-reads it and shows the GET's own error. A skill
  folder with a problem follows the same rule: the sweep reads it every 10 s,
  so `listPickerSkills` logs when a problem starts and when it ends.
- **Cost, measured.** 1000 chats, 500 delegations with 5 KB briefs, 200
  notes and 50 skills: 25 ms for one read after a change, at most twice a
  second. `listAppConversations` keeps each chat's preview until its last
  event id changes; without that the same list took 82 ms.
- **Rejected.** An emitter in each store: every new writer can forget it. A
  10 s client poll: offered, not chosen. List bodies on the stream: a second
  read path beside the GETs.

**Client rules.** One store in the app shell (`app/src/live.ts`) owns the
feed and one copy of each list. It starts after the auth gate passes.

- **When it re-reads.** A list on screen re-reads when its announced version
  changed since its last read began and is not the version it holds. While
  the feed is down, opening a page re-reads that page's lists. A failed read
  keeps the old data, shows the error above it, and tries again every 10 s
  while the page is visible. A read with no whole answer in 30 s has failed. A page whose own load failed says what did not
  load and offers **Try again**.
- **Words and dates.** Buttons use sentence case ("Try again", "Fetch file").
  A date with a time reads like "Nov 7, 04:04 PM" (`ts` in `opsShared.tsx`);
  the user's locale picks the clock.
- **Own actions do not wait for the feed.** After an action the client
  re-reads the lists the action changed, so it works with the feed down.
  Only an own action clears a row error; a background re-read does not.
- **The feed's life.** Hidden page: no feed. A feed with no event in 10 s or
  no byte in 40 s is dropped and opened again. Three visible seconds without
  a live feed, offline included, show "Reconnecting. Marks may be old."
  under the search field. A 401 on the feed stops it, and the conversations
  read decides if the token is dead.
- **Not on the feed.** An open note re-checks on window focus: its own saves
  move the notes version, and a re-check at each save could race a newer one.
  An open chat has its own event stream, dropped after the same silence as
  the feed; the chat then connects again and re-reads its history. The
  results of approved actions and the decisions on actions, bots and skills
  send `history` on it after their note commits. Memory, Status, Files, Log and
  Settings load as before. The Attention page still polls memory status
  while it watches a retry.

**Avatar.** The profile uses the operator's transparent pixel art: the
goblin sits 3 px left of its original position at panel size. The fixed
circular crop shapes the shoulders but leaves the ears and hair intact.
A thin solid gray ring follows the crop, with no fill behind the goblin.
The navigation avatar and installed app icons keep the original art.

## The app wire must never idle — SSE heartbeat

Ruling 2026-10-07, from a failed operator turn: the app showed "The turn
failed: Error in input stream" mid-turn while the log insisted
`app stream finish: completed` — the turn had finished, streamed into a
socket the client no longer had.

**Cause (probe-verified on the box, bun 1.4.2).** `Bun.serve` closes
connections that send no bytes for its `idleTimeout` — 10s by default: a
silent SSE died at exactly +10.0s in a scratch repro, while comment pings
every 5s survived the full 25s. A `git clone` or long diff silences the
stream for tens of seconds; the first >10s silence killed the wire 3 minutes
before the turn ended — and the writer swallowed the enqueue failure,
fail-loud broken.

**The rules.**

- Heartbeat: an SSE comment (`: ping`) after 5s of wire silence — comments
  are skipped by parsers and by the SDK client's `eventsource-parser`
  (firstCharCode 58), warming the wire without touching the stream; the
  silence check samples well under the threshold period, since an equal
  tick period phase-locks with arriving chunks and never fires.
- `Bun.serve` sets `idleTimeout: 255` (the max) — a ceiling behind the
  heartbeat, not a substitute.
- Wire death is loud, turn death is not: client-gone and controller-closed
  log warns with the conversation; the turn keeps running — durable history
  plus the resumable attach stream mean a reload re-watches it. Only the
  wire is lost, and now it says so.

## Context window view (ruling 2026-10-22, operator ask)

Show what the model actually received, not what a second assembler would
build now. This borrows pi's `/share` evidence-first viewer, not public
sharing: the view is private, read-only and a full page. Keep the latest
completed call's text, not a second copy of media; historical call metadata
is not historical prompt content. Show missing or stale data honestly.

Lead with what decides the next request, and keep raw parts closed by
default (#178). Capture failure must not fail a reply.

Forgetting purges every capture because recalled text cannot be attributed
reliably here, and an in-flight capture must not restore it. A newly minted
conversation must not inherit the deleted one's capture. See
[`window-capture.test.ts`](../src/window-capture.test.ts) and
[`WindowView.test.tsx`](../app/src/WindowView.test.tsx).

### Trajectory tab (ruling 2026-11-25, operator, #951)

The view has two tabs. **Window** is the capture and its raw parts.
**Trajectory** draws each run as one row on its own time axis: a block per
model call, colored by prefix relation, and under it a thin bar per tool.
Width is time and empty space is waiting. The Model calls table lives in
this tab. The number tiles sit above the tabs, while "What takes the space"
belongs to Window and spans its width, so the chart starts right under the
tiles. Until a prompt is captured, the view opens on this tab, so the calls
stay reachable while the first turn runs. Tools that overlap in time sit on
separate lines, so two tools that run at the same time are both visible.

Each row is one picture for assistive technology: it names the turn and
the counts. The tools are also written as hidden text beside the picture,
so a screen reader can read each tool's name, state, duration and the
call that asked for it.

**Stamp.** When a tool is dispatched, the journal writes on the tool row
the id of the model call that asked for it (`model_call_id` on
`turn_tool_calls`, [`turn-journal.ts`](../src/turn-journal.ts)). It is a
pointer: nothing is added to the call record. At dispatch, the newest turn
call for the conversation is the one that emitted the tool, because the
next call cannot start before the tool's result is back. Only the turn's
own calls are recorded with a null purpose, so the lookup skips title,
vision, review and compaction calls. The lookup runs at every dispatch,
so it reads through an index on conversation and purpose. Without that
index SQLite sorted every call of the conversation each time: 2.2 ms per
dispatch at 20,000 calls. With it, 12 µs. The lookup never fails a
dispatch: on error the row is written without a stamp.

Matching by time alone was rejected. Both stores read the wall clock and
share no id. On a scripted turn with the call clock shifted 5 s either way,
a time rule put every tool on the wrong call. The stamp stayed right, on
both engines ([`runtime.test.ts`](../src/runtime.test.ts)).

What the first version accepts:

- **Which row a call sits in** is still placed by the run's start and end
  times. A call that began after every run ended goes to the "No run" row.
  A tool never leaves its call.
- **The time before the first tool starts** is plain. The journal does not
  say what a wait was, so the view cannot say "waiting on you".
- **One row per run.** A resumed turn is its own row, numbered with its
  predecessor's turn. Calls that match no run share one row, "No run",
  placed by the start of its first call.
- **A tool row without a stamp** (written before this change) falls back
  to the last call of its run that finished before it began. A tool that
  finds none is not drawn.
- **A replayed or skipped tool** has no start time and is not drawn.
- **A very short bar is a thin line.** A bar is as wide as its time, down
  to 2 px. The space around a label sits on the label, not on the bar, so
  it cannot make the bar wider. With that space on the bar, no bar drew
  under 0.7rem: a fast tool looked slow, and two short calls close
  together overlapped. The operator chose the true width over that
  minimum (2026-11-26). A bar under 0.7rem is then hard to point at for
  its tooltip.
- **The read trusts the stamp first.** The view lists the newest 200
  model calls. A tool row stamped to a listed call is read whatever its
  start time says, and the run of every listed tool row is read with it.
  The time bound applies only to rows without a stamp. More than 2000
  tool rows can qualify. The newest are kept. When a list is cut, the tab
  says so in one line above the chart: how many of how many it shows. The
  operator chose that note over a silent cut (2026-11-26).
- **The page follows a running turn (#960).** The app's live feed
  already says which conversations are busy. While this conversation's
  turn runs and the tab is visible, the page reads the trajectory alone
  (`?part=trajectory`: calls, tool rows, runs and the clock, no captured
  prompt) every 4 s, never two reads at once. Only calls and tool rows
  are replaced, so scroll, the open tab, selections and open blocks stay.
  The captured prompt is read in full when the page opens, on Refresh,
  and once when the turn ends. A hidden tab reads nothing and reads again
  when it is shown. When a read fails the page keeps its picture and says
  how old it is.

A call or a tool with no end is drawn as running only while its run is
still open. When the process dies it leaves rows open forever, so in an
ended run the same rows draw dashed grey as unfinished. An unfinished
call shows no duration, because none was recorded.

An open run's axis ends at the moment the view was read, not at its last
event. A running tool has no end yet, so with the shorter axis it shrank
to a sliver at the right edge while the turn was still going. The server
sends its clock with the view (`nowMs`), so a client with a wrong clock
cannot stretch or squeeze the row.

## Reply ratings (ruling 2026-10-22)

Assistant action bars carry record-only **helpful** / **bad** votes. The
store is channel-neutral `reply_ratings`: Telegram callback rows keep
chat/message identity; app rows key the durable assistant event's `seq`.
Votes append and reads are latest-wins. Nothing consumes the rows — model
view, history, FTS, memory, reviewer — matching the Telegram ruling; a
consumer needs a new ruling.

An app turn can persist several assistant events for one user anchor
(generated media, then its prose reply). The server, not the client,
chooses the voteable event: the last assistant event for each anchor, and
the last event in each contiguous unanchored assistant run. `/messages`
returns that list with the ratings, and POSTing any other id is refused.
The action bar refreshes the list after reconnect reconciliation and turn
finish, so a newly committed reply gets controls without a manual reload.

## Paged history (ruling 2026-11-13, #492)

`GET /messages` mapped the entire durable history with no bound — the
payload, the response and the rendered DOM all grew forever (the migration
audit flagged exactly this). It now serves the newest 200-message window
plus `start` (the window's absolute causal index) and `olderCursor`;
`?before=<cursor>` serves the next page up. No virtualization.

**Skeleton first, payloads for the window.** `historySlim` reads the whole
transcript's causal skeleton (seq, anchor, role, created_at — never
`data`): windowing, fold-mark placement and rateable-winner picks all need
the full order but none of the payloads. `historyData` then fetches
`data` only for the served window's seqs, so a big history never parses
what it won't serve.

**The cursor is a causal position,** `<key>:<seq>` naming the first entry
of the page just served; `?before` returns the window that ends right
before it. A mid-order anchored arrival sorts before or after that point
on its own merits — it can never skip a row or serve one twice the way an
index cursor would under inserts.

**Marks and ratings stay transcript-wide.** Fold-mark `afterIndex` /
`firstKeptIndex` are absolute — the client subtracts its loaded base and
holds marks below the loaded range until their page arrives.
`rateableMessageIds` and `ratings` cover the whole transcript on every
page: a later turn can demote a winner inside a page the client already
holds, so replace-not-union keeps the seam honest.

**The client keeps pages out of `useChat`.** Paged-in messages form a
durable-only prefix above the live window — `mergeTranscript` would park
them after the newest page, so they never enter the merge at all. They
are read-only: edit stays on the live window because a rewind's view
reconciliation doesn't cover loaded pages; copy, branch and rating work
anywhere. Loading a page shifts scrollTop by the added height so the view
doesn't jump.

**A search hit opens at its message (ruling 2026-12-24).** A hit names its
message id. The app opens the chat, scrolls to that message and tints it
for a moment. A message above the loaded window is read with
`?before=<cursor>&through=<id>`, which serves one page from the found
message (and a few rows before it) up to the cursor, so the loaded range
stays one unbroken run and nothing new is on screen. A fold needs no
special case: the app keeps folded messages in the transcript. A message
that an Edit or Retry removed opens the chat with "That message is no
longer in this chat." A failed read says so and offers "Try again".
Rejected: a separate view around the hit, which needs a second way to page
and to rejoin the live end. Accepted: a hit far back in a very long chat
loads everything after it.

**Chat search matches the start of each word (ruling 2026-12-24),** as note
search does: `groc` finds "groceries". The app's search reads a second index
that keeps words as written (`events_word_fts`), then fills any places left
from the stemmed index, so "walking" still finds "walked". Words as typed
come first. It is not substring search. The `history` tool's search is
unchanged. The first start after the upgrade builds the index from stored
messages (measured: 1.3 s and 19 MB for 50,000 made-up messages). An older
release opens the same database and its writes keep the index current.

## Interrupted turns (ruling 2026-11-16, #594)

A crash leaves a turn `interrupted` in the journal (design/runtime-turn.md →
The turn journal). There is no recovery surface: no card, no decide/resume
routes, no `/resume`. The interrupted run's history record — the rail's
system event — the boot notice and one push are the whole story; the operator
continues by sending a new message, which starts an ordinary fresh turn.
Legacy `interrupted`/`resumed`/`abandoned` rows still decode and render as
history; nothing acts on them.

**The chat shows what was written (operator, 2026-12-25, #1244).** The record
draws the words written before the restart, the line "Interrupted · Goblin
restarted before it finished", and Retry. The line also shows when nothing
was written, and under a message that a restart cut before its turn began.
That bare record is for the operator only: the model view skips
it, so the next request is the same as without it. Records from before this
change have no words to draw, so they show the line and keep their fold.

Each cut chat rings the app's devices once after the start, with no reply
text in the push. The debt is stored in the same transaction as the record,
so a second crash neither loses it nor rings twice. Like every other ring,
a push that a device's push service refuses is logged and tried once more
about a minute later, only to the devices still missing it; accepted: a send
that arrived but whose answer was lost may ring that device twice. A child agent, a guest
chat and a scheduled run in a chat of its own do not ring here: they have
their own notice. A scheduled run in an existing chat rings here, because its
alert is silent. A turn the operator stopped just before the restart is
recorded as Stopped and does not ring. A message stopped before its turn
began gets no record and no ring.

A reply that landed just before a crash rings after the start, with the same
key as the push the crash cut off, so a device that already rang does not
ring again. No push goes out for a chat the operator has read since.

## Archiving (ruling 2026-10-09)

Archive replaces delete as the rail's declutter action; an archived
conversation keeps everything (history, FTS hits, settings, pings,
`/app/c/<id>` links) — the stamp is list visibility, nothing more. Delete
is offered only on the Archive page (the rail offers archive, the archive
offers delete) and is undoable for a few seconds — see Undo below.

**Attachment blobs are never collected (ruling 2026-11-18, #704).**
`state/attachment-blobs/<sha256>` only grows: deleting a conversation or
the source workspace file leaves its blobs on disk. A blob is written
before the event that references it, so collection would race intake and
could strip an image from a message about to land; the operator chose
keeping every blob over any collector. Reopen this only with a new
ruling, not as a cleanup.

Archiving never fences a live turn (unlike DELETE's `runtime.stop`) — the
turn finishes into history either way. And **any appended event
auto-unarchives**: a delegation notice or a message sent via the ping link
brings a shelved spin-off back to the rail instead of accumulating replies
unseen.

### Archive page (ruling 2026-11-07, operator pick)

The archive grows without bound, so it is a page, not a rail section.
The phone chats list shows one `Archived N` link, shown only when
something is archived. The desktop list has an archive icon beside Side
chats, always shown, with the count in its label (ruling 2026-12-28,
#1386). Both open `/app/archive` (an app page key
in `app-routes.ts`, so it reloads). The page is a `.dtable` of every
archived non-child chat, newest-archived first, grouped by archive month,
with a client-side filter over title and preview and 100 rows per slice
("Show more"). Each row: title (the open link) · archived · last active ·
Unarchive · Delete. Rename is not offered there — open the chat to rename.
Chats from archived projects also appear here. The rail's archived list,
its disclosure state and the chevron are gone.
Options not taken: a capped rail list with "Show all", and search-only
(no browse).

### Undo (ruling 2026-11-07)

Archiving a chat and deleting an archived chat both raise a six-second
Undo toast (`undoToast.tsx`, a ui-sdk toast: announced to screen readers,
never takes focus, Escape or a swipe dismisses it). Delete keeps its confirm first (operator,
2026-11-07); the toast is a second chance, not a replacement. One toast at
a time; a newer action settles the older one, so only the latest is
undoable. Archive undo is an ordinary unarchive PATCH. Delete is
irreversible server-side, so the client holds it back: the row hides at
once, `DELETE` fires when the toast settles (timeout, × button, a newer
toast, `pagehide`), and Undo just un-hides the row — no request. The six
seconds keep running while the window has no focus or the tab is hidden,
and under the pointer, so a confirmed delete cannot wait there unsent. On
success the row leaves local state before the hold lifts (it can't flash
back while the refresh runs, or stay if it fails), and a chat reopened
during the window (search, history) is closed with the selection of that
moment. Closing
the tab inside the window may cancel the delete (best effort on
`pagehide`); the chat then stays. This is the one place the "no optimistic
mutation" rule bends, and only for hiding a row. Unarchive, pin and
rename raise no toast. Notes and projects have their own archive and are
not covered yet.

## Deletion's dependents (ruling 2026-10-19)

`deleteConversation` must sweep every FK child or the row delete throws a
bare constraint error — the app rail's delete was unreachable for any
conversation that had ever carried a wake.

- **Wake rows ride the delete** (same transaction): deliveries, work
  events, and their joins are the conversation's delivery bookkeeping;
  they mean nothing without it. `openStore` ensures the wake schema
  alongside projects/notes so the sweep always finds its tables.

Reconcile treats a wake whose conversation row is gone (out-of-band
surgery only — the FK chain and the sweep keep them together) exactly
like a ghost run link: that wake fails loudly and terminally;
classification continues for every other wake.

## Delivery and arm truth (ruling 2026-10-20)

Missing delivery evidence is not permission to try again. See the
[scheduled delivery](../src/wake-dispatcher.ts) owner.

## Pinning (ruling 2026-10-10)

Pin is the rail's anchor action, archive's complement: a pinned conversation
floats above the other side chats, below the ones with a mark (#978), so a
slow thread the operator always
wants reachable stops sinking. Pinning changes a row's group, never its
position inside it; **pins survive activity** (the exact opposite of
archive's auto-unarchive), and **archiving clears the pin** — a row hidden
from the rail can't be anchored above it, and unarchive must not resurrect
a stale pin. Row affordances are icons, not labels — the rail cannot fit
labeled buttons (ruling 2026-10-10; glyphs carry aria-label and title).
Pinning never fences a turn and never touches selection: list order,
nothing more.

## Thread sources (ruling 2026-10-16, operator ask)

On a conversation: everything that conversation produced, visible in place,
not by digging through global tabs. The chat header gains its first action
(now a Chat tools menu item, #984) opening a sheet with two sections:

- **Retained exchanges** (filter ruling: design/memory.md → Memories
  browser) — the Memories tab's rows and detail/facts/forget affordances,
  from shared components, not duplicated.
- **Skills from this thread** (provenance ruling: design/skills.md → Skill
  provenance) — name, state, when first written here; rows with a parked
  proposal carry a Discard button (ruling 2026-10-17 — the sheet mutates
  now) and a Review link; plain installed/gone are read-only. The sheet
  shows no draft text, so it does not install: Review opens the draft on
  the Skills page, where the text and Install are (ruling 2026-12-24). A
  parked proposal on an installed skill — an update awaiting a decision —
  shows both chips and keeps both controls (amended 2026-10-20: `pending`
  rides beside the installed-wins state word; the collapse had hidden the
  decide row entirely).

App conversations only, by the channel rule: Telegram threads keep the
global Memories tab — a per-thread view would be cross-surface reading. A
spin-off fork shows only what it retained; copied history retains under its
source conversation.

## Intelligent UI (ruling 2026-10-09)

Operator ask, after OpenAI's GPT-6 "Intelligent UI" launch (2026-10-07):
answers that are interfaces — a comparison, a timeline, a chart, a tappable
choice, a small calculator — rendered in the transcript, not described in
prose. **Chat-native for the app channel** (how an answer renders, not a
second system), only while stateless: no saved or re-openable "apps", no
artifact store, no state outliving the message; that line is machinery and
needs its own ruling. (The file-presentation half of that line arrived as
`artifact` + the document reader — see the 2026-10-21 ruling below; the
bytes persist in the attachment store, the presentation stays
message-scoped.)

**Mechanism: a component tree, not HTML.** One tool, `ui`, app conversations
only (Telegram never sees it; guests never). The tool *input is the
interface*: a fixed library of native components, zod-validated, rendered
with the app's design tokens; `execute` validates and returns a one-line
ack — nothing runs. Store format = wire format: the tool part persists in
UIMessage history, so reload, resume, and spin-off copies carry the UI, and
the model sees its past interface as a past tool call.

- **Flat element map** (ruling 2026-10-24): json-render's spec shape
  adopted — shape only, not the package, its `$state`/`$bindState`/
  `visible`/`repeat`/actions runtime, or its inline JSONL-patch
  protocol. `{title?, root, elements}` maps each id to
  `{type, props, children}` where `children` lists child ids, so depth
  is unbounded without a recursive schema — a recursive zod schema
  emits `$ref`/`$defs`, which OpenAI-compatible providers handle
  unevenly, and a rejected schema breaks every app turn (the emitted
  schema also strips zod's `propertyNames`). `root` is one element id
  or a list of top-level ids in display order — several top elements
  need no wrapper container. Structural rules live in a
  superRefine naming the ids: every root id exists and none is also a
  child (a top-level element is not a child), a root list holds no
  duplicates, every child id exists, tree
  not DAG (single parent), no cycles, tabs hold only `tab` elements and
  columns only `column` (inversely a tab needs a tabs parent, a column
  a columns parent), leaves are childless, ≤200 elements. Streaming
  renders root first, skeletons pending ids (an element failing its
  schema skeletons only when it's the raw tail), and orphans render in
  arrival order while root is unwritten; html still mounts only once
  complete. Legacy `{blocks}` parts are not converted — they fail the
  schema and render as the generic tool row (operator call — little
  history to preserve). Evidence: json-render-agent-bench,
  `glm-5.3-flash`, oneshot 82% pass@1 / 98% structurally valid; the
  failures were in the dynamic-state layer goblin excludes.
- **Progressive render.** The AI SDK surfaces partially parsed tool input;
  the client renders every element that validates plus a skeleton for the
  arriving one. Without provider tool-input deltas the UI lands whole at
  completion — degraded, not failed.
- **Placement.** `ui` parts render inline, never inside the Worked fold;
  validation failures render as the normal tool error row.
- **Type repair, both sides.** `normalizeUiInput` repairs, each rule
  only when exactly one interpretation exists: `elements`/element
  `props` given as JSON strings parse into place; content fields on an
  element's top level with no `props` hoist into it; a typeless element
  re-types by exact props key-set match (`{label}` → `tab`, the one
  inferable container; a tie or invented keys mean no repair); inline
  child objects hoist into the map as `<parent>.<index>`; a missing
  root picks the single unreferenced
  element; numeric-string chart series values coerce; and entries
  unreachable from root are pruned — except a string-or-array
  `elements.root` the differing-roots rule declined, which stays so
  validation sees it.
  Two wrapper
  repairs handle whole-spec misplacement (2026-10-24 probe): a spec
  nested one level deep as `elements.{elements,root}` unwraps when no
  top-level root exists, and an `elements.root` holding a string or an
  id array — the root
  pointer misplaced inside the map — moves up (or drops when it
  duplicates root; differing roots are no repair). What no rule fixes
  surfaces as a tool error — the model sees it and may retry. Server
  and client both validate/render through the same repair, so history
  renders as accepted.
- **Judgment lives in the description.** Goblin's models are prompted, not
  trained: the description says text is the default and names when layout
  carries meaning.

**Interaction, two tiers.** Local state (tabs, form inputs) stays in React,
never server. A tab keeps the typed values of its form while the operator
looks at another tab: visited panels stay mounted and hidden, and a submit
reads only the visible tab (operator, 2026-12-25, #1244). Actions — a
choice button, a form submit — post an ordinary, *visible* user message
through the composer, so the transcript never lies; actions disable while a
turn runs. No client-side tools: turns run server-side and outlive the
client, so a turn parked on a browser round-trip would hang with the tab
closed.

**Escape hatch: model-written HTML.** Computation answers — a bill splitter,
a calculator, a small game — render in a frame of their own, `/app/frame`,
sandboxed with `allow-scripts`, never `allow-same-origin`, with an injected
CSP and a minimal base stylesheet from the app's tokens; `base-uri 'none'`
keeps any `<base href>` inert. The frame response carries the CSP as a header
plus `Connection-Allowlist: (response-origin)`,
`X-DNS-Prefetch-Control: off`, `Cache-Control: no-store` and `nosniff`;
`Connection-Allowlist` (Chromium 152+) stops prerender and WebRTC egress; for
browsers without it, an in-page guard undefines the WebRTC constructors and
`XSLTProcessor`, and keeps its own copies of the browser functions so a page
cannot tamper with them. It never lets a `link` element exist, because Firefox
connects the moment one enters the page and no policy covers it: the `link`
tag is renamed to `bgsound`, which the parser treats the same way but does
nothing. It gives `<template` an inert first `shadowrootmode=x` attribute; the
parser ignores a second one. Tag-looking text is still replaced wherever it
appears, chosen by where it sits: JS or JSON script text escapes the first
letter with `\u` (`<\u006cink`), style text uses a six-digit CSS escape,
`textarea`/`title` text and attribute values use `&lt;`, and markup uses the
`bgsound` or inert-template replacement, so page strings keep their value and
no replacement leaves a parseable tag. When a `document.write` ends in what could be
the start of a `link` or `template` tag, that end is held back. The next write
from the same script gets it back in front. Otherwise the guard puts it into
the page as plain text, where the write left off, once another script writes
or the page has loaded. It finds that place by writing an empty `wbr` element,
which it removes at once. The guard
watches the document and every shadow root it hands out, closed ones too, with
a `MutationObserver` on each, and removes nested frames. It makes sure there
is stack room before it makes a root, so a root cannot exist unwatched. It
drops `clonable` and `serializable`, because a cloned root would be unwatched.
Web components, `document.write`, `setHTMLUnsafe` and `parseHTMLUnsafe` still
work. **Remaining costs:** no link elements, no `XSLTProcessor`, no
declarative shadow roots, and a nested frame is removed. Markup read back
through `innerHTML` shows the extra attribute, script source read back shows
the escapes, and `String.raw` sees the escape. The clean-up guesses where text sits from
one string alone, and when it cannot tell, it replaces the tag, because a
wrong guess must cost a changed word and never a leak. So a page can still
see `<bgsound` where it wrote `<link` in text it writes in pieces over
several `document.write` calls, in script tags of a type that holds text
(such as `text/plain`), in SVG CDATA, in comments, and in `xmp` and
other old raw-text elements. The guard also removes newer
HTML-string methods it does not know, such as `appendHTML`. The app hands the
document to the frame with a `postMessage` ready handshake and sets
`frame-src 'self'` on its own pages; that closes the 2026-10-10 `location`
residual — a direct `location` assignment from script can no longer navigate
the frame to another site. The opaque origin reads no app token, storage or
DOM; mutations reach `/api/app/*` as `Origin: null` / cross-site and the
trust-mode gate refuses; reads lack CORS. Height reports via `postMessage`,
accepted only from that frame's window, clamped; rendered only when input is
complete — HTML doesn't stream usefully. Navigations are still neutralized at
the source: meta refresh is stripped, a capture-phase click guard cancels
anchor clicks (`#fragment` hrefs become the document's own `location.hash`,
in-place, never through `<base>` or the embedding URL); popups and forms are
dead under the sandbox flags. **Remaining limits:** (a) Chromium or Android
WebView before 152 has no `Connection-Allowlist`, so when a page's script
navigates the frame there, the browser can look up the host and open a
connection to it. No page request leaves, but host names can carry data, and a script can use
many at once; (b) on a plain http address, when a page puts focus on a link, Firefox
looks up the link's host — not on https, which is how `tailscale serve`
serves the app; (c) text only: when a
script's `document.write` ends in `<`, the guard holds that `<` back and puts it in
its place later: when the script writes more, the page closes or loading ends. Writing
it at once could let a real link through. The cost, only around that `<`: white space
or a new line next to it can move or go missing, in any page. In a page that a script
leaves open after loading, the `<` can stay away until the next write or close. A script
that reads the page before the `<` is back does not see it. A written script whose code
is split right after a `<`, with the rest coming from the page itself, runs without that
`<`: it can give a wrong result or an error. If that `<` began the script's own end tag,
the script does not run and the rest of the page is missing; with a text box, the rest of
the page ends up inside the box. In unusual pages (scripts that add scripts
inside an open tag, text box or table, or after a script from another site) the `<` can
land a little off or go missing, and very rarely the guard's own marker (`held-` and a
number) stays. (d) In Chromium, when a script rewrites the whole page after loading
without a doctype, a table written inside an open paragraph comes after that paragraph,
as in any page with a doctype.

**Cache.** The tool joins app conversations' tool sets at deploy: one cold
prefix per live app conversation. Frozen prompt snapshots keep the old
"Tools:" line until the next boundary (roll, compaction); the description
carries the guidance meanwhile.

## Artifacts & the document reader (ruling 2026-10-21)

Operator ask (Mario's Pi codemode thread): files the agent makes should be
openable in the PWA, and composition should end in a card, not a prose
summary. Two doc kinds ride one modal:

- **An artifact is an immutable snapshot.** The `artifact` tool copies the
  bytes once into the attachment store; editing or deleting the source
  afterwards never rewrites history — a reload renders the snapshot, not
  the file's future. The wire carries only `{path, name, title?, mediaType,
  size, source}`: bytes travel file → attachment store → HTTP → render,
  never through model context. Cards hoist out of the Worked fold beside
  the fold that ran them — a direct `artifact` call and a script's
  collected `output.presentations` land the same way. The Intelligent UI
  ruling's "no artifact store" line moved exactly this far: the store is
  the existing attachment directory serving by basename, presentation is
  still message-scoped (a card in history), and no separate registry was
  built.
- **A file read is live and mutable.** Clicking a path chip opens the file
  as it is *now* — same semantics as reading it with `bash`, deliberately not the
  immutable kind. `GET /api/app/conversations/:id/file?path=` resolves
  inside that conversation's workdir (the workspace, the bot's folder,
  or a directory kept from a retired project) with the box-files realpath
  containment: `..`, absolute escapes, symlink escapes, directories and
  over-cap reads all refuse. On top of the import boundary the reader
  refuses `auth.jsonl` anywhere (the State viewer ruling applies — a
  working directory can sit outside `$GOBLIN_HOME`, so the deny rides on
  the resolved path, not the home) and anything inside `.git` (remote URLs
  carry credentials). The reader cap is the app byte budget (32 MiB), not
  the 100 MiB transfer bound. Served `content-disposition: attachment` +
  `content-security-policy: sandbox` + `nosniff`: direct navigation can
  never render a stored document in the app origin; the reader pulls it
  through fetch and renders it itself.

Rendering is by kind: markdown through the shared renderer (relative
`[t](path)` links are live only inside the viewer — they resolve against
the doc's own directory and push onto the modal's back stack; in the
transcript they stay literal syntax), HTML inside the same sandboxed
`/app/frame` frame as ui leaves (the new-tab `/app/frame-tab` page fetches a
JSON blob and loads that frame with the same ready handshake), raster
images/audio/video/pdf over object
URLs, plain text for the rest of the text kinds past a decode cap, and a
download affordance for binaries (SVG included — it never renders
same-origin). The frame CSP grew `media-src data: blob:` so a generated
document can embed or build media — still no network, still an opaque
origin.

The reader header offers copy for decoded markdown, HTML source and plain
text, including empty files. It uses the shared copied/failed feedback,
scoped to the active document: following a link or going back resets it,
and a late clipboard result cannot label another document as copied.
Loading, failed reads, media, PDFs, binaries and text over the 4 MiB
decode cap have no copy control.

App-channel only, like `ui`: the tool mounts on app turns, the routes sit
behind app auth, and Telegram/guests get neither.

**Parked candidate (2026-10-22): json-render.** Vercel Labs' framework for
this same idea (`@json-render/core`, `@json-render/react`), layered on the AI
SDK. Not adopted — see the pin and the reviewer criteria at the bottom of
`docs/generative-ui.md`. Operator-facing plain-language walkthrough of this
section: same file.

## Skill picker & temp skills (ruling 2026-10-21)

Composer skill button → sheet with the catalog (every valid entry,
manual-only included, description + body size) and a from-link field.
A link runs the fetch pipeline server-side
(`POST /api/app/skills/preview`) and renders a preview card — name,
description, body size, source repo, System One injection verdict —
where yes inserts the chip and no drops it; nothing is fetched into a
send the card didn't approve. The chip lands at the cursor and its
`data-skill` part (ruling: design/skills.md → Skill invocation) is stored
at that place; the transcript renders it there, like files and notes
(attachments sit in the text, above). The listing endpoint's response gains the
picker's catalog view; the operator Skills page is unchanged.

**Picker presentation (ruling 2026-11-16).** A picker takes one of two
shapes, chosen by size and steps, never by taste:

- Small quick pick anchored to its trigger → `.composer-pick`
  popover floating over the composer (Notes panel, model quick
  menu). The thread stays visible and nothing reflows.
- Big or multi-step task → `.veil > .msheet` bottom sheet over the
  whole app — dim veil, tap-outside closes, centered card above
  721px (model sheet, the settings sheets, this skill sheet).

Every sheet is a ui-sdk dialog through one component (`Sheet.tsx`):
Tab stays inside, Escape closes only the top layer, and focus returns to
what opened it. The confirm question (`confirm.tsx`) is a ui-sdk alert
dialog: it opens on Cancel, Escape declines, and pressing outside it
does nothing, so a question is never answered by a stray click (operator
ruling 2026-11-16, #624).

The skill sheet is the second kind. It had mounted bare inside the
composer `<form>` — the model sheet's chrome without its veil, so the
form grew by the sheet's height and pushed the layout around; it moved
onto the veil pattern 2026-11-16. List behavior inside either shape is
always the command primitive (issues #585, #592).
