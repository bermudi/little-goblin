// The Skills page (design/app.md → Non-chat page layout, #176): proposals
// first, each with its evidence open; installed skills as a table that says
// what each one does. Opening a skill replaces the list with its detail.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cssVars } from "./cssVars.ts";
import type {
	OperatorSkillItem,
	ProposedSkillItem,
	SkillDiff,
	SkillsResponse,
	SkillUsageRow,
} from "../../src/http/operator-wire.ts";
import { decideSkill, getSkillFile } from "./api.ts";
import { DiffView } from "./DiffView.tsx";
import { bytes, describe, KV, LoadFailed, ts, useReturnTo } from "./opsShared.tsx";
import { useLive, useLiveStore } from "./useLive.tsx";

function plural(n: number, one: string): string {
	return `${n} ${one}${n === 1 ? "" : "s"}`;
}

/** The file the operator reads in a skill: SKILL.md, else the first file. */
function firstFile(skill: OperatorSkillItem): string | null {
	return skill.files[0] ?? null;
}

type Origin = "skills" | "proposed";

/** One readable file of a skill. Only the newest request may answer — a
 *  late reply for an earlier pick, another skill or another token is
 *  dropped. Cleanup only bumps the counter; the clears belong to the setup
 *  that runs when identity changes. */
function useSkillFile(
	token: string | null,
	origin: Origin,
	skill: OperatorSkillItem,
	autoOpen: boolean,
	fingerprint: string | null = null,
) {
	const [file, setFile] = useState<string | null>(null);
	const [content, setContent] = useState<string | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const requestId = useRef(0);

	const open = useCallback(
		(path: string) => {
			const id = ++requestId.current;
			setFile(path);
			setContent(null);
			setErr(null);
			getSkillFile(token, origin, skill.name, path).then(
				(d) => {
					if (requestId.current === id) setContent(d.content);
				},
				(e: unknown) => {
					if (requestId.current === id) setErr(describe(e));
				},
			);
		},
		[token, origin, skill.name],
	);

	// The first file opens by itself where there is nothing else to read: a
	// new proposal (no diff) and an installed skill's detail.
	const first = autoOpen ? firstFile(skill) : null;
	useEffect(() => {
		setFile(null);
		setContent(null);
		setErr(null);
		if (first !== null) open(first);
		return () => {
			requestId.current += 1;
		};
	}, [open, first, fingerprint]);

	return { file, content, err, open };
}

function FileList({
	files,
	current,
	onOpen,
}: {
	files: string[];
	current: string | null;
	onOpen: (path: string) => void;
}) {
	return (
		<div className="skill-files">
			{files.map((f) => (
				<button
					key={f}
					type="button"
					className={current === f ? "skill-file on" : "skill-file"}
					aria-current={current === f ? "true" : undefined}
					onClick={() => onOpen(f)}
				>
					{f}
				</button>
			))}
		</div>
	);
}

const FRONTMATTER = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n/;

function unsaid(content: string, { name, description }: OperatorSkillItem): string {
	const block = FRONTMATTER.exec(content);
	const said = new Set([`name: ${name}`, `description: ${description ?? ""}`, ""]);
	return block?.[1]?.split("\n").every((line) => said.has(line)) === true
		? content.slice(block[0].length)
		: content;
}

function FileSource({
	skill,
	file,
	content,
	err,
}: {
	skill: OperatorSkillItem;
	file: string | null;
	content: string | null;
	err: string | null;
}) {
	const shown = file === "SKILL.md" && content !== null ? unsaid(content, skill) : content;
	return (
		<>
			{err !== null && <p className="error" role="alert">{err}</p>}
			{shown !== null && (
				<div className="codeblock skill-source" data-file={file ?? undefined}>
					<pre>{shown}</pre>
				</div>
			)}
		</>
	);
}

