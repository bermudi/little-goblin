// Transcript markdown — comfortable reading, not CommonMark
// conformance: anything unrecognized stays literal text.

import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { tagNameOf } from "./domTarget.ts";
import {
	Check,
	Code,
	Copy,
	Info,
	Lightbulb,
	MessageSquareWarning,
	OctagonAlert,
	Terminal,
	TextWrap,
	TriangleAlert,
	X,
} from "lucide-react";
import { Command, CommandInput, CommandItem, CommandList } from "@ui-sdk/react/command";
import { useCopy } from "./useCopy.ts";
import { appendNote, createNote, listNotes } from "./api.ts";
import { useLiveStoreOrNull } from "./useLive.tsx";
import type { AppNoteSummary } from "../../src/http/app-wire.ts";
// Machinery-speech spellings have one owner; the transcript renders
// their prefix, it doesn't re-spell it.
import { isMachineryText } from "../../src/tags.ts";
// core + the languages a chat model actually fences — the /common
// bundle is ~40 grammars the client doesn't need.
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import lua from "highlight.js/lib/languages/lua";
import markdownLang from "highlight.js/lib/languages/markdown";
import { matchGroup } from "../../src/match-group.ts";
import php from "highlight.js/lib/languages/php";
import plaintext from "highlight.js/lib/languages/plaintext";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("diff", diff);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("lua", lua);
hljs.registerLanguage("markdown", markdownLang);
hljs.registerLanguage("php", php);
hljs.registerLanguage("plaintext", plaintext);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

