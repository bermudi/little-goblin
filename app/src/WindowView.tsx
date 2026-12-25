// The context window view — pi-mono's session viewer, stolen for one
// goblin conversation (design/app.md → Context window view). The newest
// model call's captured prompt — system, tool schemas, every message as
// the model read it — plus the call lineage. Read-only; media bytes were
// stubbed at capture and render as counts, never images.

import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getContext, getWindow } from "./api.ts";
import { Markdown } from "./markdown.tsx";
import { bytes, describe, LoadFailed, ts } from "./opsShared.tsx";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import { TrajectoryChart } from "./TrajectoryChart.tsx";
import { buildTrajectory } from "./trajectory.ts";
import type { AppContextView, AppWindowView } from "../../src/http/app-wire.ts";
import { isObject } from "../../src/narrow.ts";
import { noSubscribe, useLiveStoreOrNull } from "./useLive.tsx";

type Segments = NonNullable<AppWindowView["segments"]>;

// Segment display names — keys are code-owned server-side
// (src/turn/itemize.ts); toolResults is a subset of history and renders
// as an indented note, never a bar of its own.
const SEGMENTS: { key: keyof Segments; label: string }[] = [
	{ key: "identity", label: "identity (SOUL.md)" },
	{ key: "environment", label: "environment" },
	{ key: "project", label: "project" },
	{ key: "agentsMd", label: "AGENTS.md" },
	{ key: "botMemory", label: "Bot memory" },
	{ key: "userMd", label: "USER.md" },
	{ key: "skills", label: "skills" },
	{ key: "toolDefs", label: "tool schemas" },
	{ key: "history", label: "history" },
];

type RoleFilter = "all" | "user" | "assistant" | "tool";

const ROLE_FILTERS: { key: RoleFilter; label: string }[] = [
	{ key: "all", label: "all" },
	{ key: "user", label: "you" },
	{ key: "assistant", label: "goblin" },
	{ key: "tool", label: "tools" },
];

// Serialized size of one message — the same chars-not-tokens estimate
// the gauge's itemization uses, computed client-side from the payload.
function isUnknownArray(value: unknown): value is unknown[] {
	return Array.isArray(value);
}

function chars(value: unknown): number {
	return JSON.stringify(value ?? null).length;
}

function partText(part: unknown): string {
	if (typeof part === "string") return part;
	if (typeof part !== "object" || part === null) return "";
	const p = part as { text?: unknown };
	return typeof p.text === "string" ? p.text : "";
}

// The model's view of a tool result output — { type: "text"|"error-text",
// value } unwraps to its string; anything else renders as JSON.
function toolOutputText(output: unknown): string {
	if (typeof output === "string") return output;
	if (typeof output !== "object" || output === null) return JSON.stringify(output ?? null);
	const o = output as { type?: unknown; value?: unknown };
	if ((o.type === "text" || o.type === "error-text") && typeof o.value === "string") return o.value;
	return JSON.stringify(output, null, 2);
}

function mediaSize(part: unknown): string | null {
	if (!isObject(part)) return null;
	const data = part.data ?? part.image;
	if (isObject(data) && typeof data.count === "number") {
		return bytes(data.count);
	}
	if (typeof data === "string" && data.length > 0 && !data.startsWith("http")) {
		return bytes(Math.ceil((data.length * 3) / 4));
	}
	return null;
}

function Json({ value }: { value: unknown }) {
	return <pre className="win-json">{JSON.stringify(value, null, 2)}</pre>;
}

function TextPart({ text, raw }: { text: string; raw: boolean }) {
	if (raw) return <pre className="win-json">{text}</pre>;
	return (
		<div className="win-text">
			<Markdown text={text} />
		</div>
	);
}