// What the proposal changes against the installed copy — the evidence the
// install decision needs (#162), open without a click.
function SkillDiffPanel({ diff }: { diff: SkillDiff }) {
	if (diff.kind === "new") {
		return (
			<>
				<p className="empty">New skill — no installed copy to compare. Its files are below.</p>
				{diff.files.flatMap((f) =>
					f.tooLarge !== null
						? [
							<p key={f.path} className="empty">
								{f.path} is too large to show ({bytes(f.tooLarge)}).
							</p>,
							]
						: [],
				)}
			</>
		);
	}
	if (diff.files.length === 0) {
		return <p className="empty">No file differs from the installed copy.</p>;
	}
	return (
		<div className="skill-diff">
			<p className="empty">
				Changes against the installed copy — {plural(diff.files.length, "file")}
				{diff.unchanged.length > 0 && `, ${diff.unchanged.length} unchanged`}
			</p>
			{diff.files.map((f) => (
				<details key={f.path} className="skill-diff-file" open>
					<summary>
						{f.path} — {f.status}
						{f.tooLarge === null && !f.binary && ` (+${f.added} −${f.removed})`}
					</summary>
					{f.tooLarge !== null ? (
						<p className="empty">too large to show ({bytes(f.tooLarge)}) — no line diff</p>
					) : f.binary ? (
						<p className="empty">binary file — no line diff</p>
					) : (
						<DiffView lines={f.lines} />
					)}
				</details>
			))}
		</div>
	);
}

function Description({ skill }: { skill: OperatorSkillItem }) {
	return skill.description === null ? (
		<span className="skill-nodesc">No description in SKILL.md</span>
	) : (
		<>{skill.description}</>
	);
}

export function ProposalCard({
	proposal,
	token,
	onDecided,
	children,
	cardRef,
	focusable,
}: {
	proposal: ProposedSkillItem;
	token: string | null;
	onDecided: () => void;
	children?: ReactNode;
	cardRef?: (node: HTMLDivElement | null) => void;
	focusable?: boolean;
}) {
	const isUpdate = proposal.diff?.kind === "update";
	const reader = useSkillFile(
		token,
		"proposed",
		proposal,
		proposal.diff?.kind === "new",
		proposal.fingerprint,
	);
	const [decidingOn, setDecidingOn] = useState<{ draft: string | null } | null>(null);
	const deciding = decidingOn !== null && decidingOn.draft === proposal.fingerprint;
	const [err, setErr] = useState<string | null>(null);

	const decide = (action: "install" | "discard") => {
		if (deciding) return;
		setDecidingOn({ draft: proposal.fingerprint });
		setErr(null);
		decideSkill(token, proposal.name, action, proposal.fingerprint).then(
			() => onDecided(),
			(e: unknown) => {
				setDecidingOn(null);
				setErr(describe(e));
				onDecided();
			},
		);
	};

	return (
		<div ref={cardRef} tabIndex={focusable ? -1 : undefined} className="approval-card skill-proposal">
			{proposal.unreadable !== null ? (
				<>
					<div className="op-item-head">
						<span className="op-item-title">{proposal.name}</span>
					</div>
					<p className="error" role="alert">{proposal.unreadable}</p>
					{children}
					<div className="approval-actions skill-decide">
						<button type="button" disabled={deciding} onClick={() => decide("discard")}>
							Discard
						</button>
						{deciding && <span className="cap" role="status">Working…</span>}
					</div>
					{err !== null && <p className="error" role="alert">{err}</p>}
				</>
			) : (
				<>
					<div className="op-item-head">
						<span className="op-item-title">{proposal.name}</span>
						<span className={isUpdate ? "pill warn" : "pill"}>{isUpdate ? "update" : "new"}</span>
					</div>
					<p className="skill-desc prose">
						<Description skill={proposal} />
					</p>
					{proposal.truncated && <p className="empty">file list truncated — the diff is incomplete</p>}
					<SkillDiffPanel diff={proposal.diff} />
					<FileList files={proposal.files} current={reader.file} onOpen={reader.open} />
					<FileSource skill={proposal} file={reader.file} content={reader.content} err={reader.err} />
					{children}
					<div className="approval-actions skill-decide">
						<button type="button" disabled={deciding} onClick={() => decide("install")}>
							{isUpdate ? "Install update" : "Install"}
						</button>
						<button type="button" disabled={deciding} onClick={() => decide("discard")}>
							{isUpdate ? "Discard update" : "Discard"}
						</button>
						{deciding && <span className="cap" role="status">Working…</span>}
					</div>
					{err !== null && <p className="error" role="alert">{err}</p>}
				</>
			)}
		</div>
	);
}