// The link alternative must lead: it swallows the URL inside its own
// parens before the bare-URL branch can split it. ** leads * so
// `**bold**` never halves into `*…*`; emphasis content may not
// start/end in whitespace, so `2 * 3 * 4` stays literal; `_` only
// opens/closes on non-word edges so snake_case identifiers stay
// literal.
// The last alternative catches relative-path links — they only become
// live when the host hands inline() an onFileLink (the document viewer);
// everywhere else they keep rendering as literal syntax. A leading
// scheme (mailto:, data:, javascript:) or # anchor is excluded — those
// are never file opens, so they stay literal too.
const INLINE =
	/\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)|`([^`]+)`|\*\*([^\s*](?:[^\n]*?[^\s*])?)\*\*|\*([^\s*](?:[^\n]*?[^\s*])?)\*|(?<![\p{L}\p{M}\p{N}_*])_([^\s_](?:[^\n]*?[^\s_])?)_(?![\p{L}\p{M}\p{N}_])|~~([^\s~](?:[^\n]*?[^\s~])?)~~|(https?:\/\/(?:[^\s<>"'()\]。，、；：！？（）「」『』]|\([^\s<>"'()]*\))+)|\[([^\]\n]+)\]\((?![A-Za-z][\w+.-]*:|#)((?:[^\s()]|\([^\s()]*\))+)\)/gu;

const URL_TRAIL = /[.,:;!?*_~]+$/;

export function inlineLinkHref(url: string, chips?: readonly unknown[]) {
	return chips === undefined ? url : url.replace(/\uE000(\d+)\uE001/g, (marker, raw: string) => {
		const literal = chips[Number(raw)];
		return typeof literal === "string" ? literal : marker;
	});
}

function inlineAt(text: string, at: number) {
	for (const match of text.matchAll(INLINE)) {
		if (match.index > at) break;
		if (match.index + match[0].length > at) return match;
	}
	return null;
}

export function previewLinkContext(text: string, at: number) {
	let body = text;
	let from = 0;
	let closing = "";
	while (from <= at) {
		const wrapper = inlineAt(body, at - from);
		if (!wrapper) break;
		if (wrapper[1] !== undefined && wrapper[2] !== undefined) {
			const start = from + wrapper.index;
			const end = start + wrapper[0].length;
			const after = text.slice(end, from + body.length).split(/\s/, 1)[0] ?? "";
			const named = { start, end, label: wrapper[1], href: wrapper[2] };
			return { source: text.slice(0, end) + after, closing, named };
		}
		const inner = wrapper[4] ?? wrapper[5] ?? wrapper[6] ?? wrapper[7];
		if (!inner) break;
		const width = (wrapper[0].length - inner.length) / 2;
		const after = body.slice(wrapper.index + wrapper[0].length).split(/\s/, 1)[0] ?? "";
		const punctuation = /^[\p{P}~]*$/u.test(after) ? after : "";
		closing = wrapper[0].slice(-width) + punctuation + closing;
		from += wrapper.index + width;
		body = inner;
	}
	const target = text.slice(at, from + body.length).split(/\s/, 1)[0] ?? "";
	return { source: text.slice(0, at) + target, closing };
}

export function previewLink(text: string, edge: "start" | "end") {
	if (!text.includes("://")) return null;
	for (const match of text.matchAll(INLINE)) {
		if (edge === "start" && match.index !== 0) return null;
		const end = match.index + match[0].length;
		if (edge === "end" && end !== text.length) continue;
		if (match[8] !== undefined) {
			const href = match[8].replace(URL_TRAIL, "");
			return { href, label: href, start: match.index, end: match.index + href.length };
		}
		if (edge === "start") return null;
	}
	return null;
}

// The file a link destination names, as a URI: the fragment selects a
// part of the document, not a filesystem location, so it splits off
// BEFORE decoding — an escaped %23 stays inside a real name — then the
// path percent-decodes, so `my%20report.md` opens the file with a
// space. null = the destination has a malformed escape and cannot name
// a file; the caller keeps the link literal (this module's declared
// contract for anything unrecognizable, visible on the page).
function fileDestination(dest: string): string | null {
	const cut = dest.indexOf("#");
	if (cut >= 0) dest = dest.slice(0, cut);
	try {
		return decodeURIComponent(dest);
	} catch {
		return null;
	}
}

export function inline(
	text: string,
	onFileLink?: ((path: string) => void) | undefined,
	chips?: readonly ReactNode[] | undefined,
	chipLabels?: readonly string[] | undefined,
	linkText = false,
): ReactNode[] {
	const out: ReactNode[] = [];
	const tokenNodes = (value: string): ReactNode[] => {
		if (chips === undefined) {
			return [value];
		}
		const nodes: ReactNode[] = [];
		const token = /\uE000(\d+)\uE001/g;
		let from = 0;
		for (const match of value.matchAll(token)) {
			const index = Number(match[1]);
			if (match.index > from) nodes.push(value.slice(from, match.index));
			nodes.push(
				Number.isSafeInteger(index) && index >= 0 && index < chips.length ? (
					<Fragment key={`chip-${match.index}`}>{chips[index] ?? null}</Fragment>
				) : null,
			);
			from = match.index + match[0].length;
		}
		if (from < value.length) nodes.push(value.slice(from));
		return nodes;
	};
	const addText = (value: string) => out.push(...tokenNodes(value));
	const nested = (value: string, inLink = linkText) => inline(value, onFileLink, chips, chipLabels, inLink);
	let last = 0;
	let i = 0;
	for (const m of text.matchAll(INLINE)) {
		if (m.index > last) addText(text.slice(last, m.index));
		if (linkText && (m[1] !== undefined || m[8] !== undefined || m[9] !== undefined)) addText(m[0]);
		else if (m[1] !== undefined)
			out.push(
				<a key={i} href={inlineLinkHref(matchGroup(m, 2), chips)} target="_blank" rel="noreferrer">
					{nested(m[1], true)}
				</a>,
			);
		else if (m[3] !== undefined) out.push(<code key={i}>{labelsIn(m[3], chipLabels)}</code>);
		else if (m[4] !== undefined) out.push(<strong key={i}>{nested(m[4])}</strong>);
		else if (m[5] !== undefined) out.push(<em key={i}>{nested(m[5])}</em>);
		else if (m[6] !== undefined) out.push(<em key={i}>{nested(m[6])}</em>);
		else if (m[7] !== undefined) out.push(<s key={i}>{nested(m[7])}</s>);
		else if (m[8] !== undefined) {
			const url = m[8].replace(URL_TRAIL, "");
			out.push(
				<a key={i} href={inlineLinkHref(url, chips)} target="_blank" rel="noreferrer">
					{tokenNodes(url)}
				</a>,
			);
			last = m.index + url.length;
			i++;
			continue;
		}
		else if (m[9] !== undefined && onFileLink !== undefined) {
			const dest = fileDestination(matchGroup(m, 10));
			if (dest === null) addText(m[0]);
			else
				out.push(
					<button key={i} type="button" className="md-filelink" onClick={() => onFileLink(dest)}>
						{nested(m[9], true)}
					</button>,
				);
		} else addText(m[0]);
		last = m.index + m[0].length;
		i++;
	}
	if (last < text.length) addText(text.slice(last));
	return out;
}

export function labelsIn(text: string, labels?: readonly string[]): string {
	if (labels === undefined) return text;
	return text.replace(/\uE000(\d+)\uE001/g, (_token, raw: string) => {
		const index = Number(raw);
		return Number.isSafeInteger(index) && index >= 0 && index < labels.length
			? (labels[index] ?? "")
			: "";
	});
}

// clipFences opt-in: a fence longer than CLIP_MIN clips to CLIP_LINES
// plus a show-all tail — operator pastes would otherwise own the
// transcript.
const CLIP_MIN = 20;
const CLIP_LINES = 15;

// An unknown language falls back to plain text — a model's made-up
// fence tag must never blank the code.
function CodeBlock({
	lang,
	code,
	clip,
}: {
	lang: string;
	code: string;
	clip?: boolean | undefined;
}) {
	const { copied, failed, copy } = useCopy();
	const [open, setOpen] = useState(false);
	const [wrap, setWrap] = useState(false);
	const lines = code.split("\n").length;
	const shell = /^(?:bash|sh|zsh|shell|console|status)$/.test(lang.split(/\s/, 1)[0] ?? "");
	const LangIcon = shell ? Terminal : Code;
	const clipped = clip === true && lines > CLIP_MIN;
	// highlight() throws on a grammar bug or unregistered language —
	// hljs escapes markup in its output, so the value is safe HTML.
	const html = useMemo(() => {
		const language = lang.split(/\s/, 1)[0] ?? "";
		if (language !== "" && hljs.getLanguage(language)) {
			try {
				return hljs.highlight(code, { language, ignoreIllegals: true }).value;
			} catch {
				return null;
			}
		}
		return null;
	}, [lang, code]);
	return (
		<div className="codeblock">
			<div className="codeblock-head">
				<span className="codeblock-title">
					<LangIcon size={12} strokeWidth={1.75} aria-hidden />
					<span className="codeblock-lang">{lang === "" ? "text" : lang}</span>
				</span>
				<span className="codeblock-tools">
					<button
						type="button"
						className="codeblock-btn"
						aria-label={wrap ? "Don't wrap lines" : "Wrap lines"}
						aria-pressed={wrap}
						title={wrap ? "Don't wrap lines" : "Wrap lines"}
						onClick={() => setWrap((w) => !w)}
					>
						<TextWrap size={13} strokeWidth={1.75} aria-hidden />
					</button>
					<button
						type="button"
						className={`codeblock-btn codeblock-copy${copied ? " done" : ""}`}
						aria-label={copied ? "Copied" : failed ? "Copy failed" : "Copy code"}
						title={copied ? "Copied" : failed ? "Copy failed" : "Copy code"}
						aria-live="polite"
						onClick={() => copy(code)}
					>
						{copied ? (
							<Check key="ok" size={13} strokeWidth={2} aria-hidden />
						) : failed ? (
							<>
								<X key="no" size={13} strokeWidth={2} aria-hidden />
								<span className="codeblock-copy-err">Copy failed</span>
							</>
						) : (
							<Copy key="cp" size={13} strokeWidth={1.75} aria-hidden />
						)}
					</button>
				</span>
			</div>
			<div className="codeblock-body">
				{/* The cap is a visual clip, not a cut — the pre always holds the
				    full code so copy and select-all stay honest. lh resolves
				    against the pre's own line-height and --codeblock-pad-b its
				    bottom padding, so styles.css keeps owning both metrics. */}
				<pre
					className={[clipped && !open ? "clip" : "", wrap ? "wrap" : ""].join(" ").trim() || undefined}
					style={
						clipped && !open
							? { maxHeight: `calc(${CLIP_LINES}lh + var(--codeblock-pad-b))` }
							: undefined
					}
				>
					{html === null ? (
						<code>{code}</code>
					) : (
						<code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
					)}
				</pre>
				{clipped && !open && <div className="codeblock-fade" />}
			</div>
			{clipped && (
				<button
					type="button"
					className="codeblock-more"
					aria-expanded={open}
					onClick={() => setOpen((o) => !o)}
				>
					{open ? "Show less" : `Show all ${lines} lines`}
				</button>
			)}
		</div>
	);
}

// GitHub alert blockquotes: `> [!NOTE]` on the quote's first line.
const ALERTS = {
	note: { label: "Note", Icon: Info },
	tip: { label: "Tip", Icon: Lightbulb },
	important: { label: "Important", Icon: MessageSquareWarning },
	warning: { label: "Warning", Icon: TriangleAlert },
	caution: { label: "Caution", Icon: OctagonAlert },
} as const;
type AlertKind = keyof typeof ALERTS;

function isAlertKind(v: string): v is AlertKind {
	return v in ALERTS;
}
const ALERT_HEAD = /^\[!(note|tip|important|warning|caution)\]\s*$/i;

// Ordered markers keep their number only to decide the <ol> — items
// render their own position.
const ITEM = /^(\s*)([-*+]|\d+[.)])\s+(?:\[( |x|X)\]\s+)?(.*)$/;
// GFM pipe-table separator row.
const TABLE_SEP = /^\s*(?:\|\s*)?:?-[\s|:.-]*$/;

function splitRow(line: string): string[] {
	const t = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
	return t.split(/(?<!\\)\|/).map((c) => c.trim().replaceAll("\\|", "|"));
}

// A column whose every cell is this short (visible chars) never wraps —
// names, prices, dates, ids read as one line. Anything longer is prose
// and wraps, floored by .md-table's min-width so it can't be crushed.
const TABLE_SHORT_COL = 28;

// Visible length of a cell: link targets and emphasis/code markers
// don't take space on screen.
function cellLen(raw: string): number {
	return raw.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`~]/g, "").length;
}

