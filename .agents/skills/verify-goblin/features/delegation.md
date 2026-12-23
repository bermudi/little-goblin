# Delegation on hc

## Sub-features

`delegate start` launches the named harness in a terminal on a private,
throwaway hc core. The watcher polls terminal status until the row settles,
and a notice lands in the conversation.

## How to get to it (user POV)

Launch with `GOBLIN_VERIFY_DELEGATION=1 bun run try <name>`. Goblin installs
the pinned core under the throwaway instance home and starts a private session
derived from that home. It does not connect to the operator's core or sessions.
The seeded `goblin.json5` carries a `codex` harness
(`kind:"codex"`, `args:["--model","gpt-6-luna"]` — the
operator-named test pair; real Codex runs happen, so keep prompts trivial).
Goblin adds `--no-daemon` to keep the scratch run independent of any other
Codex app server on the host. A throwaway
`CODEX_HOME` contains only an `auth.json` symlink to the operator's file.
Goblin seeds hooks and trust into that temporary home; it never changes
`~/.codex`.

Open any conversation — no project needed — and send the marker below.

## Driving it with agent-browser

The fake model answers the marker once per user message with a real tool call —
no model needed:

- `[delegate <harness> <cwd> <task>]` → `delegate {action:"start", …}`;
  `<cwd>` must be an existing dir.

```sh
ab fill '[aria-label="Message draft"]' '[delegate codex /tmp/goblin-verify-deleg Reply with exactly the word ok]'
ab click 'button[aria-label="Send"]'
DB="$HOME_DIR/state/goblin.sqlite"
for i in $(seq 180); do
  [ "$(sqlite3 -readonly "$DB" 'select status from delegations where id=1')" = done ] && break
  sleep 1
done
sqlite3 -readonly "$DB" 'select id, status, finished_at from delegations'
sqlite3 -readonly "$DB" "select count(*) from events where data like '%[delegation: #1 %'"
```

Do not wait on text in the page. A real Codex run took about 16 s in #921, and the notice arrives
after that, so agent-browser's 25 s default can expire. The notice is machinery text
(`[delegation: …]`), which the app may draw as a status block, not as chat prose. Wait on the `delegations` row
(up to 180 s), then check the notice in `events` (the second query is 1 or more).
If the row is not `done` after 180 s, read `goblin.stdout` for `delegation transition`.

Proof: `goblin.stdout` shows hc terminal calls, `delegation started`, and
`delegation transition … "to":"done"`; the conversation gets a
`[delegation: #id … done]` notice; `state/goblin.sqlite` has
`delegations.status='done'`; terminal output shows Codex answering `ok`.
`bun run try down <name>` stops Goblin, the fake model, and the throwaway hc
session, then trashes the instance home.

## Gotchas

- `answer`/`stop`/`send` are exercised by the unit tests
  (`src/delegation-lifecycle.test.ts` uses a fake hc adapter); the live leg
  here is start → watcher → done.
- If Codex shows a first-run prompt, confirm the auth symlink exists in the
  throwaway `CODEX_HOME`; Goblin seeds hooks and trust there.
- The hc core outlives Goblin by design. Always run
  `bun run try down <name>` to stop the throwaway session.
- Machine targets do not exist: `delegate` has no `on`/`machine` parameter;
  a harness name is the whole target.
