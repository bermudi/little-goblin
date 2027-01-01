# Speech recognition — goblin design

## ASR (speech → text)

TinyASR (Telegram Messenger) is the default engine; cloud kinds are an
explicit menu behind one interface (Engine interface). Groq stays a kind.
Intake semantics live in the model layer (`design/model.md`); this doc
owns the engine layer.

**A failed intake transcription is recorded, not silently dropped (ruling
2026-10-17).** Intake keeps the attachment — transcription is enrichment, not
intake — but records the bounded provider failure on the part for the
no-audio-modality fallback to render. A silent path-only fallback would make
the model rediscover failure with tools; the recorded reason says "your ASR
config is broken". Both intake doors populate it (tg voice/video, app
speech); a failure never mints a `transcript` field.

### Engine interface

- Empty transcript ("no speech") is the ORCHESTRATOR's null, not the
  engine's. Failures throw with the provider's name and status in the
  message; a provider outage must never read as silence (#101, unchanged).
- Auth refs resolve lazily at the point of use, like every other provider;
  resolved keys never enter logs.
- The AI SDK `transcribe()`/`TranscriptionModel` layer and `@ai-sdk/groq`
  are gone — chat never used the latter. TTS is hand-rolled the same way
  (`tts.ts`); ASR matches.

### Config

- `fallbacks` (≤4) turns the block into an ordered retry chain: the
  block's own kind first, then each entry on engine failure only — a
  produced transcript or a genuine "no speech" `null` ends the run. A
  segmented recording that fails partway keeps the parts it has and ends
  with a note that says at which part it stopped, so nobody reads it as
  the whole recording.
  Depth is one by construction (an entry carries no fallbacks of its
  own), and a fully failed chain throws one error naming each engine,
  so the recorded `transcriptionError` keeps every link's reason. Each
  link gets the full orchestration — cap check, segmentation — so a
  wav-profile fallback (tinyasr, mimo, onemin's qwen3) still transcodes
  first. The
  settings form edits the chain like the search/fetch chains — per-entry
  kind/model/auth/language plus order controls — and a save rewrites
  `goblin.json5` as the canonical parsed object (2026-10-19).
- `openrouter` is the metaprovider: its STT catalog (verified 2026-10-09)
  is one `model:` string away. The dedicated kinds (elevenlabs, gemini,
  mistral, openai) exist for direct billing/privacy control — same data,
  no middleman.
- Chat-by-instruction kinds (`gemini`) inherit the chat model's language
  coverage and output-token price, and a commentary-answering model produces
  commentary — the operator owns the model choice.
- `mimo` is a dedicated ASR model on Xiaomi's first-party Open Platform API
  (api.xiaomimimo.com) — the audio part alone is the request; billing is per
  input-audio hour, reported back as `usage.seconds`.
- `onemin` uses a different speech API from its OpenAI-compatible chat
  endpoint. Its asynchronous path avoids the documented 524 timeout;
  malformed success responses must not be mistaken for silence. The
  adapter and pinned fixtures are `src/agent/onemin-speech*.ts`.
- **Unverified:** `gemini`, `mimo`, `mistral`, `logfare`, and `onemin` are doc-pinned,
  not live-probed (no local key at implementation time). Logfare is an
  OpenAI-compatible relay — its docs note requests may be logged
  (PII-scrubbed) for eval, so it is not the kind to pick for audio you want
  kept off third-party disks. OpenRouter warns ~60 s upstream processing per
  request — long files prefer tinyasr/groq.

### Borrowed from openclaw

Borrowed from openclaw (MIT, `src/media-understanding/`): the *shape*, not
the code — a local kind (we pin one engine where they probe candidates)
and OpenAI-compatible `/audio/transcriptions` as the shared cloud adapter.
Their plugin registry and per-provider option surfaces are non-goals here.

### TinyASR: the local default

Telegram Messenger's TinyASR: INT4 Zipformer/zapformer language packs
(30–38 MiB gzipped each) covering 75 languages, CPU-only, 16 kHz mono float
in, with punctuation, capitalization, paragraph splitting, Silero VAD, and
spoken language identification (`tinylid`). Integration is the upstream
WebAssembly build of the Rust library in a worker thread (in Bun, no build
toolchain and no platform gate), loading the pinned artifacts into its own
memory per transcription: no daemon, no Python, no subprocess. All artifacts
and code are pinned and digest-verified; audio never leaves the box.

- **Artifacts:** fetched on first use into `$GOBLIN_HOME/cache/tinyasr`,
  digest-pinned, re-verified on every transcription — a mismatch fails loud
  instead of running different bytes. URLs pin upstream commits, never
  branch refs (the #470 Whistle lesson carried over). The wasm engine is
  pinned by GitHub commit; the VAD, language-ID, paragraph, and language
  pack models by Hugging Face commit. No local override config: WASM runs
  on every platform and pre-seeded cache files pass the same check.
- **Language:** TinyASR recognizes exactly one language per pass and never
  guesses. With `language` unset, `tinylid` picks it from VAD-gated speech
  before the language pack is fetched, scanning the segment in bounded
  five-minute windows until speech appears (so a long silent lead-in still
  finds later speech); a pinned code (or alias such as `zh` → `zh-Hans`)
  skips detection and fetches only that pack. Packs are per language group;
  aliases route variant families to their pack.
- **Audio:** wav profile (16 kHz mono pcm_s16le), with 1 s of zero padding
  added on both sides for the VAD (a leading zero pad alone gets dropped if
  the engine drains before speech arrives). The orchestrator segments at
  14 minutes (one eighth of the shared 1 h 52 m call cap), so each wasm pass
  holds at most ~54 MB of audio; the worker streams the wav into
  `tinyasr_file_*` in 5 s chunks, finishes, then drains `tinyasr_file_next`
  one piece at a time, so long recordings do not block the server event
  loop. `tinypar` inserts paragraphs; keywords from config join into raw text
  for `tinyasr_file_set_context` (title source, shallow fusion over BPE
  pieces; common one-token words are filtered by the model).
- **Speed, measured** (g7, i7-8750H, single-thread wasm): an 11 s real
  speech clip transcribed in ~1.25 s (~9× realtime), plus ~0.25 s per call
  to verify, gunzip, and load the ~33 MB language pack; wasm memory peaks
  around 90 MB during a call. Synthetic `espeak` audio can be misclassified
  by `tinylid` (pin `language` for synthetic verification), and quality
  across the other language packs is upstream-benchmarked, not locally
  measured beyond English.

### Orchestrator (prep and timestamps)

Size and duration limits, container profiles and segmentation are owned by
`src/agent/transcribe*.ts`. Unknown duration must not bypass the bounds.
- The segment pass rebuilds timestamps before the muxer sees them (ruling
  2026-10-17, bugs-2026-10 F6): MediaRecorder containers (duration=N/A,
  per-packet cluster pts — PWA voice notes on every browser) cut by real
  wall time once pts are derived from the decoded sample count. Container
  pts are never trusted; contiguous decoded frames are the truth.
- The stored artifact gets the same rebuild at upload: Chromium stamps
  packets on the recording device's monotonic clock — a 14 s note at pts ≈
  uptime played as ~10 h with dead seeking. The gate is content-probed,
  never the declared part type (Bun's formData re-types by extension — webm
  notes arrive claiming `video/webm`); recorder containers re-stamp to an
  honest `audio/*` ref, and an unparseable or unfixable upload stores
  verbatim — a broken note still transcribes and plays, and upload never
  fails over normalization.

## TTS (text → speech)

Server side, `tts.ts` is hand-rolled like ASR: sentence chunks (10k chars,
4k for 1min), one synth + ffmpeg ogg remux per chunk — each chunk is a complete standalone
ogg file on the wire (`/api/app/tts`, base64). Up to three chunks run in
parallel; on the first failure no new chunk starts, and in-flight work is
joined before the original failure is reported.

The `speak` tool joins those parts into one ogg, so a long text arrives as
one voice note with one seek bar. If the join fails or the parts pass 45 MB
(Telegram bots may upload 50 MB), the parts go out one by one.

**Every door strips reply markdown to spoken text before its speaker
(ruling 2026-10-19).** The tg doors did this from the start (`speakable`,
`speechContent`); the app `/api/app/tts` route now strips too — the client
sends raw reply markdown, and the voice was reading "asterisk asterisk"
through bold text. `stripMarkdown` also speaks shapes, not symbols: table
rows become comma lists (separator rows vanish), horizontal rules drop,
common HTML entities decode, and snake_case splits at its underscores. A
reply that strips to nothing (a pure code block) answers 422 "nothing
speakable in this reply", not silence. The `speak` tool does the same to its
text and Markdown files (not `.txt`), and names what it left out.

**The app player never chains the ogg parts into one blob (ruling
2026-10-19).** Chained ogg has no usable timeline in any engine — Chromium
stops dead at the first segment's end and Firefox reports
`duration=Infinity` with a seek that never completes (both verified
headless). Each part keeps its own `Audio` element; metadata for every part
preloads before playback and a cumulative duration map translates global
position ⇄ (element, offset), which is what makes the player's seek bar and
±10s steps cross part boundaries. Speed rides `playbackRate` +
`preservesPitch`. An element `error` with sound behind it advances like
`ended` — engines fire `error` instead of `ended` on mildly malformed
stream tails, and audio the operator already heard is not a failed read
(the old per-chunk sequencer printed "playback failed" over a working
playback, 2026-10-19); an error before any sound names its MediaError code.
A single part whose metadata loads with no finite duration still plays, with
no seek bar and its position only; a multi-part read with an unknown-length
part still fails. Metadata preload is bounded by a 10 s timeout so a wedged
decoder cannot hang a start. A refused `play()` (autoplay policy, interrupted
resume) leaves the player open at its position with the error shown, and the
play button retries under a fresh gesture; `AbortError` is a pause/load race,
not a failure. MediaError code 4 (source not supported) says the file is
damaged or in a format the browser can't play; any other code shows its number. The chosen speed is a
preference in localStorage, best-effort: storage being unavailable only costs
remembering it. The player is one app-wide [player bar](../GLOSSARY.md) under
the header (`app/src/player.tsx`) and also plays sent sound files and the
reader's Listen; two simultaneous players would mix.

## Non-goals

- **Chains stay shallow.** Search/fetch chains exist because lookups
  are cheap and failure-prone; a transcript is one deliberate artifact,
  so the retry is the operator's explicit `fallbacks` list — ordered,
  depth-one, capped at four — never a model-improvised engine hop
  (2026-10-19: a groq quota failure once produced a bash-needle
  "fallback"; tinyasr belongs last in a written chain, not in a tool
  call).
- **No whisper.cpp/sherpa/parakeet probing.** TinyASR is the local engine.
  Candidate detection is openclaw's answer to shipping to unknown machines;
  goblin has two.
- **No streaming/realtime ASR.** Telegram voice notes are files; TinyASR's
  streaming mode buys nothing at intake, and the full-context pass over the
  finished recording is the accurate path.
- **No provider-option passthrough** (diarize, tag_audio_events,
  transcript_edit, timestamps). The transcript is for the model to read;
  none of that changes the intake artifact. `keywords` on tinyasr is the one
  bias knob because name errors are the personal-assistant failure mode.

## Verbatim contracts

External request/response and error bodies are pinned verbatim in the engine
test fixtures; probed live 2026-10-09 (openrouter's `ogg` input format
2026-10-10), and the doc-pinned arms (gemini, mimo, mistral, logfare,
onemin) stay **Unverified** until an operator provisions their keys.
One 1min generalization is labeled as such in the fixtures: qwen3-asr-flash's
page carries the only STT response example, so "the transcript is
`resultObject[0]`" is pinned from it and assumed for the family —
whisper-1's page documents no response example.
