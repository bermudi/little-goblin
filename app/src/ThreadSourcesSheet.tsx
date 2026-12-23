// The chat header's thread-sources sheet: everything this conversation
// produced — its retained
// exchanges and the skills generated from it — on the thread itself,
// not in a global tab. Pending proposals decide right here (the same
// skills/decide mechanics as the Telegram ✅/🚫 row and the Skills
// page) — including an update parked on an installed skill, where
// `pending` outlives the installed-wins state word; memories keep the
// shared forget affordance. The sheet's floor is the bulk-forget row:
// the thread's whole memory footprint, its skill-generation records,
// or both at once.
import { useEffect, useRef, useState } from "react";
import type { MemoryDocListItem, MemoryForgetThreadResponse, ThreadSkillItem } from "../../src/http/operator-wire.ts";
import {
	decideSkill,
	forgetThreadMemories,
	forgetThreadSkills,
	getMemoryStatus,
	listMemoryDocuments,
	listThreadSkills,
} from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { MemoryDocDetail, MemoryDocRow, useMemoryDocSheet } from "./memoryShared.tsx";
import { relTimeAgo } from "./opsShared.tsx";
import { describe, LoadFailed } from "./opsShared.tsx";
import { Sheet, SheetTitle } from "./Sheet.tsx";

const PAGE = 20;

function forgetFailure(r: MemoryForgetThreadResponse): string {
	const reasons = [...new Set(r.failed.map((f) => f.error))];
	return `Forgot ${r.forgotten}; ${r.failed.length} failed: ${reasons.join(" · ")}`;
}

