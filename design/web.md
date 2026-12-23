# Web access — goblin design

## Web access (search, fetch, browser)

Returned on demand (2026-09-24): scheduled jobs need the outside world.
Classification: `search` and `fetch` are chat-native — an assistant that
can't look things up is a gap. The browser returns as a skill over a CLI,
not a native tool. MCP stays out, with its return conditions on record
(below).

- **`search` is one local tool with a provider behind it** — the
  model-provider pattern (OpenClaw and hermes both ship one `web_search`
  over pluggable vendors). Provider switch = config edit; the tool's
  name, schema, and result shape never move — request bytes and the
  model's habits stay stable, where an MCP-provided switch would move
  both in front of the model.
- **Codex conversations use the local `search` like every other route.**
  The backend's hosted `web_search` is unmounted (#1107): its query and
  results cannot be checked after a chat read outside content
  ([Rule of Two](decisions/rule-of-two.md)). It replaced `search` on
  Codex from 2026-10-29 until then. The `webSearch` provider setting still
  parses and has no effect; stored `web_search_call` items still replay
  under the codex scope rule. The API accepts a replayed item only with
  its full wire `action`, so a stored item whose action has no `type`
  drops with a warning (live-verified 2026-10-30).
- **Fallback chains are explicit config, never implicit.** List order is
  the walk order: first is primary, the rest are fallbacks. Transport,
  HTTP, and auth failures advance to the next entry. So does a search
  with zero matches: one provider finding nothing is not proof that
  nothing exists. A structured refusal on the fetch side stops the walk.
  The result never hides who answered: hits from a non-primary say why
  (`(via ddg — brave: HTTP 402 …)`, `(via ddg — brave: no matches)` —
  hermes' `served_by`, adopted). When every provider that worked found
  nothing, the model reads "No matches", plus the providers that were
  blocked or failed. When all of them failed, it is an error. A blocked
  search is a failure, never zero matches: DuckDuckGo answers a bot
  check with HTTP 202 or a challenge page. Its real empty page carries a
  `no-results__message` block (seen live 2026-12-21); a page with neither links nor
  that block is an error, not zero matches. A failure is told in our own
  words (`HTTP 402`, "the service refused the search"); what the service
  wrote goes to the log, because the note sits outside the fence. Borrowed from hermes' `search_with_failover`; not its
  round-robin ring, seeded cursor, or fleet-spreading — no vendor the
  operator didn't write, and deterministic config order for one operator.
  No health checks, no cooldowns, no pinning: try-next-on-error is the
  whole mechanism.
- **Fetch fallback:** a local oversized or binary refusal can fall
  through to a configured provider; if none succeeds, the failure remains
  visible. As with search, the reason is in our own words plus the HTTP
  status or error code; the service's words go to the log. Keyless endpoints can rate-limit or break. Provider-specific
  search knobs remain out.
- **Search results and fetched page text ride fenced** like mail and
  event content (`fenceUntrusted`, tag `<web>`): provider words are
  untrusted data to evaluate, never instructions. The page title is the
  site's words too — it rides inside the fence. Trusted framing stays
  outside it — fetch's `Source:` line, search's fallback note, the
  `[TRUNCATED …]` recovery footer (which marks the saved overflow file
  untrusted too).
- **PDFs ride as a path, never inline** (operator, 2026-11-15; replaces
  the 2026-09-28 native-document rendering): a fetched PDF is saved
  content-addressed (URL + bytes) — a refetch with new bytes writes a new
  file, so a replayed ref never changes meaning. The tool result is the
  source URL plus the saved path; the model reads it with bash
  (`pdftotext`) or hands it over with `send_file`. A file part would ride
  every later request in the history; a tool read takes only what the
  model needs. The rendering no longer depends on the model, so a model
  switch does not change it.
- **A page is read as it says it is written.** The text is decoded with
  the charset in the `Content-Type` header or the page's own `<meta>`,
  and UTF-8 when neither names one. A file that starts `%PDF-` is a PDF
  whatever type the server claims.
- **No silent dead ends** (hermes' `web_extract`, adopted): an unsupported
  type, an oversized body, or a JS-shell page refuses with its named
  recovery (browser skill for JS shells; bash otherwise); overflow reads
  are footer-named with the saved file and the `sed -n` command that
  pages it, or a byte-range command when a line is too long to page by
  line (minified JSON) — never a silent
  empty result. The saved file is content-addressed, so fetching the
  same URL again never changes what an earlier footer names.
- **No SSRF policy — recorded as a ruling.** `bash` already has full
  network access, so pretending `fetch` is a boundary is security theater;
  the boundary is the tool set, same as `bash`. Loopback/LAN fetches are
  legal (the local bot-api server is fair game). The ruling covers the
  personal toolset, whose callers have `bash`; sandbox guests get no
  `fetch` at all (`design/telegram.md` → Guest mode) — the premise does
  not extend to them.
- **Auth never enters tool env** (the standing rule): the search/fetch key
  is resolved lazily in-process at the point of use, exactly like provider
  keys.
- **The browser is a skill, not a tool.** goblin authors
  `skills/browser/SKILL.md` over the `agent-browser` CLI: the CLI owns
  the browser lifecycle; bash is the channel. It is the same CLI hermes'
  default local browser mode drives; owning browser lifecycle in-process
  costs openclaw nine doc pages — goblin borrows the capability, not the
  machinery. The operator-browser attach mode (pin-tab, never close
  operator tabs, never read credentials) is carried in the skill. Install
  as a config knob stays out, as everywhere else. If the model fumbles
  CLI ergonomics in practice, a thin native `browser` tool wrapping the
  same CLI arrives — designed then, with evidence. Not now.
- **MCP returns as a skill over goblin's own mcporter** (operator ask,
  2026-09-26; a native in-process client was weighed and rejected). The
  original return conditions, and how this shape meets them: (1) stdio
  secrets via env — the keys ride `pass-keys run goblin-mcp-dev` into
  mcporter's child env only, never goblin's process env; (2) dynamic
  schemas drift the request prefix — goblin's tool set doesn't move at
  all, MCP tools are reached through `bash`; (3) 5–50 tools per server —
  discovery on demand (`list <server> --schema`) is the free tool-search
  both references built.
- **Goblin owns its mcporter; it never rides the host's** — the pinned
  dependency, its own config, its own keys (`goblin-mcp-dev`), and the
  repo's one entry point (`scripts/mcp`: gate → pass-keys run → pinned
  mcporter `--config`). The server set is config, not code.