const SKILL_COLS = cssVars({
	"--dt-cols":
		"minmax(6rem, 1.2fr) minmax(10rem, 4fr) 2.5rem minmax(3rem, 1fr) minmax(7.5rem, 1fr)",
});

function SkillTable({
	skills,
	usage,
	onOpen,
	returnTo,
}: {
	skills: OperatorSkillItem[];
	usage: Map<string, SkillUsageRow>;
	onOpen: (name: string) => void;
	returnTo: string | null;
}) {
	return (
		<div className="dtable skills-table" style={SKILL_COLS}>
			<div className="dt-head" aria-hidden="true">
				<span>Skill</span>
				<span>What it does</span>
				<span>Files</span>
				<span>Usage</span>
				<span>Updated</span>
			</div>
			{skills.map((s) => {
				const u = usage.get(s.name);
				return (
					<button type="button" className="dt-row" key={s.name} autoFocus={s.name === returnTo} onClick={() => onOpen(s.name)}>
						<span className="dt-cell dt-main">{s.name}</span>
						<span className="dt-cell skill-what" data-label="What it does">
							<Description skill={s} />
						</span>
						<span className="dt-cell dt-hide-m" data-label="Files">
							{s.truncated ? `${s.files.length}+` : s.files.length}
						</span>
						<span className="dt-cell" data-label="Usage">
							{u === undefined ? (
								"—"
							) : (
								<>
									{u.pinned && "📌 "}
									{u.state !== "active" ? `${u.state} · ` : ""}
									{u.useCount} use{u.useCount === 1 ? "" : "s"}
								</>
								)}
						</span>
						<span className="dt-cell" data-label="Updated">
							{ts(s.updatedAt)}
						</span>
					</button>
				);
			})}
		</div>
	);
}

function Tile({ n, label, warn }: { n: number | string; label: string; warn?: boolean }) {
	return (
		<div className={warn === true ? "sumtile warn" : "sumtile"}>
			<b>{n}</b>
			<span>{label}</span>
		</div>
	);
}

function SkillDetail({
	skill,
	token,
	onBack,
}: {
	skill: OperatorSkillItem;
	token: string | null;
	onBack: () => void;
}) {
	const reader = useSkillFile(token, "skills", skill, true, `${skill.updatedAt} ${skill.sizeBytes}`);
	return (
		<div className="ops skills-page">
			<div className="ops-back">
				<button type="button" className="ghost" autoFocus onClick={onBack}>
					‹ Skills
				</button>
			</div>
			<div className="prog-title">
				<h2>{skill.name}</h2>
				<span className="pill on">installed</span>
			</div>
			<div className="prose skill-desc">
				<Description skill={skill} />
			</div>
			<div className="card">
				<KV k="updated" v={ts(skill.updatedAt)} />
				<KV k="size" v={bytes(skill.sizeBytes)} mono />
				<KV k="files" v={String(skill.files.length)} mono />
			</div>
			{skill.truncated && <p className="empty">file list truncated — size is a floor</p>}
			<h2 className="ops-h2">Files</h2>
			<FileList files={skill.files} current={reader.file} onOpen={reader.open} />
			<FileSource skill={skill} file={reader.file} content={reader.content} err={reader.err} />
		</div>
	);
}

const interactionEvents = ["wheel", "touchmove", "pointerdown", "keydown"] as const;

