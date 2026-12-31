// The document viewer — one modal for every "open this file" surface in
// the app. Two doc kinds ride the same modal: a live workspace read
// (click a path chip — shows the file as it is now, mutable like the
// read_file tool) and an immutable published artifact (snapshot bytes in
// the attachment store). Rendering is by kind: markdown through the
// shared renderer (relative links navigate inside the modal, back
// button walks the stack), images/audio/video over object URLs, plain
// text for the rest of the text kinds, and a download affordance for
// pdf (Chromium refuses its built-in viewer inside sandboxed frames)
// and for binaries.
// All fetching goes through the conversation-scoped reader route —
// containment, caps and refusals live server-side.

import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { beforeFirst } from "../../src/before-first.ts";
import { FRAME_PATH } from "../../src/frame-policy.ts";
import type { ReactNode } from 'react';
import type { Artifact } from "../../src/agent/tools/artifact-schema.ts";
import { fetchAttachment as fetchAttachmentBlob, fetchConversationFile } from "./api.ts";
import { AudioCard } from "./AudioCard.tsx";
import { fetchAttachment } from "./chat/attachmentUrl.ts";
import { isInlineImage } from "./chat/inlineImage.ts";
import { downloadBlob, downloadInApp } from "./download.ts";
import { openPhoto } from "./photoViewer.tsx";
import { PlayerBar, playTrack, speechTrackLoad, stopPlayer, trackTitle, usePlayerStatus } from "./player.tsx";
import { Markdown } from "./markdown.tsx";
import { bytes, takeFocus } from "./opsShared.tsx";
import { SandboxFrame, srcdoc } from "./ui/HtmlFrame.tsx";
import { useCopy } from "./useCopy.ts";
import { Sheet, SheetTitle } from "./Sheet.tsx";

export type DocAttachment = { path: string; name: string; mediaType: string };

export type DocRef =
	| { kind: "file"; path: string }
	| { kind: "artifact"; artifact: Artifact }
	| ({ kind: "attachment" } & DocAttachment);

export interface DocViewer {
	openFile(path: string): void;
	openArtifact(artifact: Artifact): void;
	openAttachment(attachment: DocAttachment): void;
}

const DocViewerContext = createContext<DocViewer | null>(null);

export function useDocViewer(): DocViewer | null {
	return useContext(DocViewerContext);
}

/** The published-artifact card transcript parts render — a button that
 *  opens the doc in the viewer. Inert without a provider (tests,
 *  detached renders). */
export function ArtifactCard({ artifact }: { artifact: Artifact }) {
	const viewer = useDocViewer();
	return (
		<button
			type="button"
			className="doccard"
			onClick={() => viewer?.openArtifact(artifact)}
			disabled={viewer === null}
			title={artifact.name}
		>
			<span className="doccard-glyph" aria-hidden>
				<svg
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.75"
					strokeLinecap="round"
					strokeLinejoin="round"
					width="14"
					height="14"
				>
					<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
					<polyline points="14 2 14 8 20 8" />
				</svg>
			</span>
			<span className="doccard-body">
				<span className="doccard-title">{artifact.title ?? artifact.name}</span>
				<span className="doccard-meta">
					{artifact.title !== undefined && artifact.title !== artifact.name
						? `${artifact.name} · `
						: ""}
					{artifact.mediaType.split(";")[0]} · {bytes(artifact.size)}
				</span>
			</span>
		</button>
	);
}

/** Narrow a tool part's output to an artifact, re-exported so ChatView
 *  doesn't reach into the wire schema itself. */
export { artifactOf } from "../../src/agent/tools/artifact-schema.ts";

