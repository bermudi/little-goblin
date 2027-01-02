# Programs — goblin design

## Programs (standing orders)

A program is **standing authority for one concern**, borrowing
openclaw's standing-orders shape (`docs/automation/standing-orders.md`):
a charter plus the triggers that wake it.

Its storage, though, is not openclaw's: there standing orders ride the
always-injected AGENTS.md, the shared-file scope its HEARTBEAT.md
leaked. Here the charter is the row — **a program's instructions are the
program's state, never a workspace file** — cache stable by
construction.

Rulings:

- **Authority is granted, never self-issued.** The agent can propose new or
  wider standing instructions, but only the operator's recorded approval
  grants them. The model cannot decide that its own charter edit is "only
  rewording." An approval covers the entire proposed change against the
  config the operator saw, never a subset or a stale base. Keep hook
  credentials out of model history and logs. See the
  [program proposal store](../src/program-proposals.ts) and
  [app approval tests](../src/http/app-approvals.test.ts).
- **A repeating reminder with fixed text needs no card** (operator,
  2026-12-22, #1195). `watch` with
  `cron` posts the text the operator asked for. No model runs and nothing
  is submitted, so nothing gains authority. Work that looks, searches or
  reports each time stays a program. App chats only. See
  [Reminders](#reminders).
- **Firing is one path for every trigger.** Cron tick, webhook hit, or
  anything later: the charter is submitted as an ordinary user message
  into the program's pinned conversation — one shared core, per-trigger
  entry points, because the accounting is not shared.
- **Post-submit accounting is trigger-owned** (2026-09-28), in the
  firing owner, never a caller: cron advances past the occurrence even
  on a failed submit (occurrences are synthetic and infinite — holding
  one refires and re-delivers the error every tick); a webhook stamps
  `last_run` only on a landed turn (the caller owns retry — a failed hit
  leaves the stamp and the throttle window open); mail holds its
  checkpoint on a failed fire (matches are real events that cannot be
  regenerated — they retry next poll). No caller writes program state.
  One pre-admission exception: a Telegram-targeted occurrence due while
  the channel is unattached is *held* — no fire attempt, no `last_run`,
  no retry burn — so a restarting process does not consume catch-ups it
  cannot deliver; the scan the attach kicks re-evaluates the same due
  row under the normal lateness/coalescing rules. This is not a failed
  submit — the failed-submit accounting above is unchanged. Mail matches
  for such a target are held the same way, before the paid injection
  check: the checkpoint stays, so they fire once Telegram is back.
- **Schedule retry is a bounded in-process ladder** (2026-10-13):
  schedule is the one trigger with no retry middle ground (webhook has
  the caller, mail the checkpoint), so only a fire whose turn died
  before any model call with a transient transport/availability cause
  re-fires the same occurrence, on short fixed delays — never a held
  occurrence. Anything else — model output or spending, a non-transient
  or unknown cause (provider quota exhaustion is non-transient: a
  days-long wall, not a throttle — it fails and notifies, no retry;
  retry-at-reset is deferred; the AI SDK's own `maxRetries` no longer spends attempts on a quota 429 — `resolveModel` marks it non-retryable, design/model.md), a mid-ladder disable or delete (revoked authority
  fences the retry), exhaustion, restart — ends the ladder. The cursor
  advanced at the original fire; the ladder never re-runs the run-mark.
- **Webhooks: one secret address per program.** Served on the loopback
  HTTP server, reachable only through whatever door the configured
  `publicUrl` fronts — `tailscale serve` keeps it tailnet-only, `funnel`
  makes it public. **The token never enters model context**: the app's
  approval and Programs page show the URL once; the `program` tool and
  Telegram approvals DM it to each operator's private chat — never the
  program's topic (group readers aren't implicitly authorized) —
  outside conversation history, and the model learns only that delivery
  happened. Zero DMs delivered = tool error (hook stays set; rotate
  resends). With Telegram off the tool refuses and points at the app. Unknown and disabled tokens read identically — no existence
  oracle, no body echo. **No log line carries the token** — the route's
  pathname *is* the credential, so a throw anywhere inside it (sender
  dropped mid-body, store read failure) logs `program hook failed` with
  method, error and the matched program, and the server's catch-all
  redacts `/hook/` pathnames so an escaping error still cannot leak it.
  A hook disabled or rotated mid-upload is dead
  (revoked authority fences in flight), and once the runtime stops
  accepting turns the route refuses rather than fake-accepts — a closed
  runtime only records submits. The body rides in fenced as untrusted
  event data to evaluate, never instructions.
- **Recurrence is cron, evaluated in the server's local timezone**
  (operator = admin; `date` via bash agrees): an invalid expression is
  rejected before a row exists, and there are no interval-plus-prose
  hybrids — prose recurrence is where heartbeat bugs came from. Every
  surface that shows a schedule — the app's program view, both approval
  cards, the Telegram card's `triggers:` line — renders the words plus
  the server zone's short label, the raw expression beside it.
- **A program belongs to the conversation where it was created** — the
  tool pins the chat/topic from the live conversation (the model never
  handles chat ids); replies land there, and a fire is delivered like
  any message — no interleaving, no special execution path, epoch
  fencing applies. A program born in the bot DM pins the DM's rolling
  address (Telegram → Rolling DM, 2026-10-03): a fire within the gap
  joins the current conversation; past it, it starts a fresh one without
  the follow-up check — a fire is self-contained, never a follow-up. A
  program born in the app's Rolling chat fires into the newest roll and
  never starts one ([wakes](app.md#rolling-chat-ruling-2026-11-21-840)).
- **Deleting a [roll](../GLOSSARY.md) of the Rolling chat keeps what the
  operator set** (operator, 2026-12-23, #1235). Only the messages go. In the
  delete transaction, the roll's programs, repeating reminders, one-time
  reminders, watches, waiting program and bot requests, and fired watches
  that have not reached the chat, and delegations that still run, move to the
  latest other roll. When the
  deleted roll was the only one and it held any of these, a new roll with the
  same model and thinking level takes them. Waiting requests get a new card
  there, and a waiting program change still approves. A waiting alert keeps
  the program's name unless the deleted chat was off the record. A moved
  program gets one notice line in the destination: `Program <name> moved here
  because its chat was deleted.` A deleted ordinary chat, including a bot's
  side chat, keeps its reminders and watches with it; its programs — on or
  off and in either run mode — move to Little Goblin's main chat in the same
  transaction and keep working. On a chat kept off the record the line hides
  the name as `Program #<id> moved here because its chat was deleted.` A
  notice still waiting from such a chat, or from a run that was still going,
  stays without name and reason after the move. A
  program whose chat was deleted before this rule keeps today's "its chat was
  deleted" notice. Programs move in the delete transaction, so a crash cannot
  leave the chat gone with its program unmoved.
- **Management is the `program` tool** — zod-validated, one tool, not a
  CLI: state mutation belongs behind validation and logging. Firing
  turns may use it too (a program retiring itself when its charter says
  it's done is fine). The direct/staged split above governs every
  action: `list` also surfaces pending proposals, and `review` re-posts
  a pending proposal's approval after a delivery failure — there is no
  model-side approve.
  A model may only take a waiting proposal away: `create` with
  `replaces` swaps one waiting new program for another in one
  transaction, and `withdraw` cancels a waiting proposal. Both leave
  one card or none, so "make it 6:30 instead" cannot leave two
  approvable schedules.
  A custom bot's
  tool reaches only programs whose chat belongs to that bot, and only its
  own waiting proposals for them; any other id answers as if it did not
  exist. Little Goblin reaches all of them
  ([decision](decisions/bots-and-side-chats.md)).
- **The scheduler is an in-process ticker** — systemd covers crashes;
  one owner per store, stop terminal, a restarted owner gets a fresh
  retry generation (late completions from a dead one cannot arm retries
  in it). A schedule's optional lateness grace is measured against the
  latest missed occurrence at or before the scan — "occurrence" meaning
  the scheduler's own forward sequence (ruling 2026-10-12: a backward
  `.prev()` is a *different* sequence across DST — it skips the
  spring-forward landing hour and admits the fall-back repeated hour,
  so catch-up lateness would lie late and on-time respectively). The
  next occurrence is always later than the time it is computed from:
  where the cron library steps back (the autumn change in a 45-minute
  zone), the first matching minute after that time stands. When the
  clocks go back, a job at a fixed time runs once, even when its first run
  was late, and an hourly or minute job runs in both real hours: "every
  hour" means every real hour. Where the change is 30 minutes, "every hour"
  still means the full hour on the clock, so one gap is 90 minutes. When
  the clocks go forward, a job set in the skipped time normally runs an
  hour later that day. Accepted: in zones with an unusual change (Lord
  Howe, 30 minutes; Chatham, at 02:45) such a job can miss that one day,
  depending on when its next run was computed. `null`
  (the default) means unlimited lateness: fire once on wake. Missed
  occurrences coalesce — at most one fire per scan, advancing past
  every missed instance to the next future occurrence. Beyond grace:
  skip through the scan, advance, log once; a skip is not a run, and
  occurrences skipped while disabled are skipped, not owed (re-enable
  recomputes from now).
  A schedule can be faster than its own runs. Then at most one run of the
  program waits: the newest due one, held on the row until the running one
  ends. Occurrences it replaces are skipped, logged and stamped on the
  program ("last skip"). While a run still waits behind other work in its
  chat, a new occurrence is skipped at once. A retry that comes due while a
  newer run is open is dropped (decided by the operator, 2026-12-27).
  Submit first, then the run-mark — a landed message is history even if
  the turn never ran; a throwing submit never landed: deliver the
  error, mark anyway — one attempt per occurrence. A failed run-mark
  write fences the occurrence in-process: the write retries with the
  original fire time, never the submit; a restart may re-offer the row
  once — at-least-once, never a duplicate storm.
  Responsibility destinations (`resp:<id>` targets) were removed with
  responsibilities (operator, 2026-11-21, #844). Their rows stay on disk,
  hidden and never fired.

**Scheduled execution history** (2026-12-20 pilot). Keep up to 100
occurrences per program so a later fire cannot hide an earlier failure.
Retries share the original occurrence. The schedule cursor still advances
on an attempt. The program tool lists the latest execution separately. Listing by
program id returns its retained executions, newest first.
At service startup unfinished records become interrupted, also when the run
still waited behind another turn. Webhook and mail events have no such record.

**Mail and webhook events that wait at a restart** (decided by the operator,
2026-12-27, #1346). An event that waited behind a busy turn runs once after
the restart. The event and its chat message are stored together as a durable
wake, so a restart neither loses it nor runs it twice. An event whose turn had
started is an interrupted turn and does not run again. A stopped event stays
stopped, and a paused or deleted program's event gets its "Not run" line. A
Telegram event waits until Telegram is attached. If the chat went on in the
meantime, the event's message moves to the end of the chat when it runs, so
the prompt already sent does not change.

**Task reports** belong to the scheduled inputs admitted to the current
turn. Each can report once while its program remains enabled. A completed
turn without a report stays unconfirmed. A reported result is the agent's
assessment. The skill owns any check against the outside world. A report
message has a 4000-character limit; a message that reaches the limit is
refused, not stored cut.

**Fresh runs** (2026-12-20, #1178). A scheduled fire of an app-targeted
program can run in its own new, hidden chat instead of the program's pinned
chat, so each run starts clean and run work stays out of the operator's
chat. The program setting `runMode` is `chat` or `fresh`; app programs
switched to `fresh` at deploy, new app programs default to it unless they
are reminders, and Telegram targets stay on `chat`. A fresh run's chat is
hidden from the chat list, copies model, thinking and persona from the
pinned chat (or app defaults), starts off the record when the program's chat
is off the record or gone, joins the pinned chat's bot as a side chat,
and is titled `<program name> · <scheduled minute>`. Its fire text carries
the charter, the previous run's outcome (or none), and says the run has its
own chat. Webhook and mail fires still land in the pinned chat. A retry of
the same occurrence reuses the run's chat; a late skip creates none. The
operator hears about a fresh run only when it is blocked, fails, is
unconfirmed, needs the operator, or passes a message with its report; a
reported message posts a notice in the program's own chat that reads as a
chat message: the program's name, the run's own words, and one link to its
chat. When the run or the program's chat is off the record, the words stay out
of every other chat, and so do the words of a run whose chat was deleted
first: the notice says only that the program has news, by id
when its chat is off the record, with the link.
A private chat still gets its own program's words (operator, 2026-12-27,
#1348). The program's run history links each run to its chat, and the
approval card shows the run mode. The model picks the mode when it drafts a
program: `chat` when every run should bring a message (a daily digest), `fresh` when the operator should hear only if something happens
("tell me if the price drops").

**Alerts** cover failed submissions, missed grace windows,
interrupted or failed turns, blockers, requests for help and unconfirmed
completion. A notice posts in the program's own chat (its newest roll when
that chat rolls), or in the Rolling chat when that chat is deleted or
archived, the program is deleted, the target is Telegram, or the program
belongs to a custom bot (operator, 2026-12-22, #1230). The terminal
transition queues the alert. The scheduler delivers it on a subsequent
scan and acknowledges it in the same database transaction as the chat
entry. The same transaction stores the push, so a restart cannot lose it
(2026-12-27, #1369). Once that transaction commits, the alert rings
the operator's devices with generic text (2026-12-21, #1191), so a quiet
run's news arrives with the app closed. A chat run rings only when it never
started (failed to submit, skipped as late): a turn that ended, even a forced
one, rang or was stopped on purpose, and one cut by a restart rings as an
[interrupted turn](app.md#interrupted-turns-ruling-2026-11-16-594), so its
alert does not ring again. Retrying a notice cannot rerun the task.
The notice names the program (its name when the notice is delivered, plus
its id), gives the scheduled time in the server zone, and links the run's
chat when `publicUrl` is set. A program deleted before delivery is called
deleted, by id only. The name is flattened to one plain line.

A blocked or needs-operator notice adds the run's reason only under the
[previous-run rule](decisions/rule-of-two.md#scheduled-fires-and-wakes-1181-operator-2026-12-20):
the run has its own chat, and that chat is tracked and not marked. The
memory exclusion also holds: if the run's chat is excluded, the reason
stays in Programs; if the program's chat is excluded or gone, the name does
too. The checks read live state in the delivery transaction, so a late
mark, exclusion, rename or delete applies. A delivered notice is history
and is never rewritten.

**Bot reports** (2026-12-21, #1111; operator ruling 2026-11-24, #926: a
scheduled report shows in the Rolling chat as written, with the bot's name,
and Goblin does not run again to relay it). A scheduled `chat`-mode
occurrence whose pinned chat belongs to a custom bot, and whose turn
completed with a final reply (the text after the turn's last tool call; the
run's own report call does not count, because a model may write its answer
first and mark the run done after it),
posts one notice in the newest Rolling chat: `**<bot> · <program>:**`, the
reply as written (cut at a paragraph or line end past 4000 characters, with
a pointer to the bot's chat) and an "Open <bot>'s chat" link when
`publicUrl` is set. It uses the same queue as the alerts above, keeps the
reply on the run row so a restart cannot lose it, and posts no model turn
and no second ring (the bot's own turn already rang). The run row also
keeps the chat the turn ran in: the bot name, the off-the-record check, the
outside marks and the link all read that chat, never the bot's newest one, so
a roll before delivery changes none of them. A scheduled turn runs alone, like a handover card: queued submissions never join it, so each run's reply is its own. A fire still waiting behind another turn checks its program again when the chat reaches it: paused or deleted, it does not run, and a line in the chat says so. A mail or webhook fire makes the same check before it joins a running turn; the line then comes when that turn ends, so the turn's prompt does not change. That line is
the only notice: a withdrawn run raises no alert. Nothing shows for
`no_change`, an empty reply, webhook and mail fires, fresh runs, Telegram,
the Rolling chat, Little Goblin's own chats, a bot that no longer owns the
chat, a deleted program or chat, or a chat kept off the record. Blocked,
needs-operator, failed and interrupted runs keep their alert, which now
names the bot; an `unconfirmed` run with a reply posts the report instead of
"finished without confirming". If the bot's chat has read outside content or
has untracked sources, the delivery transaction also marks the Rolling chat
([rule of two](decisions/rule-of-two.md)), with origin `bot-report` plus the
chat's own origins. **Proposed 2026-12-21, #1111; needs the operator's yes at
merge:** the notice carries the reply as plain notice text with that mark and
nothing else for the model, and it reads as above (name line, reply, link). The label `**<bot> · <program>:**` is a line of its own, then a blank line, then the reply, so a reply that opens with a heading, list or code fence keeps that block. A code fence the reply leaves open (or the 4000-character cut leaves open) is closed before the pointer and the link, which stay outside it. The app draws a report as a card (flag `botReport` on the notice, never sent to the model): body text, a left accent and the bot's name on its own line, so two bots on one day read apart.

**Programs page** shows the latest five scheduled executions, including
any report alongside the turn status. Layout lives in design/app.md.

## Reminders

A repeating reminder is a row in its own table, `repeating_reminders`,
never in `watches`, so an older release still reads `watches` as it was.
Its ids come from the `watches` id counter, so a reminder and a watch
never share an id. It counts toward the 32 per chat with watches, and a
rolled chat's reminders follow the newest roll like watches do. Two
scheduled times of one reminder are never less than 15 minutes apart. A
late notice after downtime can come closer to the next one: the next one is
on time and is not dropped for it. Creating one
walks its real fire times (the scheduler's own next-fire function, in the
server's zone) up to its `until` or a year ahead, at most 4000 fires, and
refuses it if two are closer, naming both times; this takes daylight
saving and month ends into account. Past that horizon the firing path
holds the rule: it skips a fire under 15 minutes after the previous one
and logs a warning. A reminder must also have a fire before its `until`. A reminder can also start later (`from`): "pause it until Monday"
cancels it and adds it again with a start date. "Every other Friday" and
"every 3 days" are a cron plus `everyWeeks` or `everyDays`: the cron gives
the weekday and hour, and only every Nth week or day since the first fire
counts. Weeks start on Monday. After downtime the missed fires collapse into one notice; over
an hour late it says when it was due. The chat notice reaches the model
as a `[system event: Reminder: …]` line, and the prompt says it is a
reminder the model set, not a message from the operator. A repeating
reminder set in a [marked chat](../GLOSSARY.md) marks the chat it posts into,
from that notice on (#1299); one set in a clean chat marks nothing. Reminders
stored before this rule have no record of that, so the upgrade marks one when
its chat may have been marked first: a store that cannot tell takes the safe
side. A deleted ordinary
chat takes its reminders with it; a deleted roll of the Rolling chat hands
them on (see the rule above). A reminder never posts where the
operator does not look (operator, 2026-12-23, #1235). When its chat is
archived, it posts and rings in the Rolling chat. A repeating one goes back
when the chat is unarchived. A one-time reminder follows the same rule when
it fires. A reminder or watch made inside a fresh program run belongs to
the program's own chat from the start, or to the Rolling chat in the cases
where the program's alerts go there. A bot's run reaches only the ones it made
in that run: it cannot list or cancel Little Goblin's. The Programs page lists every active
reminder, one-time and repeating, and cancels each. That includes one-time
reminders set on Telegram: like programs, they are one operator's standing
work, not a chat to read.

**Heartbeat** (operator, 2026-12-29, #1390; reverses 2026-09-26). A
[heartbeat](../GLOSSARY.md) is allowed as an ordinary program that the
operator approves: a schedule, a charter and [fresh runs](../GLOSSARY.md),
so a run with no news stays silent. OpenClaw also retired its separate
heartbeat for an ordinary scheduled job.

Still out (machinery): a separate heartbeat scheduler (programs are
authority the operator granted, woken by a clock or an event — not an
agent that wakes itself outside them), cross-host schedulers, built-in file watchers (a
script that curls the program's hook covers them), general audit
tables beyond scheduled execution history and the log. Mail is the one watcher that
returned (operator ask, 2026-09-26) — as a program trigger, see `Email`:
a mail match is an event the operator's filter asked for, not the agent
deciding to look.