function SkillRow({
	skill,
	token,
	onDecided,
}: {
	skill: ThreadSkillItem;
	token: string | null;
	onDecided: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState<string | null>(null);
	const decide = (action: "install" | "discard") => {
		if (busy) return;
		setBusy(true);
		setErr(null);
		decideSkill(token, skill.skill, action, skill.fingerprint).then(
			() => onDecided(),
			(e: unknown) => {
				setBusy(false);
				setErr(describe(e));
				onDecided();
			},
		);
	};
	return (
		<div className="skill-row">
			<span className="skill-name mono">{skill.skill}</span>
			<span className="doc-sub">
				<span className={`skill-state skill-${skill.state}`}>{skill.state}</span>
				{/* Installed wins the state word; a parked proposal on an
				    installed skill is an update awaiting a decision. */}
				{skill.pending && skill.state === "installed" && (
					<>
						{" "}
						<span className="skill-state skill-proposed">update pending</span>
					</>
				)}
				{" · "}
				{skill.kind === "reviewer" ? "distilled" : "authored"} {relTimeAgo(skill.firstAt)}
			</span>
			{skill.pending && (
				<span className="skill-decide">
					{/* A pending proposal on an installed skill is an update:
					    the labels name it so "discard" can't read as removing the
					    installed copy. */}
					<button type="button" className="pill" disabled={busy} onClick={() => decide("install")}>
						{skill.state === "installed" ? "Install update" : "Install"}
					</button>
					<button type="button" className="pill" disabled={busy} onClick={() => decide("discard")}>
						{skill.state === "installed" ? "Discard update" : "Discard"}
					</button>
				</span>
			)}
			{err !== null && <span className="error" role="alert">{err}</span>}
		</div>
	);
}

export function ThreadSourcesSheet({
	token,
	conversationId,
	title,
	onClose,
}: {
	token: string | null;
	conversationId: string;
	title: string | null;
	onClose: () => void;
}) {
	const [skills, setSkills] = useState<ThreadSkillItem[] | null>(null);
	const [skillsErr, setSkillsErr] = useState<string | null>(null);
	const [items, setItems] = useState<MemoryDocListItem[]>([]);
	const [total, setTotal] = useState(0);
	const [listLoading, setListLoading] = useState(false);
	const [listErr, setListErr] = useState<{ reason: string; append: boolean } | null>(null);
	const [memoryOff, setMemoryOff] = useState(false);
	const listSeq = useRef(0);
	const skillSeq = useRef(0);
	// Which bulk forget is in flight — one slot, so the three buttons
	// share one "any forget running" fence while keeping their own busy
	// words. "everything" holds the slot across its two-step run.
	const [forgetting, setForgetting] = useState<"memories" | "skills" | "everything" | null>(null);
	const [forgetErr, setForgetErr] = useState<string | null>(null);

	const loadSkills = (seq = ++skillSeq.current) => {
		if (seq !== skillSeq.current) return;
		void listThreadSkills(token, conversationId).then(
			(r) => {
				if (seq !== skillSeq.current) return;
				setSkills(r.items);
				setSkillsErr(null);
			},
			(err: unknown) => {
				if (seq !== skillSeq.current) return;
				setSkillsErr(describe(err));
			},
		);
	};

	const loadDocs = (offset: number, append: boolean, seq = ++listSeq.current) => {
		if (seq !== listSeq.current) return;
		setListLoading(true);
		void listMemoryDocuments(token, { conversation: conversationId, limit: PAGE, offset }).then(
			(r) => {
				if (seq !== listSeq.current) return;
				setItems((prev) => (append ? [...prev, ...r.items] : r.items));
				setTotal(r.total);
				setListLoading(false);
				setListErr(null);
				setMemoryOff(false);
			},
			async (err: unknown) => {
				const off = await getMemoryStatus(token).then(
					(status) => status.state === "disabled",
					() => false,
				);
				if (seq !== listSeq.current) return;
				setListLoading(false);
				setMemoryOff(off);
				setListErr(off ? null : { reason: describe(err), append });
			},
		);
	};
	const latestLoadSkills = useRef(loadSkills);
	latestLoadSkills.current = loadSkills;
	const latestLoadDocs = useRef(loadDocs);
	latestLoadDocs.current = loadDocs;

	useEffect(() => {
		latestLoadSkills.current();
	}, [token, conversationId]);

	useEffect(() => {
		latestLoadDocs.current(0, false);
	}, [token, conversationId]);

	const sheet = useMemoryDocSheet(token, () => loadDocs(0, false));
	const confirm = useConfirm();

	// Bulk forget runs the thread's whole footprint through the two
	// thread-scoped endpoints; the per-doc/per-proposal affordances
	// above stay the surgical path. Empty sections forget zero items —
	// that's a success, the emptied list is the feedback.
	const forgetMemories = async () => {
		if (forgetting !== null) return;
		if (
			!(await confirm.ask({
				message:
					"Forget every retained exchange from this thread? Each is deleted from memory and redacted locally.",
				confirmLabel: "Forget",
				danger: true,
			}))
		)
			return;
		setForgetting("memories");
		setForgetErr(null);
		void forgetThreadMemories(token, conversationId).then(
			(r) => {
				setForgetting(null);
				// A partial refusal still forgot the rest — reload and say
				// what's left instead of failing the whole action.
				loadDocs(0, false);
				if (r.failed.length > 0)
					setForgetErr(forgetFailure(r));
			},
			(e: unknown) => {
				setForgetting(null);
				setForgetErr(describe(e));
			},
		);
	};

	const forgetSkills = async () => {
		if (forgetting !== null) return;
		if (
			!(await confirm.ask({
				message:
					"Remove this thread's skill-generation records? Installed skills and pending updates are not touched — those stay on the Skills page.",
				confirmLabel: "Remove",
				danger: true,
			}))
		)
			return;
		setForgetting("skills");
		setForgetErr(null);
		void forgetThreadSkills(token, conversationId).then(
			() => {
				setForgetting(null);
				loadSkills();
			},
			(e: unknown) => {
				setForgetting(null);
				setForgetErr(describe(e));
			},
		);
	};

	const forgetEverything = async () => {
		if (forgetting !== null) return;
		if (
			!(await confirm.ask({
				message:
					"Forget everything from this thread — all retained exchanges and skill-generation records?",
				confirmLabel: "Forget",
				danger: true,
			}))
		)
			return;
		setForgetting("everything");
		setForgetErr(null);
		void forgetThreadMemories(token, conversationId).then(
			(r) => {
				if (r.failed.length > 0)
					setForgetErr(forgetFailure(r));
				// Skills still run after a partial memory refusal — the
				// provenance half of the pair shouldn't strand behind it.
				void forgetThreadSkills(token, conversationId).then(
					() => {
						setForgetting(null);
						loadDocs(0, false);
						loadSkills();
					},
					(e: unknown) => {
						setForgetting(null);
						setForgetErr(describe(e));
					},
				);
			},
			(e: unknown) => {
				// The memories half failed outright — stop the pair there;
				// retrying is the operator's call.
				setForgetting(null);
				setForgetErr(describe(e));
			},
		);
	};

	return (
		<>
			<Sheet onClose={onClose} className="thread-sources">
				<div className="msheet-head">
					<SheetTitle>From this thread{title !== null ? ` — ${title}` : ""}</SheetTitle>
					<button type="button" aria-label="Close" title="Close" autoFocus onClick={onClose}>
						×
					</button>
				</div>
				<div className="msheet-body ops">
					{sheet.detail !== null ? (
						<>
							<div className="ops-back">
								<button type="button" className="ghost" onClick={sheet.close}>
									‹ From this thread
								</button>
							</div>
							<MemoryDocDetail
								detail={sheet.detail}
								forgetting={sheet.forgetting}
								detailErr={sheet.detailErr}
								onForget={sheet.forget}
							/>
						</>
					) : (
						<>
							<h4 className="ops-h2">Skills generated here</h4>
							{skillsErr !== null && <LoadFailed what="the skills from this thread" reason={skillsErr} onRetry={() => loadSkills()} />}
							{skills === null && skillsErr === null && <p className="empty">Loading…</p>}
							{skills !== null && skills.length === 0 && (
								<p className="empty">No skills generated from this conversation.</p>
							)}
							{skills !== null && skills.length > 0 && (
								<div className="card">
									{skills.map((s) => (
										<SkillRow
											key={s.skill}
											skill={s}
											token={token}
											onDecided={() => loadSkills()}
										/>
									))}
								</div>
							)}
							<h4 className="ops-h2">Retained exchanges</h4>
							{sheet.detailErr !== null && <p className="error" role="alert">{sheet.detailErr}</p>}
							{listErr !== null && <LoadFailed what="the retained exchanges" reason={listErr.reason} onRetry={() => listErr.append ? loadDocs(items.length, true) : loadDocs(0, false)} />}
							<div className="card">
								{memoryOff && <p className="empty">Memory is off. The Memory page says why.</p>}
								{items.length === 0 && !listLoading && listErr === null && !memoryOff && <p className="empty">Nothing retained.</p>}
								{items.map((d) => (
									<MemoryDocRow key={d.id} doc={d} onOpen={sheet.open} />
								))}
							</div>
							{items.length < total && (
								<button
									type="button"
									className="ghost"
									disabled={listLoading}
									onClick={() => loadDocs(items.length, true)}
								>
									Load more
								</button>
							)}
							<div className="thread-forget">
								<button
									type="button"
									className="pill"
									disabled={forgetting !== null || memoryOff}
									onClick={() => void forgetMemories()}
								>
									{forgetting === "memories" ? "Forgetting…" : "Forget memories"}
								</button>
								<button
									type="button"
									className="pill"
									disabled={forgetting !== null}
									onClick={() => void forgetSkills()}
								>
									{forgetting === "skills" ? "Forgetting…" : "Forget skills"}
								</button>
								<button
									type="button"
									className="danger"
									disabled={forgetting !== null || memoryOff}
									onClick={() => void forgetEverything()}
								>
									{forgetting === "everything" ? "Forgetting…" : "Forget everything"}
								</button>
							</div>
							{forgetErr !== null && <p className="error" role="alert">{forgetErr}</p>}
						</>
					)}
				</div>
			</Sheet>
			{confirm.view}
			{sheet.view}
		</>
	);
}
