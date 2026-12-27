# Agents — goblin design

## Ruling (operator, 2026-11-16)

"I need real subagents, like the ones you have in `claude`." Goblin hands
work to other agents through **two tools with two jobs**, in the standard
shape that Claude Code, hermes and openclaw share. This ruling replaced
the purpose-typed Pi Durable runtime (removed in #609 — its desktop-pool
rulings live under "Computer use" below). `delegate` runs on pinned
herdr-core (`hc`) per the operator's direction on 2026-11-18 and the
implementation rulings recorded in `design/delegation.md`. The removed Goblin-side `herdr` tool does
not return; it controlled the operator's desk, not delegated runs.

| Tool | Job | Who decides | Runs on |
|---|---|---|---|
| `agent` | Give a piece of work to a child agent | Goblin, on its own judgment | Goblin's own runtime, as a child conversation |
| `delegate` | Run a named external harness (codex, opencode, claude, pi, devin) | The operator only | A named terminal on Goblin's private hc core |

> **Amended (operator, 2026-11-24, not built):** Goblin will also message
> [bots](../GLOSSARY.md), which outlive a run and keep their own memory
> ([decision](decisions/one-assistant.md)).

There is no third tool. The routing rule the model gets is one sentence:
**the operator named a harness → `delegate`; otherwise → `agent`, or do
the work yourself.**

Mechanisms borrowed, not scope:

- Claude Code `Agent`: agent types as markdown files with frontmatter;
  background runs; a follow-up message continues a child.
- hermes `delegate_task` (`tools/delegate_tool.py`): the child knows
  nothing of the parent conversation, so the task must stand alone;
  depth limit; `steer` / `stop` on live children.
- openclaw `sessions_spawn` (`src/agents/tools/sessions-spawn-tool.ts`):
  a child is a session that the UI can show; its result is announced back
  to the requester; one spawn tool, with an external-harness runtime
  (`runtime: "acp"`) beside the native one.

## `agent`: native subagents

### A subagent is a child conversation

`spawn` creates a conversation that has a `parent` (the origin
conversation) and an agent type. That conversation runs on the same
`Runtime` (`runtime.ts` → `submit`) as every other conversation: the
same engines (ai-sdk, claude-code), turn journal, compaction, tool
authority and logging. There is **no second agent loop and no second
model catalog**.

- **Context.** The child starts with the agent type's system prompt and
  the task text. It does not see the parent's history. The tool
  description tells goblin to write a self-contained task.
- **Model.** The agent type's `model` (a configured model reference),
  else the parent's model. All of goblin's providers work, including the
  [Claude Code subscription engine](model.md#the-claude-code-engine--a-second-turn-engine).
- **Tools.** The agent type's allowlist, limited to the tools the parent
  turn has. `script` follows the same rule: a type that lists its tools
  gets `script` only by naming it. A child never gets `agent` (depth 1), `delegate` (only the
  operator starts a harness run, and a child does not hear the operator),
  a tool that talks to a channel (`send_file`, `speak`, `ui`, `mail`), a
  memory tool or `note`, or Goblin's own machinery (`program`, `bot`,
  `handover`). The full list is `CHILD_EXCLUDED_TOOLS` in
  [`agent.ts`](../src/agent/tools/agent.ts).
- **Memory.** No recall and no retention: a child's exchanges are not
  operator exchanges.
- **Result.** The child's final reply is the result. A child settles as
  done, needs input (a type with `ask_operator`) or failed. Settlement sends a
  notice that wakes the parent through the existing notice path. The
  result arrives fenced: it is the child's claim, which goblin checks
  before it reports.
- **Reach.** `list` shows this chat's children. `read`, `send` and `stop`
  take a child id: a bot's chats reach only the children of that bot's own
  chats, and Little Goblin reaches all
  ([only Goblin reads every bot](decisions/bots-and-side-chats.md)).