function MessageCard({
	message,
	index,
	raw,
	openBodies,
}: {
	message: { role: string; content: unknown };
	index: number;
	raw: boolean;
	openBodies: boolean;
}) {
	const content = message.content;
	const parts: unknown[] = isUnknownArray(content) ? content : [content];
	return (
		<li className={`win-msg win-msg-${message.role}`} data-role={message.role}>
			<div className="win-msg-head">
				<span className="win-idx">#{index + 1}</span>
				<span className="win-role">{message.role}</span>
				<span className="win-size">{chars(message.content).toLocaleString()} chars</span>
			</div>
			{raw ? (
				<Json value={message} />
			) : (
				<div className="win-parts">
					{parts.map((part, i) => {
						if (typeof part === "string") {
							return <TextPart key={i} text={part} raw={raw} />;
						}
						if (!isObject(part)) {
							return (
								<pre key={i} className="win-json">
									{String(part)}
								</pre>
							);
						}
						const p = part;
						const type = typeof p.type === "string" ? p.type : "unknown";
						if (type === "text") {
							return <TextPart key={i} text={partText(part)} raw={raw} />;
						}
						if (type === "reasoning") {
							// Keyed by the toggle so the collapse re-derives when
							// it flips; the operator's own open/close wins after.
							return (
								<details key={`r${openBodies ? "o" : "c"}${i}`} open={openBodies}>
									<summary>thinking</summary>
									<pre className="win-json">{partText(part)}</pre>
								</details>
							);
						}
						if (type === "tool-call" || type === "tool-result") {
							const name = typeof p.toolName === "string" ? p.toolName : "?";
							const isCall = type === "tool-call";
							const body = isCall ? (
								<Json value={p.input ?? null} />
							) : (
								<pre className="win-json">{toolOutputText(p.output ?? null)}</pre>
							);
							return (
								<details key={`t${openBodies ? "o" : "c"}${i}`} open={openBodies}>
									<summary>
										{isCall ? "call" : "result"} · {String(name ?? "")}
										{!isCall && p.output !== undefined && (
											<span className="win-size"> {chars(p.output).toLocaleString()} chars</span>
										)}
									</summary>
									{body}
								</details>
							);
						}
						if (type === "file" || type === "image") {
							const mediaType = typeof p.mediaType === "string" ? p.mediaType : "media";
							const size = mediaSize(part);
							const url = typeof p.data === "string" && p.data.startsWith("http") ? p.data : null;
							return (
								<span key={i} className="chip">
									{type} · {mediaType}
									{size !== null ? ` · ${size}` : ""}
									{url !== null ? ` · ${url}` : " · bytes omitted"}
								</span>
							);
						}
						return <Json key={i} value={part} />;
					})}
				</div>
			)}
		</li>
	);
}