export function DocViewerProvider({
	token,
	conversationId,
	children,
}: {
	token: string | null;
	conversationId: string;
	children: ReactNode;
}) {
	const [stack, setStack] = useState<DocRef[]>([]);
	const value = useMemo<DocViewer>(
		() => ({
			openFile: (path) => setStack([{ kind: "file", path }]),
			openArtifact: (artifact) => setStack([{ kind: "artifact", artifact }]),
			openAttachment: (attachment) => setStack([{ kind: "attachment", ...attachment }]),
		}),
		[],
	);
	const fetchDoc = useMemo(
		() => (ref: DocRef) =>
			ref.kind === "file"
				? fetchConversationFile(token, conversationId, ref.path)
				: ref.kind === "attachment"
					? fetchAttachment(token, ref.path)
					: fetchAttachmentBlob(token, basenameOf(ref.artifact.path)),
		[token, conversationId],
	);
	const top = stack.at(-1);
	return (
		<DocViewerContext.Provider value={value}>
			{children}
			{top !== undefined && (
				<DocModal
					stack={stack}
					top={top}
					token={token}
					conversationId={conversationId}
					fetchDoc={fetchDoc}
					onClose={() => setStack([])}
					onBack={() => setStack((s) => s.slice(0, -1))}
					onNavigate={(path) =>
						setStack((s) => {
							// oxlint-disable-next-line typescript/no-non-null-assertion -- DocModal links only exist while the stack is non-empty (top !== undefined at render)
							const current = s.at(-1)!;
							return [
								...s,
								{ kind: "file" as const, path: resolveRelative(baseOf(current) ?? "", path) },
							];
						})
					}
				/>
			)}
		</DocViewerContext.Provider>
	);
}

function basenameOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? path : path.slice(i + 1);
}

function dirnameOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

// Where a relative link inside this doc resolves: live files against
// their own directory, workspace-sourced artifacts against the source's
// directory. Sandbox-sourced docs have no fetchable base — their links
// stay literal (no baseOf, no onFileLink).
function baseOf(ref: DocRef): string | null {
	if (ref.kind === "file") return dirnameOf(ref.path);
	if (ref.kind === "artifact" && ref.artifact.source.target === "workspace")
		return dirnameOf(ref.artifact.source.path);
	return null;
}

// Resolve a decoded destination against this doc's directory. A ".."
// that climbs past the workspace still resolves — as a literal ".." —
// so the server's containment check sees the escape and refuses it;
// dropping the excess would silently re-anchor the link onto a
// different in-workspace file instead of showing the refusal.
// Absolute destinations ride through untouched for the same reason.
function resolveRelative(base: string, rel: string): string {
	if (rel.startsWith("/")) return rel;
	const parts = base === "" ? [] : base.split("/");
	for (const seg of rel.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
			else parts.push("..");
		} else parts.push(seg);
	}
	return parts.join("/");
}