export function SkillsView({
	token,
	focus,
}: {
	token: string | null;
	focus?: { name: string } | null;
}) {
	const store = useLiveStore();
	const { data, error, refresh } = useLive("skills");
	const [openName, setOpenName] = useState<string | null>(null);
	const [returnTo, setReturnTo] = useReturnTo(openName);
	const cardRefs = useRef(new Map<string, HTMLDivElement>());
	const handledFocus = useRef<{ name: string } | null>(null);
	const stopTracking = useRef<(() => void) | null>(null);
	const listRef = useRef<HTMLDivElement | null>(null);
	useEffect(() => () => stopTracking.current?.(), []);
	useEffect(() => {
		if (focus == null) {
			handledFocus.current = null;
			stopTracking.current?.();
			return;
		}
		const proposed = data?.proposed ?? null;
		if (handledFocus.current === focus) {
			if (
				proposed !== null &&
				!proposed.some((p) => p.name === focus.name)
			)
				stopTracking.current?.();
			return;
		}
		stopTracking.current?.();
		if (openName !== null) {
			setOpenName(null);
			return;
		}
		const card = cardRefs.current.get(focus.name) ?? null;
		if (card === null) {
			const drop = () => {
				handledFocus.current = focus;
			};
			for (const eventName of interactionEvents)
				window.addEventListener(eventName, drop, { passive: true });
			return () => {
				for (const eventName of interactionEvents)
					window.removeEventListener(eventName, drop);
			};
		}
		handledFocus.current = focus;
		let stopped = false;
		let observer: ResizeObserver | null = null;
		const stop = () => {
			if (stopped) return;
			stopped = true;
			observer?.disconnect();
			for (const eventName of interactionEvents)
				window.removeEventListener(eventName, stop);
			if (stopTracking.current === stop) stopTracking.current = null;
		};
		stopTracking.current = stop;
		card.scrollIntoView?.({ block: "start" });
		card.focus({ preventScroll: true });
		for (const eventName of interactionEvents)
			window.addEventListener(eventName, stop, { passive: true });
		const list = listRef.current;
		if (list !== null && typeof window.ResizeObserver === "function") {
			observer = new window.ResizeObserver(() => {
				if (stopped) return;
				if ((cardRefs.current.get(focus.name) ?? null) !== card) {
					stop();
					return;
				}
				card.scrollIntoView?.({ block: "start" });
			});
			observer.observe(list);
		}
	}, [focus, data, openName]);
	if (data === null)
		return (
			<div className="ops">
				{error !== null ? (
					<LoadFailed what="skills" reason={describe(error)} onRetry={refresh} />
				) : (
					<p className="empty">Loading…</p>
				)}
			</div>
		);
	const d: SkillsResponse = data;
	const open = d.skills.find((s) => s.name === openName) ?? null;
	if (open !== null) {
		return (
			<>
				{error !== null && <LoadFailed what="skills" reason={describe(error)} onRetry={refresh} />}
				<SkillDetail key={open.name} skill={open} token={token} onBack={() => {
					setReturnTo(openName);
					setOpenName(null);
				}} />
			</>
		);
	}
	const updates = d.proposed.filter((p) => p.diff?.kind === "update").length;
	const usage = new Map((d.usage ?? []).map((u) => [u.skill, u]));
	const stale = (d.usage ?? []).filter((u) => u.state === "stale").length;
	return (
		<div className="ops skills-page">
			{error !== null && <LoadFailed what="skills" reason={describe(error)} onRetry={refresh} />}
			<div className="sumstrip">
				<Tile n={d.proposed.length} label="awaiting decision" warn={d.proposed.length > 0} />
				<Tile n={updates} label="updates" />
				<Tile n={d.skills.length} label="installed" />
				{stale > 0 && <Tile n={stale} label="stale (curator)" warn />}
			</div>
			<h2 className="ops-h2">Proposed ({d.proposed.length})</h2>
			{d.proposed.length === 0 ? (
				<p className="empty">Nothing waiting for a decision.</p>
			) : (
				<div className="skill-proposals" ref={listRef}>
					{d.proposed.map((p) => (
						<ProposalCard
							key={p.name}
							proposal={p}
							token={token}
							focusable
							cardRef={(node) => {
								if (node === null) cardRefs.current.delete(p.name);
								else cardRefs.current.set(p.name, node);
							}}
							onDecided={() => void store.refresh("skills", "attention")}
						/>
					))}
				</div>
			)}
			<h2 className="ops-h2">Installed ({d.skills.length})</h2>
			{d.skills.length === 0 ? (
				<p className="empty">No skills installed.</p>
			) : (
				<SkillTable skills={d.skills} usage={usage} onOpen={setOpenName} returnTo={returnTo} />
			)}
			{(d.archived ?? []).length > 0 && (
				<>
					<h2 className="ops-h2">Archived ({(d.archived ?? []).length})</h2>
					<p className="empty">
						{(d.archived ?? []).map((a) => a.skill).join(", ")} — “/curator restore &lt;name&gt;” brings
						one back.
					</p>
				</>
			)}
		</div>
	);
}