function CallsTable({ calls }: { calls: AppWindowView["calls"] }) {
	return (
		<div className="win-tablewrap">
			<table className="win-table">
				<thead>
					<tr>
						<th>when</th>
						<th>model</th>
						<th>in</th>
						<th>out</th>
						<th>cache read</th>
						<th>cache write</th>
						<th>prefix</th>
						<th>shared</th>
						<th>purpose</th>
						<th>status</th>
					</tr>
				</thead>
				<tbody>
					{calls.map((c) => (
						<tr key={c.callId}>
							<td>{ts(new Date(c.startedMs).toISOString())}</td>
							<td>{c.model}</td>
							<td>{c.inputTokens?.toLocaleString() ?? "?"}</td>
							<td>{c.outputTokens?.toLocaleString() ?? "?"}</td>
							<td>{c.cacheRead?.toLocaleString() ?? "—"}</td>
							<td>{c.cacheWrite?.toLocaleString() ?? "—"}</td>
							<td title="relation to the previous call's prompt: first / same / append / rewrite">
								{c.prefixRelation}
							</td>
							<td>{c.sharedMessages}</td>
							<td>{c.purpose ?? "turn"}</td>
							<td>{c.status}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

const num = (n: number): string => n.toLocaleString();

function cutNote(view: AppWindowView): string {
	const callsCut = view.calls.length < view.callCount;
	const toolsCut = view.toolRuns.length < view.toolRunCount;
	if (callsCut && toolsCut) {
		return `Shows the newest ${num(view.calls.length)} of ${num(view.callCount)} model calls and the newest ${num(view.toolRuns.length)} of ${num(view.toolRunCount)} tools.`;
	}
	if (callsCut) {
		return `Shows the newest ${num(view.calls.length)} of ${num(view.callCount)} model calls.`;
	}
	return `Shows the newest ${num(view.toolRuns.length)} of ${num(view.toolRunCount)} tools.`;
}

// The parts of the window, biggest first. Characters come from the
// captured window; tokens come from the context read (the gauge's scaling
// of the same itemization) when it answered. Neither is invented here.
function Breakdown({
	segments,
	tokens,
}: {
	segments: Segments;
	tokens: Map<string, number> | null;
}) {
	const rows = SEGMENTS.map(({ key, label }) => ({ key, label, n: segments[key] ?? 0 }))
		.filter((r) => r.n > 0)
		.sort((a, b) => b.n - a.n);
	const total = rows.reduce((sum, r) => sum + r.n, 0);
	if (total === 0) return null;
	return (
		<table className="win-break">
			<thead>
				<tr>
					<th>part</th>
					<th className="num">chars</th>
					{tokens !== null && <th className="num">tokens</th>}
					<th className="num">share</th>
					<th aria-hidden />
				</tr>
			</thead>
			<tbody>
				{rows.map((r) => {
					const share = (r.n / total) * 100;
					const tokenCount = tokens?.get(r.key);
					return (
						<tr key={r.key}>
							<td>{r.label}</td>
							<td className="num">{num(r.n)}</td>
							{tokens !== null && (
								<td className="num">{tokenCount !== undefined ? num(tokenCount) : "—"}</td>
							)}
							<td className="num">{share < 1 ? "<1" : Math.round(share)}%</td>
							<td className="win-break-bar" aria-hidden>
								<span style={{ width: `${Math.max(share, 1)}%` }} />
							</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}

function nextTurnNote(ctx: AppContextView | null, stale: boolean, ctxErr: string | null): string | null {
	if (stale) return "The model changed since this capture: the next turn rebuilds the window.";
	if (ctxErr !== null) return `Couldn't read the token count: ${ctxErr.replace(/\.$/, "")}. Press Refresh to try again.`;
	if (ctx === null) return null;
	if (ctx.input === null || ctx.limit === null || ctx.limit <= 0) {
		return "No token count for this window: the provider reported no usage, so the fill and the room before compaction are unknown.";
	}
	const model =
		ctx.modelLimit !== null && ctx.modelLimit !== ctx.limit
			? ` The model itself takes up to ${num(ctx.modelLimit)}.`
			: "";
	if (ctx.input >= ctx.limit) {
		return `${ctx.estimated ? "Probably at" : "At"} or above the ${num(ctx.limit)}-token limit: the turn that just ended compacts the history before the next one.${model}`;
	}
	return `A finished turn at ${num(ctx.limit)} tokens compacts the history. ${ctx.estimated ? "About " : ""}${num(ctx.limit - ctx.input)} tokens of room remain before that.${model}`;
}

function WindowSummary({
	view,
	ctx,
	ctxErr,
	stale,
}: {
	view: AppWindowView;
	ctx: AppContextView | null;
	ctxErr: string | null;
	stale: boolean;
}) {
	const used = ctx?.input ?? null;
	const limit = ctx?.limit ?? null;
	const pct = ctx?.pct ?? null;
	const note = nextTurnNote(ctx, stale, ctxErr);
	const nearing = pct !== null && pct >= 100;
	const guess = ctx?.estimated === true ? "~" : "";
	const usedLabel = guess === "" ? "tokens used" : "tokens, estimated";
	return (
		<section className="win-summary">
			<div className="sumstrip">
				<div className={`sumtile${nearing ? " warn" : ""}`}>
					<b>{used === null ? "—" : `${guess}${num(used)}`}</b>
					<span>{limit === null ? usedLabel : `${usedLabel} of ${num(limit)}`}</span>
				</div>
				<div className={`sumtile${nearing ? " warn" : ""}`}>
					<b>{pct === null ? "—" : `${guess}${pct}%`}</b>
					<span>of the limit</span>
				</div>
				<div className="sumtile">
					<b>{view.messages === null ? "—" : num(view.messages.length)}</b>
					<span>messages</span>
				</div>
				<div className="sumtile">
					<b>{view.tools === null ? "—" : num(view.tools.length)}</b>
					<span>tools</span>
				</div>
				{ctx?.cacheHitRate != null && (
					<div className="sumtile">
						<b>{Math.round(ctx.cacheHitRate * 100)}%</b>
						<span>read from cache</span>
					</div>
				)}
			</div>
			{pct !== null && (
				<div
					className="win-fill"
					role="img"
					aria-label={`${guess === "" ? "" : "About "}${pct}% of the limit used${guess === "" ? "" : ", an estimate"}; compaction at 100%`}
				>
					<span className={nearing ? "win-fill-used warn" : "win-fill-used"} style={{ width: `${Math.min(pct, 100)}%` }} />
				</div>
			)}
			{guess !== "" && (
				<p className="win-next">
					The history changed after this capture. The token count is an estimate for the next request, not the size of the
					prompt below.
				</p>
			)}
			{note !== null && <p className={nearing ? "win-next warn" : "win-next"}>{note}</p>}
		</section>
	);
}

function WindowBreakdown({ view, ctx }: { view: AppWindowView; ctx: AppContextView | null }) {
	const segments = view.segments;
	if (segments === null) return null;
	const totalChars = SEGMENTS.reduce((sum, { key }) => sum + (segments[key] ?? 0), 0);
	if (totalChars === 0) return null;
	const tokens =
		ctx?.segments != null && ctx.segments.length > 0
			? new Map(ctx.segments.map((s) => [s.key, s.tokens]))
			: null;
	return (
		<>
			<h3 className="win-h3">What takes the space</h3>
			<Breakdown segments={segments} tokens={tokens} />
			<p className="win-cap">
				{num(totalChars)} chars serialized
				{segments.toolResults > 0 &&
					` · ${num(segments.toolResults)} of the history are tool calls and results`}
				{tokens !== null && " · tokens are the gauge's scaling of the same split"}
			</p>
		</>
	);
}

function Fold({
	title,
	count,
	children,
}: {
	title: string;
	count?: string | undefined;
	children: React.ReactNode;
}) {
	return (
		<details className="win-fold">
			<summary>
				<span className="win-h3-inline">{title}</span>
				{count !== undefined && <span className="win-size"> {count}</span>}
			</summary>
			{children}
		</details>
	);
}

const FOLLOW_MS = 4000;
const NO_ACTIVITY = { data: null, error: null };

function subscribeVisible(onChange: () => void): () => void {
	document.addEventListener("visibilitychange", onChange);
	return () => document.removeEventListener("visibilitychange", onChange);
}

function pageVisible(): boolean {
	return document.visibilityState !== "hidden";
}

function useTurnRunning(conversationId: string): boolean {
	const store = useLiveStoreOrNull();
	const activity = useSyncExternalStore(
		store?.subscribe ?? noSubscribe,
		() => store?.topic("activity") ?? NO_ACTIVITY,
	);
	useEffect(() => store?.retain("activity"), [store]);
	return activity.data?.busy.some((b) => b.id === conversationId) ?? false;
}

function ageOf(ms: number): string {
	const sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec} s`;
	if (sec < 3600) return `${Math.round(sec / 60)} min`;
	return `${Math.round(sec / 3600)} h`;
}

export function WindowView({
	token,
	conversationId,
	title,
	onBack,
	followMs = FOLLOW_MS,
	now = Date.now(),
}: {
	token: string | null;
	conversationId: string;
	title: string | null;
	onBack: () => void;
	followMs?: number;
	now?: number;
}) {
	const [view, setView] = useState<AppWindowView | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const [role, setRole] = useState<RoleFilter>("all");
	const [openBodies, setOpenBodies] = useState(false);
	const [raw, setRaw] = useState(false);
	const [tab, setTab] = useState<"window" | "trajectory">("window");
	const [query, setQuery] = useState("");
	const [ctx, setCtx] = useState<AppContextView | null>(null);
	const [ctxErr, setCtxErr] = useState<string | null>(null);
	const seq = useRef(0);
	const opened = useRef(false);
	const pending = useRef(0);
	const [okAt, setOkAt] = useState(now);
	const [okSeq, setOkSeq] = useState(0);
	const [, setTick] = useState(0);
	const running = useTurnRunning(conversationId);
	const visible = useSyncExternalStore(subscribeVisible, pageVisible, () => true);

	const read = useCallback(
		(part?: "trajectory") => {
			const n = part === undefined ? ++seq.current : seq.current;
			pending.current += 2;
			const settled = () => {
				pending.current--;
			};
			const ok = () => {
				setErr(null);
				setOkSeq((n) => n + 1);
			};
			// Tokens and the limit come from the gauge's read; without it the
			// page still shows the capture in characters.
			getContext(token, conversationId).then(
				(c) => {
					settled();
					if (n !== seq.current) return;
					setCtx(c);
					setCtxErr(null);
				},
				(e: unknown) => {
					settled();
					if (n !== seq.current) return;
					console.error("context read failed", e);
					if (part === undefined) setCtx(null);
					setCtxErr(describe(e));
				},
			);
			getWindow(token, conversationId, part).then(
				(v) => {
					settled();
					if (n !== seq.current) return;
					ok();
					if (part === "trajectory") {
						setView((prev) =>
							prev === null
								? prev
								: {
										...prev,
										model: v.model,
										calls: v.calls,
										toolRuns: v.toolRuns,
										runs: v.runs,
										callCount: v.callCount,
										toolRunCount: v.toolRunCount,
										nowMs: v.nowMs,
									},
						);
						return;
					}
					setView(v);
					if (!opened.current) {
						opened.current = true;
						if (v.capturedAt === null && v.calls.length > 0) setTab("trajectory");
					}
				},
				(e: unknown) => {
					settled();
					if (n === seq.current) setErr(describe(e));
				},
			);
		},
		[token, conversationId],
	);
	const load = useCallback(() => {
		setErr(null);
		setCtxErr(null);
		read();
	}, [read]);
	useEffect(load, [load]);
	const rememberOk = useEffectEvent(() => setOkAt(now));
	useEffect(() => {
		if (okSeq > 0) rememberOk();
	}, [okSeq]);

	const follow = useCallback(() => {
		if (pending.current === 0) read(opened.current ? "trajectory" : undefined);
	}, [read]);
	useEffect(() => {
		if (!running || !visible) return;
		follow();
		const timer = setInterval(follow, followMs);
		return () => clearInterval(timer);
	}, [running, visible, follow, followMs]);
	const before = useRef({ running, visible });
	useEffect(() => {
		const ended = before.current.running && !running;
		const shown = !before.current.visible && visible;
		if (visible && !running && (ended || shown)) read();
		before.current = { running, visible };
	}, [running, visible, read]);
	const failing = err !== null;
	useEffect(() => {
		if (!failing) return;
		const timer = setInterval(() => setTick((t) => t + 1), 5000);
		return () => clearInterval(timer);
	}, [failing]);

	// The substring filter's haystacks serialize once per loaded view —
	// re-stringifying every message per keystroke and toggle reads badly
	// on the multi-megabyte payloads this view exists for.
	const haystacks = useMemo(
		() => (view?.messages ?? []).map((m) => JSON.stringify(m).toLowerCase()),
		[view],
	);
	const rows = useMemo(
		() =>
			(view === null ? [] : buildTrajectory(view.calls, view.toolRuns, view.runs, view.nowMs)),
		[view],
	);

	if (err !== null && view === null) {
		return (
			<div className="ops">
				<h2 className="ops-h2">Context window</h2>
				<LoadFailed what="the context window" reason={err} onRetry={load} />
				<div className="ops-back">
					<button type="button" className="ghost" onClick={onBack}>
						‹ Back to {title ?? "the conversation"}
					</button>
				</div>
			</div>
		);
	}
	if (view === null) {
		return (
			<div className="ops">
				<h2 className="ops-h2">Context window</h2>
				<p className="empty">Loading…</p>
			</div>
		);
	}

	const stale = view.capturedModel !== null && view.capturedModel !== view.model;
	const q = query.trim().toLowerCase();
	// The payload is PromptMessage-shaped with media stubbed (see the wire
	// type); every field below is read defensively.
	const isMessage = (m: unknown): m is { role: string; content: unknown } =>
		typeof m === "object" && m !== null && typeof (m as { role?: unknown }).role === "string";
	// Each card keeps its index in the captured window — filtered views
	// number honestly against the unfiltered list, not the subset.
	const messages = (view.messages ?? [])
		.map((message, index) => ({ message, index }))
		.filter((e): e is { message: { role: string; content: unknown }; index: number } =>
			isMessage(e.message),
		)
		.filter(
			(e) =>
				(role === "all" || e.message.role === role) &&
				// oxlint-disable-next-line typescript/no-non-null-assertion -- haystacks is built from the same messages list e.index indexes into
				(q === "" || haystacks[e.index]!.includes(q)),
		);
	return (
		<div className="ops win-page">
			<div className="proj-sec-head">
				<h2 className="ops-h2">Context window</h2>
				<button type="button" className="ghost" onClick={load}>
					Refresh
				</button>
			</div>
			{err !== null && <LoadFailed what="the context window" reason={err} onRetry={load} />}
			{failing && (
				<p className="win-cap" role="status">
					This picture is {ageOf(now - okAt)} old.
				</p>
			)}
			{running && visible && !failing && (
				<p className="win-cap" role="status">
					A turn is running. This page updates every few seconds.
				</p>
			)}
			<p className="lead">
				{view.capturedAt === null ? (
					view.calls.length === 0 ? (
						"No model call yet — the window appears after this conversation's first turn."
					) : (
						"No captured prompt yet — the window is saved when a turn ends."
					)
				) : (
					<>
						Captured {ts(view.capturedAt)} · {view.capturedModel} · {view.steps} step
						{view.steps === 1 ? "" : "s"}
						{stale && (
							<span className="win-stale">
								{" "}
								— this conversation now runs {view.model}; the next turn rebuilds the window
							</span>
						)}
					</>
				)}
			</p>

			{view.capturedAt !== null && <WindowSummary view={view} ctx={ctx} ctxErr={ctxErr} stale={stale} />}
			{(view.capturedAt !== null || view.calls.length > 0) && (
				<Tabs
					value={tab}
					onValueChange={(value) => setTab(value === "trajectory" ? "trajectory" : "window")}
				>
					<TabsList aria-label="Context window views">
						<TabsTab value="window">Window</TabsTab>
						<TabsTab value="trajectory">Trajectory</TabsTab>
					</TabsList>
					<TabsPanel value="window">
						{view.capturedAt !== null ? (
							<>
								<WindowBreakdown view={view} ctx={ctx} />
								<h3 className="win-h3">Raw parts</h3>
								<Fold
									title="System prompt"
									count={view.system !== null ? `${num(view.system.length)} chars` : undefined}
								>
									{view.system === null ? (
										<p className="empty">not captured</p>
									) : raw ? (
										<Json value={view.system} />
									) : (
										<pre className="win-json">{view.system}</pre>
									)}
								</Fold>
								<Fold
									title="Tools"
									count={view.tools !== null ? String(view.tools.length) : undefined}
								>
									{view.tools === null || view.tools.length === 0 ? (
										<p className="empty">
											{view.tools === null ? "not captured" : "no tools mounted"}
										</p>
									) : (
										<ul className="win-tools">
											{view.tools.map((t) => (
												<li key={t.name}>
													<details key={`tool${raw ? "r" : "p"}`}>
														<summary>
															{t.name}
															<span className="win-size">
																{" "}
																{chars(t.parameters).toLocaleString()} chars
															</span>
														</summary>
														{t.description !== null && (
															<p className="win-tooldesc">{t.description}</p>
														)}
														<Json value={t.parameters} />
													</details>
												</li>
											))}
										</ul>
									)}
								</Fold>
								<Fold
									title="Messages"
									count={`${messages.length}${
										messages.length !== (view.messages ?? []).length
											? ` of ${(view.messages ?? []).length}`
											: ""
									}`}
								>
									<div className="win-controls">
										<div className="chips" role="group" aria-label="role filter">
											{ROLE_FILTERS.map((f) => (
												<button
													key={f.key}
													type="button"
													className={role === f.key ? "chip on" : "chip"}
													aria-pressed={role === f.key}
													onClick={() => setRole(f.key)}
												>
													{f.label}
												</button>
											))}
										</div>
										<div className="chips" role="group" aria-label="display">
											<button
												type="button"
												className={openBodies ? "chip on" : "chip"}
												aria-pressed={openBodies}
												onClick={() => setOpenBodies(!openBodies)}
											>
												thinking &amp; tool bodies
											</button>
											<button
												type="button"
												className={raw ? "chip on" : "chip"}
												aria-pressed={raw}
												onClick={() => setRaw(!raw)}
											>
												raw JSON
											</button>
										</div>
										<input
											type="search"
											className="win-search"
											placeholder="filter messages…"
											aria-label="filter messages"
											value={query}
											onChange={(e) => setQuery(e.target.value)}
										/>
									</div>
									<ul className="win-msgs">
										{messages.map((e) => (
											<MessageCard
												key={e.index}
												message={e.message}
												index={e.index}
												raw={raw}
												openBodies={openBodies}
											/>
										))}
									</ul>
									{messages.length === 0 && <p className="empty">nothing matches</p>}
								</Fold>
							</>
						) : (
							<p className="empty">No captured prompt yet.</p>
						)}
					</TabsPanel>
					<TabsPanel value="trajectory">
						{(view.calls.length < view.callCount || view.toolRuns.length < view.toolRunCount) && (
							<p className="win-traj-cut">{cutNote(view)}</p>
						)}
						{rows.length > 0 && (
							<>
								<h3 className="win-h3">Model calls over time</h3>
								<p className="win-traj-legend">
									<span><i className="win-traj-swatch same" />same prefix</span>
									<span><i className="win-traj-swatch append" />append</span>
									<span><i className="win-traj-swatch rewrite" />rewrite · cache lost</span>
									<span><i className="win-traj-swatch first" />first call</span>
									<span>
										Width is time. A block is a model call. A thin bar under it is a tool that
										call asked for. Empty space is waiting.
									</span>
								</p>
								<TrajectoryChart rows={rows} />
							</>
						)}
						<h3 className="win-h3">Model calls</h3>
						<CallsTable calls={view.calls} />
					</TabsPanel>
				</Tabs>
			)}

			<div className="ops-back">
				<button type="button" className="ghost" onClick={onBack}>
					‹ Back to {title ?? "the conversation"}
				</button>
			</div>
		</div>
	);
}