// Which columns are short, decided from content (header included) —
// never from position, so a prose-first or prose-last table behaves the
// same. Ragged rows count toward the columns they have.
export function shortColumns(head: string[] | null, rows: string[][]): boolean[] {
	const all = head === null ? rows : [head, ...rows];
	const width = Math.max(0, ...all.map((r) => r.length));
	return Array.from({ length: width }, (_, c) =>
		all.every((r) => cellLen(r[c] ?? "") <= TABLE_SHORT_COL),
	);
}

// The one table renderer — pipe tables and box-drawn tables both land
// here. The wrapper owns horizontal overflow: an unbreakable cell (a
// sha256 in code) scrolls the table, never blows the transcript column
// past its width.
function MdTable({
	head,
	rows,
	onFileLink,
	chips,
	chipLabels,
}: {
	head: string[] | null;
	rows: string[][];
	onFileLink?: ((path: string) => void) | undefined;
	chips?: readonly ReactNode[] | undefined;
	chipLabels?: readonly string[] | undefined;
}) {
	const short = shortColumns(head, rows);
	const cls = (c: number) => (short[c] ? "md-nw" : undefined);
	return (
		<div className="md-tablewrap">
			<table className="md-table">
				{head !== null && (
					<thead>
						<tr>
							{head.map((h, c) => (
								<th key={c} className={cls(c)}>
									{inline(h, onFileLink, chips, chipLabels)}
								</th>
							))}
						</tr>
					</thead>
				)}
				<tbody>
					{rows.map((r, ri) => (
						<tr key={ri}>
							{r.map((cell, ci) => (
								<td key={ci} className={cls(ci)}>
									{inline(cell, onFileLink, chips, chipLabels)}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

// Box-drawing runs (U+2500–U+257F): a pasted ╔═╗ table, a file tree,
// a diagram — alignment-dependent art that collapses into noise in
// proportional type. A run that tabulates cleanly renders through the
// same .md-table path as pipe tables; anything else keeps its
// fixed-width shape inside a fence, scrollable and intact.
const BOX_ANY = /[\u2500-\u257F]/;
const BOX_RUN = /[\u2500-\u257F].*[\u2500-\u257F]/;
const BOX_HORIZ = /[─━═]/;
const BOX_VERT = /[│┃║]/;
// A pure stroke line is a drawn rule — a status-bar border or a pasted
// ─── divider — never a table part (those carry verticals and corners).
const BOX_HLINE = /^[\s─━═┄┅┈┉╌╍]+$/;

// A rule line holds only box chars and whitespace with at least one
// horizontal stroke — a table's border or row separator. Its column
// edges are the x-positions of the non-horizontal chars. A line that
// isn't a pure rule returns null.
function ruleEdges(line: string): number[] | null {
	if (!/^[\s\u2500-\u257F]+$/.test(line) || !BOX_HORIZ.test(line)) return null;
	const edges: number[] = [];
	for (let i = 0; i < line.length; i++) {
		// oxlint-disable-next-line typescript/no-non-null-assertion -- i < line.length bounds the index
		const ch = line[i]!;
		if (BOX_ANY.test(ch) && !BOX_HORIZ.test(ch)) edges.push(i);
	}
	return edges;
}

// null = the run isn't one clean grid (spanning cells, ragged edges,
// no rules at all) — the caller keeps it as fixed-width art instead.
function boxTable(run: string[]): { head: string[] | null; rows: string[][] } | null {
	const rules = run.map(ruleEdges);
	const edges = rules.find((e) => e !== null);
	if (edges === undefined || edges.length < 2) return null;
	if (
		!rules.every(
			(e) => e === null || (e.length === edges.length && e.every((v, i) => v === edges[i])),
		)
	)
		return null;
	// Every non-rule line is a body line: a vertical on every edge — a
	// gap is a spanning cell this doesn't pretend to parse. The right
	// border alone may fall past a line's trimmed end (an unbordered
	// last cell).
	const body = (l: string) =>
		BOX_VERT.test(l) &&
		edges.every((e, i) =>
			// oxlint-disable-next-line typescript/no-non-null-assertion -- e < l.length is checked in the same expression
			e < l.length && BOX_VERT.test(l[e]!)
				? true
				: i === edges.length - 1 && l.trimEnd().length <= e,
		);
	// Bands of body lines between rules; a band is one logical row and
	// its physical lines merge — a cell wrapped by the drawing rejoins.
	const bands: string[][] = [];
	let cur: string[] = [];
	for (let i = 0; i < run.length; i++) {
		if (rules[i] !== null) {
			if (cur.length > 0) {
				bands.push(cur);
				cur = [];
			}
			continue;
		}
		// oxlint-disable-next-line typescript/no-non-null-assertion -- i < run.length bounds the index
		const runLine = run[i]!;
		if (!body(runLine)) return null;
		cur.push(runLine);
	}
	if (cur.length > 0) bands.push(cur);
	const cellsOf = (l: string) =>
		edges.slice(0, -1).map((e, c) => l.slice(e + 1, edges[c + 1]).trim());
	const cols = (band: string[]) =>
		edges.slice(0, -1).map((e, c) =>
			band
				.map((l) => l.slice(e + 1, edges[c + 1]).trim())
				.filter((s) => s !== "")
				.join(" "),
		);
	// One band means no mid-rules: each physical line is its own row,
	// and a line with an empty first cell continues the row above —
	// the shape a wrapped cell takes without separators delimiting
	// rows.
	if (bands.length === 1) {
		const rows: string[][] = [];
		// oxlint-disable-next-line typescript/no-non-null-assertion -- bands.length === 1 bounds the index
		for (const l of bands[0]!) {
			const cell = cellsOf(l);
			const prev = rows[rows.length - 1];
			if (prev !== undefined && cell[0] === "")
				cell.forEach((s, ci) => {
					if (s !== "")
						prev[ci] = prev[ci] === undefined || prev[ci] === "" ? s : `${prev[ci]} ${s}`;
				});
			else rows.push(cell);
		}
		const kept = rows.filter((r) => r.some((c) => c !== ""));
		return kept.length === 0 ? null : { head: null, rows: kept };
	}
	// With mid-rules the first band is the header row.
	const headBand = bands[0];
	if (headBand === undefined) return null;
	const head = cols(headBand);
	const rows = bands
		.slice(1)
		.map(cols)
		.filter((r) => r.some((c) => c !== ""));
	return rows.length === 0 ? null : { head, rows };
}

interface ListItem {
	depth: number;
	ordered: boolean;
	start: number;
	checked: boolean | null;
	text: string;
}

export const NoteConversationContext = createContext<string | null>(null);

// A `note` info-string fence — the convention the system prompt names:
// its body is note-ready content the card offers to append somewhere
// real. `title="…"` prenames a new note; appending to an existing one
// keeps its title.
function NoteAppendCard({
	title,
	body,
	token,
	onOpenNote,
	unfinished,
	streaming,
	clipFences,
}: {
	title: string | null;
	body: string;
	token: string | null;
	onOpenNote?: ((id: string) => void) | undefined;
	// The fence never closed — the body may be a prefix. It only
	// withholds the append affordance while the message is still
	// streaming; once settled (or reloaded from history) this prefix
	// is all there is, so the affordance shows.
	unfinished?: boolean | undefined;
	// The message this card lives in is still arriving.
	streaming?: boolean | undefined;
	clipFences?: boolean | undefined;
}) {
	const [open, setOpen] = useState(false);
	const [notes, setNotes] = useState<AppNoteSummary[] | null>(null);
	// The wire's hit-the-bound bit — a capped list must say so, not
	// read as complete (same contract as the notes index).
	const [truncated, setTruncated] = useState(false);
	const [listFailed, setListFailed] = useState(false);
	const [query, setQuery] = useState("");
	const [status, setStatus] = useState<"idle" | "busy" | "done" | "error">("idle");
	const [done, setDone] = useState<{ id: string; title: string; created: boolean } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const searchSeq = useRef(0);
	const live = useLiveStoreOrNull();
	const conversation = useContext(NoteConversationContext);

	useEffect(() => {
		if (!open) return;
		const seq = ++searchSeq.current;
		const t = setTimeout(() => {
			void listNotes(token, { q: query }).then(
				(r) => {
					if (seq !== searchSeq.current) return;
					setNotes(r.notes);
					setTruncated(r.truncated);
					setListFailed(false);
				},
				() => {
					if (seq !== searchSeq.current) return;
					setNotes([]);
					setListFailed(true);
				},
			);
		}, 200);
		return () => clearTimeout(t);
	}, [open, query, token]);

	const append = (id: string) => {
		setStatus("busy");
		setError(null);
		void appendNote(token, id, body).then(
			(n) => {
				setStatus("done");
				setDone({ id: n.id, title: n.title, created: false });
				void live?.refresh("notes");
			},
			(err: unknown) => {
				setStatus("error");
				setError(err instanceof Error ? err.message : "append failed");
			},
		);
	};
	const create = () => {
		setStatus("busy");
		setError(null);
		void createNote(token, {
			title: title ?? "untitled",
			body,
			...(conversation !== null ? { conversation } : {}),
		}).then(
			(n) => {
				setStatus("done");
				setDone({ id: n.id, title: n.title, created: true });
				void live?.refresh("notes");
			},
			(err: unknown) => {
				setStatus("error");
				setError(err instanceof Error ? err.message : "create failed");
			},
		);
	};

	/* oxlint-disable typescript/no-non-null-assertion -- status "done" is only ever set together with setDone in the handlers above, so done is present when status is "done" */
	return (
		<div className="note-card">
			<div className="note-card-head">
				<span className="note-card-tag">note{title !== null ? ` — ${title}` : ""}</span>
			</div>
			<div className="note-card-body">
				<Markdown
					text={body}
					token={token}
					onOpenNote={onOpenNote}
					streaming={streaming}
					clipFences={clipFences}
				/>
			</div>
			{unfinished === true && streaming === true ? null : status === "done" ? (
				<p className="note-card-status">
					{done!.created ? "Created" : "Appended to"}{" "}
					<button type="button" className="link" onClick={() => onOpenNote?.(done!.id)}>
						{done!.title}
					</button>
					.
				</p>
			) : open ? (
				<div className="note-pick">
					<Command
						className="note-pick-command"
						query={query}
						onQueryChange={setQuery}
						filter={false}
						onAction={(value) => {
							if (value === "new") create();
							else append(value);
						}}
						onKeyDownCapture={(e) => {
							// The pickers' idiom, kept here: Enter on an empty
							// filter picks nothing — a bare Enter must not
							// append to the auto-highlighted top note. With a
							// query the command's own Enter runs the row.
							if (tagNameOf(e.target) !== "INPUT") return;
							if (e.key === "Enter" && query.trim() === "") {
								e.preventDefault();
								e.stopPropagation();
							}
						}}
					>
						<CommandInput placeholder="Search notes" aria-label="Search notes" autoFocus />
						{listFailed && <p className="error" role="alert">Couldn't list notes.</p>}
						<CommandList className="note-pick-list">
							{(notes ?? []).map((n) => (
								<CommandItem key={n.id} value={n.id} disabled={status === "busy"}>
									<button type="button">{n.title}</button>
								</CommandItem>
							))}
							<CommandItem value="new" disabled={status === "busy"}>
								<button type="button">
									{title === null ? "New note" : `New note “${title}”`}
								</button>
							</CommandItem>
						</CommandList>
						{truncated && notes !== null && notes.length > 0 && (
							<p className="empty" role="status">
								Showing the first {notes.length} matching notes — narrow the search to find the
								rest.
							</p>
						)}
					</Command>
				</div>
			) : (
				<button
					type="button"
					className="note-card-append"
					onClick={() => {
						setOpen(true);
						setError(null);
					}}
				>
					Append to note…
				</button>
			)}
			{status === "error" && <p className="error" role="alert">Couldn't write the note: {error}</p>}
		</div>
	);
	/* oxlint-enable typescript/no-non-null-assertion */
}

// What a `note` fence card needs from its host: the caller's auth, the
// navigation — threaded through every markdown-rendering container.
export interface MarkdownNoteContext {
	// An unfinished note fence cannot append until its stream settles.
	streaming?: boolean | undefined;
	token?: string | null | undefined;
	onOpenNote?: ((id: string) => void) | undefined;
}

export function Markdown({
	text,
	allowNoteCards = true,
	token,
	onOpenNote,
	streaming,
	clipFences,
	onFileLink,
	chips,
	chipLabels,
}: {
	text: string;
	allowNoteCards?: boolean;
	// Host opt-in: long fences clip to a preview with a show-all tail.
	clipFences?: boolean | undefined;
	// Host opt-in: relative-path [t](path) links become buttons that ask
	// the host to open the file (the document viewer); unset they stay
	// literal syntax.
	onFileLink?: ((path: string) => void) | undefined;
	chips?: readonly ReactNode[] | undefined;
	chipLabels?: readonly string[] | undefined;
} & MarkdownNoteContext) {
	const blocks: ReactNode[] = [];
	const lines = text.split("\n");
	let i = 0;
	let key = 0;
	let para: string[] = [];
	const flushPara = () => {
		if (para.length === 0) return;
		const body = para.join("\n").trim();
		para = [];
		if (body !== "") blocks.push(<p key={key++}>{inline(body, onFileLink, chips, chipLabels)}</p>);
	};

	while (i < lines.length) {
		// oxlint-disable-next-line typescript/no-non-null-assertion -- i < lines.length bounds the index
		const line = lines[i]!;

		// Fenced code — a run of 3+ backticks whose closer is at least
		// as long (so a ```note card can hold ``` blocks intact). An
		// unclosed fence runs to EOF.
		const fence = line.match(/^([ \t]*)(?:(`{3,})([^\n`]*)|(~{3,})(.*))$/);
		if (fence) {
			flushPara();
			const indent = matchGroup(fence, 1).length;
			const marker = fence[2] ?? matchGroup(fence, 4);
			const info = (fence[3] ?? fence[5] ?? "").trim();
			const indented = new RegExp(`^[ \\t]{0,${indent}}`);
			const codeLines: string[] = [];
			const closing = new RegExp(`^[ \\t]{0,${indent + 3}}${marker[0]}{${marker.length},}\\s*$`);
			i++;
			/* oxlint-disable typescript/no-non-null-assertion -- i < lines.length bounds the index in both tests */
			while (i < lines.length && !closing.test(lines[i]!)) {
				codeLines.push(lines[i]!.replace(indented, ""));
				i++;
			}
			/* oxlint-enable typescript/no-non-null-assertion */
			const closed = i < lines.length;
			if (closed) i++; // consume the closing fence
			const body = labelsIn(codeLines.join("\n"), chipLabels);
			// A `note` fence (the prompt's append convention) renders as a
			// card — content plus the append affordance, never code. An
			// unclosed fence mid-stream is a prefix: the card shows but
			// its affordance waits for the stream to settle.
			if (allowNoteCards && (info === "note" || info.startsWith("note "))) {
				const titled = /^note\s+title="([^"]*)"\s*$/.exec(info);
				const bare = info === "note";
				const named = titled?.[1]?.trim() ?? "";
				if (bare || titled !== null) {
					blocks.push(
						<NoteAppendCard
							key={key++}
							title={named === "" ? null : named}
							body={body}
							token={token ?? null}
							onOpenNote={onOpenNote}
							unfinished={!closed}
							streaming={streaming}
							clipFences={clipFences}
						/>,
					);
					continue;
				}
			}
			blocks.push(<CodeBlock key={key++} lang={info} code={body} clip={clipFences} />);
			continue;
		}

		// A machinery tag line ([delegation: …], [program: …]) opens an
		// event notice — machine speech, not transcript prose. Fenced at
		// a block start, it reads as the envelope it is; any prose that
		// follows in the same paragraph still renders as text.
		if (para.length === 0 && isMachineryText(line)) {
			blocks.push(<CodeBlock key={key++} lang="status" code={line.trim()} />);
			i++;
			continue;
		}

		const heading = line.match(/^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
		if (heading) {
			flushPara();
			const level = Math.min(matchGroup(heading, 1).length + 1, 6);
			const Tag = (["h2", "h3", "h4", "h5", "h6"] as const)[level - 2] ?? "h2";
			blocks.push(
				<Tag key={key++} className="md-h">
					{inline(matchGroup(heading, 2), onFileLink, chips, chipLabels)}
				</Tag>,
			);
			i++;
			continue;
		}

		if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
			flushPara();
			blocks.push(<hr key={key++} className="md-hr" />);
			i++;
			continue;
		}

		// Blockquote — consecutive `>` lines become their own markdown
		// block (a quote can hold a list or a heading).
		if (/^\s*>/.test(line)) {
			flushPara();
			const quote: string[] = [];
			/* oxlint-disable typescript/no-non-null-assertion -- i < lines.length bounds the index in both tests */
			while (i < lines.length && /^\s*>/.test(lines[i]!)) {
				quote.push(lines[i]!.replace(/^\s*>\s?/, ""));
				i++;
			}
			/* oxlint-enable typescript/no-non-null-assertion */
			const alert = ALERT_HEAD.exec(quote[0] ?? "");
			const alertName = alert === null ? null : matchGroup(alert, 1).toLowerCase();
			const kind: AlertKind | null =
				alertName !== null && isAlertKind(alertName) ? alertName : null;
			const body = kind === null ? quote : quote.slice(1);
			const head =
				kind === null ? null : (
					<div className="md-alert-title">
						{(() => {
							const { Icon, label } = ALERTS[kind];
							return (
								<>
									<Icon size={14} strokeWidth={1.75} aria-hidden />
									{label}
								</>
							);
						})()}
					</div>
				);
			blocks.push(
				<blockquote
					key={key++}
					className={kind === null ? "md-quote" : `md-quote md-alert md-alert-${kind}`}
				>
					{head}
					<Markdown
						text={body.join("\n")}
						allowNoteCards={allowNoteCards}
						token={token}
						onOpenNote={onOpenNote}
						streaming={streaming}
						clipFences={clipFences}
						onFileLink={onFileLink}
						chips={chips}
						chipLabels={chipLabels}
					/>
				</blockquote>,
			);
			continue;
		}

		// Box-drawing run — two box chars open it, any box char extends
		// it, and a lone stray stays prose. A run that tabulates cleanly
		// renders as a real table; anything else keeps its fixed-width
		// shape fenced, never proportional-font noise.
		if (BOX_RUN.test(line)) {
			// A drawn rule renders as a rule, not a paragraph of dash
			// glyphs — collapse the band (blank-line separated repeats
			// included, like a status bar's top+bottom borders) into one.
			if (BOX_HLINE.test(line)) {
				flushPara();
				i++;
				/* oxlint-disable typescript/no-non-null-assertion -- i < lines.length bounds the index in both tests */
				while (i < lines.length && (lines[i]!.trim() === "" || BOX_HLINE.test(lines[i]!))) {
					i++;
				}
				/* oxlint-enable typescript/no-non-null-assertion */
				blocks.push(<hr key={key++} className="md-hr" />);
				continue;
			}
			const run: string[] = [];
			let j = i;
			/* oxlint-disable typescript/no-non-null-assertion -- j < lines.length bounds the index in both tests */
			while (j < lines.length && BOX_ANY.test(lines[j]!)) {
				run.push(lines[j]!);
				j++;
			}
			/* oxlint-enable typescript/no-non-null-assertion */
			if (run.length >= 2) {
				flushPara();
				const t = boxTable(run);
				if (t === null)
					blocks.push(<CodeBlock key={key++} lang="" code={run.join("\n")} clip={clipFences} />);
				else
					blocks.push(
						<MdTable key={key++} head={t.head} rows={t.rows} onFileLink={onFileLink} chips={chips} chipLabels={chipLabels} />,
					);
				i = j;
				continue;
			}
		}

		const nextLine = lines[i + 1];
		if (line.includes("|") && nextLine !== undefined && TABLE_SEP.test(nextLine)) {
			flushPara();
			const header = splitRow(line);
			i += 2;
			const rows: string[][] = [];
			/* oxlint-disable typescript/no-non-null-assertion -- i < lines.length bounds the index in all three tests */
			while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") {
				rows.push(splitRow(lines[i]!));
				i++;
			}
			/* oxlint-enable typescript/no-non-null-assertion */
			blocks.push(
				<MdTable key={key++} head={header} rows={rows} onFileLink={onFileLink} chips={chips} chipLabels={chipLabels} />,
			);
			continue;
		}

		// List kind is per-item so a model mixing - and 1. still renders
		// sanely; depth is indent/2.
		if (ITEM.test(line)) {
			flushPara();
			const items: ListItem[] = [];
			/* oxlint-disable typescript/no-non-null-assertion -- i < lines.length bounds the index, and the while test just matched ITEM on that line */
			while (i < lines.length && ITEM.test(lines[i]!)) {
				const m = ITEM.exec(lines[i]!)!;
				items.push({
					depth: Math.floor(matchGroup(m, 1).length / 2),
					ordered: /^\d/.test(matchGroup(m, 2)),
					start: Number.parseInt(matchGroup(m, 2), 10),
					checked: m[3] === undefined ? null : m[3].toLowerCase() === "x",
					text: matchGroup(m, 4),
				});
				i++;
				let ahead = i;
				while (ahead < lines.length && lines[ahead]!.trim() === "") ahead++;
				const next = ahead > i ? ITEM.exec(lines[ahead] ?? "") : null;
				if (next !== null && (matchGroup(next, 1) !== "" || /^\d/.test(matchGroup(next, 2)) === items[0]!.ordered)) i = ahead;
			}
			/* oxlint-enable typescript/no-non-null-assertion */
			blocks.push(
				<ListTree key={key++} items={items} onFileLink={onFileLink} chips={chips} chipLabels={chipLabels} />,
			);
			continue;
		}

		if (line.trim() === "") {
			flushPara();
			i++;
			continue;
		}
		para.push(line);
		i++;
	}
	flushPara();
	return <>{blocks}</>;
}

function ListTree({
	items,
	onFileLink,
	chips,
	chipLabels,
}: {
	items: ListItem[];
	onFileLink?: ((path: string) => void) | undefined;
	chips?: readonly ReactNode[] | undefined;
	chipLabels?: readonly string[] | undefined;
}) {
	interface Node {
		item: ListItem;
		kids: Node[];
	}
	const roots: Node[] = [];
	// path: the parent chain — path[d] is the node nested items at
	// depth d+1 attach under.
	const path: Node[] = [];
	for (const item of items) {
		const node: Node = { item, kids: [] };
		const depth = Math.min(item.depth, path.length);
		if (depth === 0) roots.push(node);
		// oxlint-disable-next-line typescript/no-non-null-assertion -- depth is clamped to path.length above, so depth - 1 is in bounds here
		else path[depth - 1]!.kids.push(node);
		path.length = depth;
		path[depth] = node;
	}
	const render = (nodes: Node[]): ReactNode => {
		const ordered = nodes[0]?.item.ordered === true;
		const inner = nodes.map((n, i) => (
			<li key={i} className={n.item.checked !== null ? "md-task" : undefined}>
				{n.item.checked !== null && (
					<span className="md-check" aria-hidden>
						{n.item.checked ? "☑" : "☐"}
					</span>
				)}
				{inline(n.item.text, onFileLink, chips, chipLabels)}
				{n.kids.length > 0 && render(n.kids)}
			</li>
		));
		const start = nodes[0]?.item.start ?? 1;
		return ordered ? (
			<ol className="md-list" start={start === 1 ? undefined : start}>{inner}</ol>
		) : (
			<ul className="md-list">{inner}</ul>
		);
	};
	return <>{render(roots)}</>;
}