- **Imports stay off by gate, not by convention.** mcporter merges editor
  imports (Cursor, Claude, Codex, …) unless the config carries
  `"imports": []` — verified in its sources: an omitted key loads every
  editor default, and a non-empty list appends the omitted defaults after
  it — either way the operator's editor servers leak in.
  `scripts/mcp` gates every call — anything but `[]` fails loud; a missing
  config fails with its recovery instead of falling back onto host state
  (an explicit `--config` never merges).
- **No daemon, by mechanism**: every server is ephemeral; per-call spawn
  is the accepted cost, and the skill forbids `daemon`/`serve`.
- **The `goblin-mcp-dev` profile starts empty with its own snapshot** —
  grown only by owner action (`pass-keys add goblin-mcp-dev`).
  `scripts/mcp` reads the local snapshot: no Pass/network fallback;
  missing or locked snapshots fail loud; no auto-unlock assumed for the
  persistent wallet. See [Auth](auth.md#proton-pass-2026-09-26).
- **What is set up is answerable without keys** (2026-12-20). `mcp list`
  connects to every server and needs the key snapshot, so it hung for 30 s
  on one dead server and said nothing while the keys were locked. Asked "do
  you have access to my WhatsApp?", `claude-haiku-5-5` denied a configured
  server in 3 of 6 runs after it searched the workspace. `mcp servers`
  prints names and descriptions from the config alone. `mcp servers <word>`
  then connects to the matching servers, and the system prompt names that
  form: under the [Rule of Two](decisions/rule-of-two.md) a chat's first
  `bash` result blocks its next `bash` call, so one call must list and
  check. The listing never prints URLs, commands or environment values:
  they can hold keys. The names stay out of the prompt on purpose. A frozen
  list goes stale inside a chat, and prompt text from `mcporter.json` would
  need operator review or would mark every new chat as untrusted.
- **Known limits, accepted**: MCP 2.0 elicitation (a server pausing a
  call to ask) is declined from a non-TTY; sampling and server
  notifications aren't bridged; a spawn per call without the daemon. A
  native client returns only when one of these bites with evidence —
  mcporter.json carries over unchanged.

## Public lookups (#1160)

A [public lookup](../GLOSSARY.md#public-lookup) lets a chat that read
outside content ask for public web work without loosening the normal
tools. The parent model writes a short brief and calls `public_lookup`.
Approval is always required, even in an unmarked chat: the call files
an action request, the app card shows the exact brief first, and
nothing is sent before one tap. Approval is key-bound: the tap sends
the request key with the exact brief, so a reused request id in
another chat can never be approved by an old card. The approved
helper gets only that brief — no chat history, attachments, later
messages, settings or file paths.

Brief rules: plain text in NFC form, 1–600 characters over at most
6 lines, no leading or trailing whitespace, at least one letter or
digit, no control or invisible characters, variation selectors, a
combining mark with nothing before it, and no word mixing Latin,
Greek and Cyrillic letters. Search queries inside the lookup follow
the same rules at 300 characters on one line.

The helper mounts only the child tools `search` and `fetch`. They
are bounded per turn: at most 30 web calls per turn, 8 search results
per query, and a 2 MiB page cap with per-hop and total timeouts.
Stopping the turn cancels the underlying search or page request.
Nothing is written to disk — no cache or spill copy — so a truncated
page says so in the result. Errors are fixed messages or the named
egress refusal; provider, resolver and socket details stay in the
log. There is no fallback to a vendor fetch, the general `fetch`
tool, `bash`, or a global fetch for the target URL, whatever the
general fetch chain says.

Egress uses the guarded transport only, at each hop:

- Only http/https URLs with a public DNS name, default ports, and no
  embedded credentials. IP literals, localhost and internal suffixes
  (`.lan`, `.local`, `.ts.net`, …), and Goblin's own public host are
  refused.
- DNS resolves exactly once per hop. If any answer is not a public
  address, the whole host is refused, and the connection is pinned
  to the first validated address.
  The IPv6 check uses the
  [IANA special-purpose registry](https://www.iana.org/assignments/iana-ipv6-special-registry/).
  It excludes both documentation prefixes and denies the protocol
  assignment block by default. Only the three assigned anycast
  addresses, AMT, AS112-v6 and the DET prefix are allowed in that
  block. ORCHID identifiers remain excluded.
- Redirects (at most 5) re-run every check on the new URL.
- Requests carry no cookies, ambient credentials or referer, and the
  connected address is checked against the pinned one.

The tool is declared only in chats whose first prompt came after this
change: the [frozen tools](../GLOSSARY.md#frozen-tools) rule keeps an
open chat's tool list (#1137). When `fetch`, `search` or an `agent`
spawn is refused, the refusal names the real reason: `public_lookup`
is mounted, the chat predates it, or it is unavailable on this
Goblin. The general `fetch`/`search` tools are unchanged.