- **Visibility.** The app's Goblin panel shows the child under its parent
  chat, never in the chat list; the operator can open it and read every step.
  A child is titled from its task's first line at spawn (#961); Goblin-given
  names wait for #959. Telegram does not show children. Neither Telegram nor app push rings for a child turn: the
  child is the parent's concern, and only the settlement notice reaches
  the parent (operator, 2026-11-24, #933).

### Public child

A [public child](../GLOSSARY.md) is an agent child with a
fixed prompt and only public search and fetch. Trusted server code starts
it for one brief the operator approved; the `agent` tool cannot. Its
access comes from a stored [public grant](../GLOSSARY.md),
not from a type name. See
[access contexts in code](decisions/rule-of-two.md#access-contexts-in-code-1105-shared-access-layer).

### Agent types

An agent type is a markdown file: `$GOBLIN_HOME/agents/<name>.md`.
Frontmatter is validated with zod when the file is read; a bad file is a
loud error that names the file, never a silent skip.

```markdown
---
description: Reads code and answers questions about it. No writes.
model: claude-haiku        # optional; a configured model ref
tools: [search, fetch, bash] # optional; absent = the default child set
uncapped: true               # optional; absent = false
---
System prompt for this agent type.
```

- `description` is required. The `agent` tool description lists every
  type with its description, so goblin can choose one.
- Built in: `general`, which has the default child set (the parent's
  tools minus the exclusions above). An operator file with the same name
  replaces a built-in type. `computer` ([below](#computer-use-a-computer-agent-type-operator-2026-11-16))
  is the other built-in.
- `uncapped: true` drops the 272k compaction cap for the child: it folds
  at its window minus 16,384 ([triggers](compaction.md#triggers)). Use it
  for a type that reads long documents. The built-ins state `false`.
- Types are read at turn start, like skills. A changed file applies on
  the next turn and needs no restart.
- Less-trusted models get bounded tools: a type that names such a model
  also names a narrow `tools` list, for example the sandbox only.
  The type file is the control, not a runtime gate.

### Verbs

See [`src/agent/tools/agent.ts`](../src/agent/tools/agent.ts) for the
tool contract. A waiting child can read documents too long for the
parent's context. The old `read_long` duplicated this capability and made
model calls without a spending cap. It was removed in #666. Don't add a
second in-turn reader.

### Limits

- **Depth 1.** A child cannot start a child.
- **`agents.maxRunning`** caps running children across all
  conversations. Above the cap, `spawn` queues the child and says so.
  Exhausted capacity is reported, never replaced by paid inference.
- **Stop before the start.** A child that still waits for its desktop or a
  free slot does not start when its parent chat, or the child itself, is
  stopped. A child that already runs may outlive its parent's turn.
- **Crashes follow goblin's own rule.** A child turn cut by a restart is
  an unlanded turn (design/runtime-turn.md → Unlanded-turn progress); the
  parent gets a `failed` notice that names it. No mid-tool resume and no
  timeout-and-revive. A child cut while it waited for its desktop fails the
  same way; a child that waited for a slot stays queued.

## `delegate`: external harness runs on hc

### Only when the operator asks

`delegate` runs a harness that the operator names: "have codex do X",
"an opencode run". Goblin never chooses `delegate` on its own judgment.
Work Goblin decides to hand off goes to `agent`. For issue work, Goblin
drives T3 Code with the `t3` CLI through `bash`; the workflow lives in
the operator's skill.

### Transport: pinned herdr-core (`hc`)

`src/hc.ts` owns the JSON-RPC socket contract; domain modules use the
adapter. Goblin verifies and installs the pinned binary, then starts one
home-hashed core session outside the service cgroup. Its state remains in
`~/.local/state/herdr-core/<session>/`; Goblin does not set
`XDG_STATE_HOME`. The core and its terminals survive Goblin restarts.
`src/hc.live.test.ts` is the gated wire check and uses only a throwaway
session. A failed install or core start writes
`$GOBLIN_HOME/state/hc-setup-failure.json` (stage, pinned version, time)
before the error returns, and the next successful setup removes it: the
failure leaves no other trace, and doctor's `delegation.hc` needs one to
tell "never ran" from "broken" (design/doctor.md, #739). A pin bump
moves the old version and binary hash into `RETIRED_HC_PINS` in
`src/hc-install.ts`, so doctor can tell a not-yet-replaced binary from
an unknown one; `src/hc-install.test.ts` fails if a shipped hash goes
missing (#809).

- **Harnesses stay config** as `{kind, args?, askFirst?}`. The retired T3 shape is rejected at boot with a
  fix-naming message. Goblin never guesses a model.
- **Hooks report lifecycle through OSC 7501.** Shared assets are copied
  durably to `$GOBLIN_HOME/bin/hc-hooks/`; hooks only report when
  `GOBLIN_HC_RUN=1`. Codex hooks and trust hashes merge additively into
  the operator's CODEX_HOME. Claude uses per-run settings; Pi an
  extension; Devin a per-run copy of the operator's devin config with
  Goblin's six hooks appended (design/delegation.md, #810). Codex runs with `--no-daemon` and
  OpenCode with `--standalone`: a shared app server or background service
  runs outside the hc terminal, so its hooks could not reach it. Codex
  also gets `-c check_for_update_on_startup=false`: its update prompt
  draws before any hook, so start timed out on it (verify r1,
  2026-11-19); the override is per run, never written to CODEX_HOME.
  OpenCode
  v2 reports from a TUI plugin (`deploy/hc-hooks/tui.js`, loaded through
  `OPENCODE_CLI_CONFIG_CONTENT`); its server plugin path cannot tell
  which terminal a session belongs to (herdr's v2 integration, 2026-11-19).
  The TUI has no model flag and `opencode mini` loads no plugins, so it
  never reports a status (probe, 2026-11-19, #742). A harness's
  `--model`/`-m` in `args` therefore moves into that same per-run config
  as `model`; goblin still never picks one.
- **Verbs:** start waits for the first status before sending the prompt;
  send waits for `working`; the watcher polls status until settlement;
  answer sends a key only after a live `blocked` preflight; stop kills
  the terminal. The operator can inspect the terminal through hc or the
  app's Delegations page.

## Watches (operator, 2026-11-21, #844)

Goblin asks for a wake with the `watch` tool and decides what to do when it
comes; code does not track work for it (AGENTS.md → Goblin Is A Loop With
Tools And Connectors). Behavior lives in `src/agent/tools/watch.ts`,
`src/watches.ts` and `src/watch-observer.ts`.

- A watch fires once, then ends. Following longer is Goblin's call, by
  adding another.
- Goblin acts on T3 Code through the `t3` CLI in its shell, not through a
  tool. `src/t3.ts` exists only so the observer can read threads.
- Responsibilities, the work feed and reminder pushes were removed for
  this. Their tables and `resp:` programs stay on disk, unread.

## Computer use: a `computer` agent type (operator, 2026-11-16)

Computer use moved onto `agent` in #605. It is a built-in agent type,
`computer`, whose tools are the desktop tools. The desktop pool stays as
it is — a managed pool with no agent-runtime code in it (`desktops*.ts`,
cua-driver).

- **Tools:** `inspect` (the AT-SPI element tree as text), `act` (cua
  input, bound to an observation id), `launch`, `screenshot`,
  `ask_operator` (needs input), and `request_login` (files a private
  sign-in card in the owning app chat and waits for the operator's result).
  They are goblin tools in zod, ported from the retired Pi Durable tool set.
- **Lease:** `spawn` claims the named desktop with the child
  conversation as the lease holder (`LeaseHolder` kind `conversation`).
  The child cannot start before the claim ends; if it was stopped by then,
  the lease goes back. Settlement releases it. Needs input releases it so the operator can
  act, as before.
- **Crash rule:** goblin's own rule. An `act` cut by a crash is
  reported, not replayed. Binding input to the latest observation (a
  stale or restarted frame's id is refused) stays in `desktops.ts`.
  The crash-approval gate was not ported.
- **Text first.** `inspect` + `act` by element need no images and work
  on any model. That ships first.
- **Screenshots second — built (#606).** `ToolOutput` gained a
  `content` variant (text plus image parts; `src/tool.ts`), probe-verified
  per pipe — the ruling and evidence table live in design/tools.md:
  openrouter and the claude-code MCP bridge carry image tool results,
  codex and openai-compatible do not. A provider that cannot carry it
  gets no screenshot tool. The tool's durable output is a small JSON
  descriptor (observation id, PNG path, byte count); its renderer in
  `src/tool-results.ts` re-reads the PNG at view time, so stored events, projections and
  window captures never hold image bytes. Old frames become text stubs:
  a between-turn sweep (`src/frame-stubs.ts`) commits a pruning-marker
  projection for every frame but the newest, and `prepareStep` stubs
  superseded frames in the outbound request view, so a frame does not
  ride every later request.
- **Model:** the operator chooses it in the type file. `screenshot`
  mounts only when the child's model lists image input (models.dev
  catalog — a cold catalog keeps it absent) AND the provider pipe
  carries image tool results (`carriesMedia`'s tool-result position).

### The desktop pool (rulings carried over from the retired runtime)

A desktop is a named, long-lived resource, not a property of a
conversation (operator ruling): **allocate, claim, share, reserve,
release.**

- **Allocate** — `desktop new <name>` creates a container from the
  desktop image; row-vs-engine reconcile on every call follows the
  sandbox rule (design/sandbox.md → `network`), with no carve-out: a
  container the engine lost is recreated from its row.
- **Network** — fail closed, as sandboxes do (operator ruling
  2026-11-20, #292): a desktop whose network can't be confirmed off
  when off is intended loses its container, never its row. Before the
  rm, the row is rewritten to network off, with the newest frame
  invalidated and the lease cleared (it dies with the container, so a
  dead holder can't block `destroy`). A failed rm or the next call
  then never re-applies a stale "on". The row keeps its image, reserve
  pin, `createdAt` and `shotSeq`; the next call recreates the desktop
  offline from it, with its screen contents gone. `allocate` records the
  desktop as unfinished, network off, before it creates the container; a
  cut creation comes back offline. An unfinished desktop is not listed and
  counts against the pool only while its container exists. A drop during
  `allocate` deletes that record. Otherwise only `destroy` and idle
  reaping delete a row.
- **Claim** — one controller lease; holders are an agent child
  conversation, a goblin conversation, the operator. **One controller at
  a time** (Cua's and Eliza's single-controller rule): two input sources
  on one screen act on frames the other just invalidated. Every input
  action renews the lease; an expired lease is claimable, so a dead
  holder can't pin a desktop.
- **Share** — anyone may observe (screenshots, and the app's live view
  below); only the lease holder sends input. One exception: while a
  [sign-in card](../GLOSSARY.md)'s session is on the desktop, no other
  chat may take a `shot` or `export` a file from it
  ([sign-in step 5](decisions/rule-of-two.md#sign-in-card)).
- **Reserve** — pinned against idle reaping (a desktop already logged
  into something).
- **Release / hand off** — e.g. child → operator for a CAPTCHA → child.
- **Reaping** at call time like the sandbox — never at boot, never
  shutdown: unleased, unreserved desktops idle beyond `idleHours` are
  removed, logged; a concurrent claim, observation or pin wins the race.
  `desktops.max` caps the pool (g7 has ~13 GB free; a desktop idles at
  ~281 MB with Chromium open, measured).
- **Audit-frame retention** (ruling): screenshots are bounded per desktop
  and pruned by the sweep — the caller's on every call, a reaped
  desktop's at removal. Destroy freezes the remaining trail on purpose: the audit
  exists for the post-mortem, not for space reclamation.

**The wall.** Desktops reuse the sandbox wall (design/sandbox.md → What
the wall is) — **network off by default with a live toggle** (operator
ruling), files cross only by import/export with the sandbox's
containment rules. Differences: PID 1 is the desktop session script
instead of a sleep, and desktops append `CAP_SYS_CHROOT` to the
five-cap wall (see below) — sandboxes keep exactly the five.

krun (podman `--runtime krun`, a KVM microVM per container) was the
preferred boundary, measured on g7 (crun 1.30.1 +LIBKRUN): a real VM
(guest kernel 6.12.109 vs host 7.2.9) where the desktop runs and xdotool
works — but **`podman exec` is unavailable** (`the handler does not
support exec`) and crun exposes no host→guest channel, while every goblin
interaction model rides exec. Sandbox argv is inert inside the guest (PID
1 is real root, all caps); `--memory` sizes the VM, `--cpus`/`--pids-limit`
are ignored (`krun.cpus`/`krun.ram_mib` annotations work); egress rides
TSI through host sockets; `isolate=strict` is not a datapath rule there,
though reachability measured identical to runc's bridge and live
connect/disconnect works. Cost: ~850 MB vs ~281 MB under runc.

**Ruled: runc for v1; krun parked with its blocker named.** Revisit when
an in-guest control channel independent of the network toggle exists (a
vsock→unix mapping in crun, or a guest agent design), or when a workload —
logged-in personal accounts, hostile downloads — makes the kernel
boundary worth that work.

Known limit, resolved by an extra desktop cap: Chromium's zygote needs
`CAP_SYS_CHROOT` to bring up its layer-1 sandbox (measured: under the
five-cap wall the inner child dies `SIGSEGV` after namespace setup and the
browser aborts `Failed to receive hello message from zygote`; SYS_CHROOT
alone recovers it). Desktops therefore create with
`extraCaps: ["SYS_CHROOT"]` on top of the five-cap wall — operator ruling,
desktops only; sandboxes keep exactly the five — and Chromium runs its
real renderer sandbox as the non-root `desk` user. Verified live: `CapEff
0x400cb` inside the desktop and `chrome://sandbox` read back through the
AT-SPI tree (`GOBLIN_DESKTOP_LIVE=1`).

**The desktop image** (`deploy/desktop/Containerfile`, Debian
trixie-slim) carries its X stack and **cua-driver** (trycua/cua, MIT;
official linux-x86_64 binary, version + sha256 pinned in the
Containerfile). Probe-verified at cua-driver 0.34.1 under runc:

- Element tokens are session-scoped — every call carries the lease's
  session label.
- Chromium's AT-SPI tree appears with `--force-renderer-accessibility` and
  a session bus (52 elements; input and button frames match the
  screenshot). Click by element verified independently.
- Honest outcomes, verbatim: `"effect":"unverifiable"` on dispatch,
  `"effect":"none"` on refusal, `stale_element_token` after a reload — a
  clean refusal, never a blind click. Chromium takes keys only with
  `delivery_mode:"foreground"` on X11; `set_value` on a web entry is
  refused.
- xdotool + scrot stay as the coordinate fallback (E2B's primitive set,
  verified in the same probe).
- **`goblin-launch` pins the desk identity, not the environment.** Run as
  root it `setpriv`s to the fixed `desk` uid/gid before dispatching the
  app; other non-root callers are refused. The session env is fixed in the
  script — nothing a session user can write under `/run/desk` is
  evaluated, and no caller input steers the target identity.

Building the image is operator permission, like pulling one: goblin never
builds through a tool; a missing image errors with the exact build line.

**Observation binding.** Observation tools are safe to repeat; input is
**bound to the latest observation** (Eliza's mechanism): an input names
the screenshot id it acted on; a stale id is refused, and a repeat of an
identical action against an unchanged frame is refused. A container
restart invalidates the newest observation before `podman.start`, so a
dead frame's id can never dispatch input again; the restart note tells
the caller to observe fresh.

**Logging.** Every desktop lifecycle op, lease transition (claim, renew,
expire, release, handoff) and network toggle logs desktop, holder and
reason. A screenshot of a weird result plus goblin.log must say which
desktop, which lease holder, which frame the action was bound to, and
what the driver claimed happened.

### Live view and operator control (operator, 2026-12-08, #863)

The app shows a desktop live and lets the operator drive it.

- **Where.** A computer child's spawn shows a Browser card in the chat:
  its status and a small live picture. Open preview puts the desktop in
  a pane beside the chat (full screen on a phone), with Stop, Take
  control of the browser, and close.
- **Transport: real-time, no port.** Each viewer gets its own
  `x11vnc -inetd` inside the desktop, started by `podman exec -i` as
  `desk` through `socat STDIO EXEC:…` (x11vnc refuses a plain pipe;
  socat gives it a socketpair). Goblin pipes that exec to a WebSocket at
  `/api/app/desktops/<name>/stream`. No port listens in the container or
  on the host. The browser draws it with noVNC.
- **Viewer cleanup.** x11vnc runs under `setpriv --pdeathsig KILL`, so
  it dies when socat does. Measured on the verify image: when its client
  is gone, x11vnc hangs in its own SIGTERM handler (SIGTERM stays
  blocked), and socat passes no signal on when it exits on EOF. Without
  the KILL, every closed viewer could leave an x11vnc behind.
- **Auth.** A browser cannot put a bearer token on a WebSocket. The app
  posts to `…/ticket` with its normal auth and gets a one-use ticket that
  lives 30 s. At most 4 streams per desktop.
- **View is read-only in the desktop.** A view stream runs
  `x11vnc -viewonly -nosel`: input and clipboard are dropped at the
  source, not in the browser.
- **Take control: the agent pauses, the operator hands back.** Take
  control moves the lease to the operator (`LeaseHolder` kind
  `operator`), so the child's next desktop call is refused, and it marks
  the newest observation used, so the child must observe fresh. A
  control stream (x11vnc without `-viewonly`) opens only while the
  operator holds the lease, checked in the desktop's lane. While a control
  stream is open, goblin renews the lease every minute; a lost lease
  closes the stream.
- **Hand back.** Done closes control streams first, then releases the
  lease, then records a notice to the child's parent: the operator
  handed the desktop back, the child's status, and the `send` verb to
  continue it. Closing the app's desktop view or leaving the chat hands
  back the same way (design/app.md → Desktops in a chat). The operator's
  typing goes to the desktop only, never to a model.
- **Renewal never takes a lease.** The minute renewal extends only a
  lease the operator still holds (`renewControl`); a renewal racing a
  hand back cannot claim the freed desktop.
- **Stop** stops the child's conversation; the child settles `stopped`
  and releases its lease. A call still waiting when Stop lands sends no
  input and leaves its observation unused; input already sent stays.

The image carries `x11vnc` and `socat` from tag `:2`. Building it and
recreating desktops on the new image are operator acts.

**Out, explicitly.** Controlling the operator's own KDE Wayland session
(a separate design: portal RemoteDesktop/libei, per-session consent),
logged-in tasks before login handoff exists, Cua Spaces/SDK, E2B's
runtime, Agent Zero's platform, Open Interface and LCU.

## Machine targets: dropped (2026-11-17, kept 2026-11-18)

Delegation runs on this machine only — under hc as under T3 Code.
`delegation.machines` and per-harness machine fields do not come back:
a config carrying the T3 shape (`{provider, model, options}`) or a
`machines` block is rejected at boot with a message naming the
`{kind, args}` fix. The live config on g7 has no `machines` block
(checked 2026-11-17).