const escText = (s: string) =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => escText(s).replace(/"/g, "&quot;");

const tabUrls = new WeakMap<Blob, string>();

export function tabPage(title: string, doc: string, origin: string): string {
	const src = new URL(FRAME_PATH, origin).href;
	const embedded = JSON.stringify(doc)
		.replace(/</g, "\\u003c")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
	return `<!doctype html><meta charset="utf-8"><title>${escText(title)}</title><style>html,body{margin:0;height:100%;background:#fff}iframe{display:block;border:0;width:100%;height:100%}</style><iframe sandbox="allow-scripts" src="${escAttr(src)}"></iframe><script>addEventListener("message",function(e){var f=document.querySelector("iframe");if(!f||e.source!==f.contentWindow)return;if(e.data&&e.data.goblinFrame==="ready")f.contentWindow.postMessage({goblinDocument:${embedded}},"*")})</script>`;
}

type DocRender = "markdown" | "html" | "image" | "audio" | "video" | "pdf" | "text" | "download";

// Extensions the mime sniff won't know but a reader should show as text.
const TEXT_EXTS = new Set([
	"txt",
	"md",
	"markdown",
	"html",
	"htm",
	"css",
	"csv",
	"json",
	"jsonl",
	"xml",
	"yaml",
	"yml",
	"toml",
	"ini",
	"log",
	"sh",
	"bash",
	"zsh",
	"py",
	"js",
	"jsx",
	"ts",
	"tsx",
	"go",
	"rs",
	"c",
	"cc",
	"cpp",
	"h",
	"hpp",
	"java",
	"kt",
	"rb",
	"php",
	"sql",
	"lua",
	"zig",
]);

function extOf(name: string): string {
	const i = name.lastIndexOf(".");
	return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

function renderKind(mediaType: string, name: string): DocRender {
	const mediaHead = beforeFirst(mediaType, ";");
	const t = mediaHead.trim().toLowerCase();
	const ext = extOf(name);
	if (t === "text/markdown" || ext === "md" || ext === "markdown") return "markdown";
	if (t === "text/html" || ext === "html" || ext === "htm") return "html";
	if (t === "application/pdf" || ext === "pdf") return "pdf";
	if (isInlineImage(t)) return "image";
	if (t.startsWith("audio/")) return "audio";
	if (t.startsWith("video/")) return "video";
	if (t.startsWith("text/") || t === "application/json" || TEXT_EXTS.has(ext)) return "text";
	return "download";
}

export function opensInReader(mediaType: string, name: string): boolean {
	const kind = renderKind(mediaType, name);
	return kind === "markdown" || kind === "html" || kind === "text" || kind === "video";
}

// Text decode is bounded — a 30 MiB log should download, not freeze the
// tab. Markdown and html decode those same bytes and then parse them on
// top, so the cap demotes every decoded kind, not just plain text.
const TEXT_DECODE_MAX = 4 * 1024 * 1024;

type DocReady = {
	blob: Blob;
	text: string | null;
	tab: Blob | null;
	render: DocRender;
	name: string;
};

function DocModal({
	stack,
	top,
	token,
	conversationId,
	fetchDoc,
	onClose,
	onBack,
	onNavigate,
}: {
	stack: DocRef[];
	fetchDoc: (ref: DocRef) => Promise<Response | Blob>;
	token: string | null;
	conversationId: string;
	onClose: () => void;
	onBack: () => void;
	onNavigate: (path: string) => void;
	top: DocRef;
}) {
	const title =
		top.kind === "file"
			? basenameOf(top.path)
			: top.kind === "artifact"
				? (top.artifact.title ?? top.artifact.name)
				: top.name;
	const base = baseOf(top);
	const [ready, setReady] = useState<DocReady | null>(null);
	// The decoded text of the doc on top, or null while loading and for
	// kinds with no text to copy (media, pdf, download, the decode cap).
	// Html copies its source, not the rendered page.
	const text = ready?.text ?? null;
	const tab = ready?.tab ?? null;
	const [expanded, setExpanded] = useState(false);
	const docPath = top.kind === "file" ? top.path : top.kind === "artifact" ? top.artifact.path : top.path;
	const docKey = `${top.kind}:${docPath}`;
	const soundId = top.kind === "file" ? `workspace:${conversationId}:${top.path}` : `file:${basenameOf(docPath)}`;
	const listenKey = `doc:${soundId}`;
	const listenStatus = usePlayerStatus(listenKey);
	const listening = listenStatus === "playing" || listenStatus === "paused";
	const listenable =
		ready !== null &&
		ready.text !== null &&
		ready.text.trim() !== "" &&
		(ready.render === "markdown" || (ready.render === "text" && extOf(ready.name) === "txt"));
	const downloadable = ready !== null && ready.render !== "pdf" && ready.render !== "download";
	const openTab = () => {
		if (tab === null) return;
		let url = tabUrls.get(tab);
		if (url === undefined) {
			url = URL.createObjectURL(tab);
			tabUrls.set(tab, url);
		}
		window.open(url, "_blank", "noopener");
	};
	return (
		<Sheet onClose={onClose} className={expanded ? "doc doc-full" : "doc"}>
			<header className="msheet-head doc-head">
				{stack.length > 1 && (
					<button type="button" className="doc-back" aria-label="Back" onClick={onBack}>
						←
					</button>
				)}
				<SheetTitle>{title}</SheetTitle>
				{listenable && (
					<button
						type="button"
						className="doc-listen"
						aria-label={listening ? "Stop listening" : "Listen"}
						disabled={listenStatus === "loading"}
						onClick={() => {
							if (listening) stopPlayer();
							else if (listenStatus === "idle" && ready !== null && ready.text !== null)
								void playTrack({
									key: listenKey,
									title,
									load: speechTrackLoad(token, ready.text, ready.render === "markdown" ? "markdown" : "text"),
								});
						}}
					>
						{listenStatus === "loading" ? "Loading…" : listening ? "■ Stop" : "▶ Listen"}
					</button>
				)}
				{downloadable && (
					<button
						type="button"
						className="doc-save"
						aria-label="Download"
						onClick={() => {
							if (ready !== null) downloadBlob(ready.name, ready.blob);
						}}
					>
						Download
					</button>
				)}
				<button
					type="button"
					className="doc-expand"
					aria-label={expanded ? "Restore size" : "Expand"}
					aria-pressed={expanded}
					onClick={() => setExpanded((e) => !e)}
				>
					{expanded ? "⤡" : "⤢"}
				</button>
				{tab !== null && !(window.Capacitor !== undefined && tab.type.startsWith("image/")) && (
					<button
						type="button"
						className="doc-tab"
						aria-label="Open in new tab"
						title="Open in new tab"
						onClick={openTab}
					>
						↗
					</button>
				)}
				{text !== null && <DocCopy key={docKey} text={text} />}
				<button type="button" aria-label="Close" onClick={onClose}>
					×
				</button>
			</header>
			<PlayerBar />
			<div
				className="doc-body"
				key={docKey}
				tabIndex={-1}
				ref={takeFocus}
			>
				<DocBody
					doc={top}
					title={title}
					soundId={soundId}
					fetchDoc={fetchDoc}
					onFileLink={base === null ? undefined : onNavigate}
					onReady={setReady}
				/>
			</div>
		</Sheet>
	);
}

function DocCopy({ text }: { text: string }) {
	const { copied, failed, copy } = useCopy();
	return (
		<button
			type="button"
			className="doc-copy"
			aria-label={failed ? "Copy failed" : copied ? "Copied" : "Copy"}
			aria-live="polite"
			onClick={() => copy(text)}
		>
			{copied ? "✓" : failed ? "Copy failed" : "Copy"}
		</button>
	);
}

type BodyState =
	| { phase: "loading" }
	| { phase: "error"; error: string }
	| { phase: "ready"; blob: Blob; url: string | null; text: string | null; render: DocRender };

function DocBody({
	doc,
	title,
	soundId,
	fetchDoc,
	onFileLink,
	onReady,
}: {
	doc: DocRef;
	title: string;
	soundId: string;
	fetchDoc: (ref: DocRef) => Promise<Response | Blob>;
	onFileLink: ((path: string) => void) | undefined;
	onReady: (ready: DocReady | null) => void;
}) {
	const [state, setState] = useState<BodyState>({ phase: "loading" });
	const name =
		doc.kind === "file" ? basenameOf(doc.path) : doc.kind === "artifact" ? doc.artifact.name : doc.name;
	const declaredType =
		doc.kind === "artifact" ? doc.artifact.mediaType : doc.kind === "attachment" ? doc.mediaType : null;

	useEffect(() => {
		let live = true;
		let objectUrl: string | null = null;
		setState({ phase: "loading" });
		onReady(null);
		fetchDoc(doc)
			.then(async (res) => {
				const blob = res instanceof Blob ? res : await res.blob();
				if (!live) return;
				const headerType = res instanceof Blob ? "" : (res.headers.get("content-type") ?? "");
				const headType = beforeFirst(headerType, ";");
				const mediaType = declaredType ?? (res instanceof Blob ? "" : headType);
				let render = renderKind(mediaType || blob.type, name);
				if (
					(render === "markdown" || render === "html" || render === "text") &&
					blob.size > TEXT_DECODE_MAX
				)
					render = "download";
				let text: string | null = null;
				let url: string | null = null;
				if (render === "markdown" || render === "html" || render === "text") {
					text = await blob.text();
					if (!live) return;
				} else if (render !== "download" && render !== "pdf" && render !== "audio") {
					// Pdf needs no URL — it renders as a download, with the
					// blob handed to the link component unmolested.
					url = URL.createObjectURL(blob);
					objectUrl = url;
				}
				let tab: Blob | null = null;
				if (render === "html")
					tab = new Blob([tabPage(title, srcdoc(text ?? ""), window.location.origin)], { type: "text/html" });
				else if (render === "image" || render === "audio" || render === "video") {
					const blobType = beforeFirst(mediaType || blob.type, ";");
					tab = new Blob([blob], { type: blobType.trim().toLowerCase() });
				}
				setState({ phase: "ready", blob, url, text, render });
				onReady({ blob, text, tab, render, name });
			})
			.catch((err: unknown) => {
				if (!live) return;
				setState({
					phase: "error",
					error: err instanceof Error ? err.message : String(err),
				});
			});
		return () => {
			live = false;
			if (objectUrl !== null) URL.revokeObjectURL(objectUrl);
		};
	}, [doc, fetchDoc, name, declaredType, onReady, title]);

	if (state.phase === "loading") return <div className="doc-note">loading…</div>;
	if (state.phase === "error") return <div className="doc-err" role="alert">{state.error}</div>;
	const { blob, url, text, render } = state;
	switch (render) {
		case "markdown":
			return (
				<div className="doc-md">
					<Markdown text={text ?? ""} onFileLink={onFileLink} />
				</div>
			);
		case "html":
			return (
				<SandboxFrame
					className="doc-frame"
					title={name}
					doc={srcdoc(text ?? "")}
				/>
			);
		case "image":
			return (
				<button
					type="button"
					className="doc-photo"
					aria-label={`View ${name}`}
					onClick={(event) => openPhoto({ name, src: () => Promise.resolve(blob) }, event.currentTarget)}
				>
					<img className="doc-media" src={url ?? undefined} alt={name} />
				</button>
			);
		case "audio":
			return (
				<div className="doc-audio">
					<AudioCard
						trackKey={soundId}
						title={trackTitle(name)}
						blob={blob}
						onDownload={() => downloadBlob(name, blob)}
					/>
				</div>
			);
		case "video":
			return <video className="doc-media" controls src={url ?? undefined} />;
		case "pdf":
			// Chromium blocks its built-in PDF viewer inside an iframe with
			// sandbox="" — rendering here shows "blocked by Chromium" and
			// the frame is not negotiable for the same reason every other
			// frame in the app is sandboxed. The review's sanctioned
			// fallback: the download affordance, same as binaries.
			return (
				<div className="doc-note">
					<p>
						{name} — {bytes(blob.size)} · PDFs can't render inside the sandboxed viewer
					</p>
					<DownloadLink blob={blob} name={name} />
				</div>
			);
		case "text":
			return <pre className="doc-text">{text}</pre>;
		case "download":
			return (
				<div className="doc-note">
					<p>
						{name} — {bytes(blob.size)}
					</p>
					<DownloadLink blob={blob} name={name} />
				</div>
			);
	}
}

function DownloadLink({ blob, name }: { blob: Blob; name: string }) {
	const url = useMemo(() => URL.createObjectURL(blob), [blob]);
	useEffect(() => () => URL.revokeObjectURL(url), [url]);
	return (
		<a
			className="doc-download"
			href={url}
			download={name}
			onClick={(event) => {
				if (downloadInApp(name, () => Promise.resolve(blob))) event.preventDefault();
			}}
		>
			download {name}
		</a>
	);
}
