// State viewer: views over prod state — skills
// (installed + proposed) and workspace files (identity + attachments).
// Everything here renders what the server already validated; the
// containment wall lives in src/stateview.ts. Proposed skills are the
// one mutable row: install/discard ride the same skills/decide
// mechanics as the Telegram ✅/🚫 row.
import { useCallback, useEffect, useRef, useState } from "react";
import { cssVars } from "./cssVars.ts";
import type {
	AttachmentsResponse,
	IdentityResponse,
	OperatorAttachmentItem,
	OperatorSkillItem,
	ProposedSkillItem,
	SkillDiff,
	SkillsResponse,
} from "../../src/http/operator-wire.ts";
import {
	decideSkill,
	fetchAttachment,
	getIdentity,
	getSkillFile,
	listAttachments,
	listSkills,
} from "./api.ts";
import { AudioCard } from "./AudioCard.tsx";
import { DiffView } from "./DiffView.tsx";
import { downloadBlob, downloadInApp } from "./download.ts";
import { openPhoto } from "./photoViewer.tsx";
import { shownName, trackTitle } from "./player.tsx";
import { bytes, describe, KV, LoadFailed, ts, useLoad, useReturnTo } from "./opsShared.tsx";

function OpsError({ err, onRetry }: { err: string; onRetry: () => void }) {
	return (
		<div className="ops">
			<LoadFailed what="files" reason={err} onRetry={onRetry} />
		</div>
	);
}

function OpsLoading() {
	return (
		<div className="ops">
			<p className="empty">Loading…</p>
		</div>
	);
}

function attachmentKind(name: string): "image" | "audio" | "video" | "other" {
	const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
	if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) return "image";
	if (shownName(name) === `voice-note.${ext}`) return "audio";
	if (["ogg", "oga", "opus", "mp3", "wav", "m4a"].includes(ext)) return "audio";
	if (["mp4", "webm"].includes(ext)) return "video";
	return "other";
}

type FileKind = ReturnType<typeof attachmentKind>;

const KIND_LABEL: Record<FileKind, string> = {
	image: "image",
	audio: "audio",
	video: "video",
	other: "file",
};

// The detail view for one attachment. Media previews fetch when the view
// opens (opening is the click); anything else waits for "fetch file".
function AttachmentDetail({ file, token }: { file: OperatorAttachmentItem; token: string | null }) {
	const [url, setUrl] = useState<string | null>(null);
	const [blob, setBlob] = useState<Blob | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	// The blob URL is owned by refs, not by render state: a response
	// landing after unmount must never mint one, and unmount revokes
	// whatever was minted whether or not it ever rendered. seq gates
	// late answers; fetching blocks a second click synchronously —
	// url state lags a frame and would orphan the older fetch's URL.
	const urlRef = useRef<string | null>(null);
	const blobRef = useRef<Blob | null>(null);
	const live = useRef(false);
	const seq = useRef(0);
	const fetching = useRef(false);
	const kind = attachmentKind(file.name);

	const open = useCallback(() => {
		if (fetching.current || urlRef.current !== null) return;
		fetching.current = true;
		setBusy(true);
		setErr(null);
		const id = ++seq.current;
		fetchAttachment(token, file.name).then(
			(b) => {
				fetching.current = false;
				if (!live.current || seq.current !== id) return;
				const u = URL.createObjectURL(b);
				urlRef.current = u;
				blobRef.current = b;
				setBusy(false);
				setBlob(b);
				setUrl(u);
			},
			(e: unknown) => {
				fetching.current = false;
				if (!live.current || seq.current !== id) return;
				setBusy(false);
				setErr(describe(e));
			},
		);
	}, [token, file.name]);

	useEffect(() => {
		live.current = true;
		if (kind !== "other") open();
		return () => {
			live.current = false;
			seq.current += 1;
			fetching.current = false;
			if (urlRef.current !== null) {
				URL.revokeObjectURL(urlRef.current);
				urlRef.current = null;
			}
		};
	}, [kind, open]);

	return (
		<div className="file-detail">
			<h2 className="ops-h2 mono">{shownName(file.name)}</h2>
			<div className="file-meta">
				<KV k="size" v={bytes(file.sizeBytes)} mono />
				<KV k="saved" v={ts(file.updatedAt)} />
			</div>
			{url === null && kind === "other" && (
				<button type="button" className="pill" onClick={open} disabled={busy}>
					Fetch file
				</button>
			)}
			{busy && <p className="empty">Loading…</p>}
			{err !== null && (
				<>
					<p className="error" role="alert">{err}</p>
					<button type="button" className="pill" onClick={open}>
						Retry
					</button>
				</>
			)}
			{url !== null && kind === "image" && (
				<button
					type="button"
					className="attach-photo"
					aria-label={`View ${shownName(file.name)}`}
					onClick={(event) => openPhoto({ name: shownName(file.name), src: url }, event.currentTarget)}
				>
					<img className="attach-preview" src={url} alt={shownName(file.name)} />
				</button>
			)}
			{url !== null && kind === "audio" && blob !== null && (
				<AudioCard
					trackKey={`file:${file.name}`}
					title={trackTitle(file.name)}
					blob={blob}
					onDownload={() => downloadBlob(shownName(file.name), blob)}
				/>
			)}
			{url !== null && kind === "video" && <video className="attach-preview" src={url} controls />}
			{url !== null && (
				<a
					className="attach-download"
					href={url}
					download={shownName(file.name)}
					onClick={(event) => {
						const blob = blobRef.current;
						if (blob !== null && downloadInApp(shownName(file.name), () => Promise.resolve(blob))) event.preventDefault();
					}}
				>
					{kind === "other" ? "Download" : "Open raw"}
				</a>
			)}
		</div>
	);
}

// An identity file reads as one page of wrapped text: no inner scroller,
// the page scrolls (design/app.md → Non-chat page layout).
function IdentityDetail({ file }: { file: IdentityResponse["files"][number] }) {
	return (
		<div className="file-detail">
			<h2 className="ops-h2 mono">{file.name}</h2>
			{file.content === null ? (
				<p className="empty">Not created yet.</p>
			) : (
				<>
					<div className="file-meta">
						<KV k="size" v={bytes(new TextEncoder().encode(file.content).length)} mono />
					</div>
					<pre className="file-text">{file.content}</pre>
				</>
			)}
		</div>
	);
}

const IDENTITY_COLS = cssVars({ "--dt-cols": "minmax(10rem, 2fr) 7rem 7rem" });
const ATTACH_COLS = cssVars({ "--dt-cols": "minmax(10rem, 3fr) 6rem 10rem 5.5rem" });
// Past this many attachments the list is worth filtering.
const FILTER_FROM = 8;

type Opened = { kind: "identity" | "attachment"; name: string } | null;

export function FilesView({ token }: { token: string | null }) {
	const identity = useLoad(() => getIdentity(token));
	const attachments = useLoad(() => listAttachments(token));
	const [opened, setOpened] = useState<Opened>(null);
	const [returnTo, setReturnTo] = useReturnTo(opened);
	const [q, setQ] = useState("");
	const page = useRef<HTMLDivElement>(null);
	// Opening replaces the list in the same pane; start at the top of it.
	useEffect(() => {
		if (page.current !== null) page.current.scrollTop = 0;
	}, [opened]);
	const loadError = identity.err ?? attachments.err;
	if (loadError !== null)
		return <OpsError err={loadError} onRetry={() => {
			identity.reload();
			attachments.reload();
		}} />;
	if (identity.data === null || attachments.data === null) return <OpsLoading />;
	const id: IdentityResponse = identity.data;
	const att: AttachmentsResponse = attachments.data;

	const idFile = opened?.kind === "identity" ? id.files.find((f) => f.name === opened.name) : null;
	const attFile =
		opened?.kind === "attachment" ? att.files.find((f) => f.name === opened.name) : null;
	if (idFile != null || attFile != null) {
		return (
			<div className="ops" ref={page}>
				<div className="ops-back">
					<button type="button" className="ghost" autoFocus onClick={() => {
						setReturnTo(opened);
						setOpened(null);
					}}>
						‹ Files
					</button>
				</div>
				{idFile != null && <IdentityDetail file={idFile} />}
				{attFile != null && <AttachmentDetail file={attFile} token={token} />}
			</div>
		);
	}

	const needle = q.trim().toLowerCase();
	const shown = att.files
		.filter((f) => needle === "" || shownName(f.name).toLowerCase().includes(needle))
		.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
	return (
		<div className="ops" ref={page}>
			<h2 className="ops-h2">Identity</h2>
			<div className="dtable files-table" style={IDENTITY_COLS}>
				<div className="dt-head" aria-hidden="true">
					<span>File</span>
					<span>Size</span>
					<span>Status</span>
				</div>
				{id.files.map((f) => (
					<button
						type="button"
						className="dt-row"
						key={f.name}
						autoFocus={returnTo?.kind === "identity" && returnTo.name === f.name}
						onClick={() => setOpened({ kind: "identity", name: f.name })}
					>
						<span className="dt-cell dt-main dt-mono">{f.name}</span>
						<span className="dt-cell" data-label="Size">
							{f.content === null ? "—" : bytes(new TextEncoder().encode(f.content).length)}
						</span>
						<span className="dt-cell dt-status">
							<span className="pill">{f.content === null ? "not created" : "created"}</span>
						</span>
					</button>
				))}
			</div>
			<h2 className="ops-h2">Attachments ({att.files.length})</h2>
			{att.files.length === 0 ? (
				<p className="empty">None saved.</p>
			) : (
				<>
					{att.files.length > FILTER_FROM && (
						<input
							className="rail-search ops-search file-filter"
							type="search"
							placeholder="filter by file name"
							value={q}
							onChange={(e) => setQ(e.target.value)}
							autoComplete="off"
							spellCheck={false}
							autoCapitalize="off"
							aria-label="filter attachments"
						/>
					)}
					{shown.length === 0 ? (
						<p className="empty">No attachment matches.</p>
					) : (
						<div className="dtable files-table" style={ATTACH_COLS}>
							<div className="dt-head" aria-hidden="true">
								<span>Name</span>
								<span>Size</span>
								<span>Saved</span>
								<span>Type</span>
							</div>
							{shown.map((f) => (
								<button
									type="button"
									className="dt-row"
									key={f.name}
									autoFocus={returnTo?.kind === "attachment" && returnTo.name === f.name}
									onClick={() => setOpened({ kind: "attachment", name: f.name })}
								>
									<span className="dt-cell dt-main dt-mono">{shownName(f.name)}</span>
									<span className="dt-cell" data-label="Size">
										{bytes(f.sizeBytes)}
									</span>
									<span className="dt-cell" data-label="Saved">
										{ts(f.updatedAt)}
									</span>
									<span className="dt-cell dt-status">
										<span className="pill">{KIND_LABEL[attachmentKind(f.name)]}</span>
									</span>
								</button>
							))}
						</div>
					)}
				</>
			)}
		</div>
	);
}
