import { Fragment, useEffect, useState } from "react";
import type {
	AppAttentionItem,
	AppAttentionMemoryCause,
	AppAttentionPage,
	AppAttentionTarget,
} from "../../src/http/app-wire.ts";
import type { MemoryStatusResponse } from "../../src/http/operator-wire.ts";
import { BotApprovalCard, MailApprovalCard, ProgramApprovalCard, useApprovals } from "./Approvals.tsx";
import { decideBlockedMemory, getMemoryStatus } from "./api.ts";
import { newestFirst } from "./homeList.ts";
import { RetryCard } from "./MemoryView.tsx";
import { describe, LoadFailed } from "./opsShared.tsx";
import { PushControls } from "./PushControls.tsx";
import { ProposalCard } from "./SkillsView.tsx";
import { useLive } from "./useLive.tsx";

const KIND_LABEL = {
	"program-approval": "program",
	"bot-approval": "bot",
	"mail-approval": "mail",
	"action-approval": "action",
	"memory-blocked": "memory",
	"memory-outage": "memory",
	"memory-recall": "memory",
	"skill-proposal": "skill",
	"delegation-input": "delegation",
	"task-secret": "API key",
	"browser-signin": "sign-in",
	"hand-screen": "screen",
	ask: "question",
} as const satisfies Record<AppAttentionItem["kind"], string>;

const DECISION_KINDS: ReadonlySet<AppAttentionItem["kind"]> = new Set([
	"program-approval",
	"bot-approval",
	"mail-approval",
	"skill-proposal",
]);

// While a retry drains, the page follows it closely (the Memory page does too).
const RETRY_POLL_MS = 2_000;
const NAMES_SHOWN = 6;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function age(iso: string | null): string | null {
	if (iso === null) return null;
	const ms = Date.now() - Date.parse(iso);
	if (Number.isNaN(ms)) return null;
	if (ms < 60_000) return "just now";
	if (ms < 3_600_000) return plural(Math.floor(ms / 60_000), "minute");
	if (ms < 86_400_000) return plural(Math.floor(ms / 3_600_000), "hour");
	return plural(Math.floor(ms / 86_400_000), "day");
}

function summaryLine(broken: number, decisions: number, others: number): string {
	const parts: string[] = [];
	if (broken > 0) parts.push(`${plural(broken, "thing is", "things are")} broken.`);
	if (decisions > 0)
		parts.push(`${plural(decisions, "decision")} wait${decisions === 1 ? "s" : ""} for you.`);
	if (others > 0) {
		const noun = parts.length > 0 ? "other item" : "item";
		parts.push(`${plural(others, noun)} ${others === 1 ? "needs" : "need"} a look.`);
	}
	return parts.length === 0 ? "Nothing needs you." : parts.join(" ");
}

function Age({ iso }: { iso: string | null }) {
	const text = age(iso);
	return text === null ? null : <span className="attn-age">{text}</span>;
}

function IfYouWait({ children }: { children: string }) {
	return (
		<div className="attn-wait">
			<b>If you wait:</b>
			<span>{children}</span>
		</div>
	);
}

function MemoryCauseCard({
	cause,
	since,
	token,
	onMemoryPage,
	onActed,
}: {
	cause: AppAttentionMemoryCause;
	since: string | null;
	token: string | null;
	onMemoryPage: () => void;
	onActed: (action: "retry" | "dismiss", affected: number) => void;
}) {
	const [confirmDrop, setConfirmDrop] = useState(false);
	const [busy, setBusy] = useState<"retry" | "dismiss" | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const names = cause.conversations.slice(0, NAMES_SHOWN);
	const hidden = cause.conversations.length - names.length;
	const act = (action: "retry" | "dismiss") => {
		setBusy(action);
		setErr(null);
		decideBlockedMemory(token, action, cause.error).then(
			(res) => {
				setBusy(null);
				onActed(action, res.affected);
			},
			(e: unknown) => {
				setBusy(null);
				setErr(describe(e));
			},
		);
	};
	return (
		<article className="attn-card attn-problem" aria-label="Blocked memory exchanges">
			<div className="attn-head">
				<h3>Memory can't save {plural(cause.count, "exchange")}</h3>
				<Age iso={since} />
			</div>
			<div className="prose attn-body">
				<p>
					Saving failed with{" "}
					<code className="attn-error">{cause.error ?? "no error recorded"}</code>. You can still
					chat, and Goblin can still recall what it already knows.
				</p>
				<p className="attn-fix">{cause.fix}</p>
				{names.length > 0 && (
					<p className="attn-from">
						From{" "}
						{names.map((c, i) => (
							<Fragment key={c.conversationId ?? "none"}>
								{i > 0 && ", "}
								<b>{c.name ?? "unknown conversation"}</b> ({c.count})
							</Fragment>
						))}
						{hidden > 0 ? ` and ${plural(hidden, "other conversation")}` : ""}.
					</p>
				)}
			</div>
			<IfYouWait>
				{`${plural(cause.count, "exchange")} stay${cause.count === 1 ? "s" : ""} out of memory. The chats themselves are kept.`}
			</IfYouWait>
			{confirmDrop ? (
				<div className="attn-actions">
					<span className="attn-confirm">
						Drop {plural(cause.count, "exchange")}? Memory will never save them.
					</span>
					<button
						type="button"
						className="danger"
						disabled={busy !== null}
						onClick={() => {
							setConfirmDrop(false);
							act("dismiss");
						}}
					>
						{busy === "dismiss" ? "Dropping…" : `Drop ${plural(cause.count, "exchange")}`}
					</button>
					<button type="button" className="ghost" onClick={() => setConfirmDrop(false)}>
						Keep them
					</button>
				</div>
			) : (
				<div className="attn-actions">
					<button
						type="button"
						className="attn-primary"
						disabled={busy !== null}
						onClick={() => act("retry")}
					>
						{busy === "retry" ? "Requeueing…" : "Try again"}
					</button>
					<button
						type="button"
						className="ghost"
						disabled={busy !== null}
						onClick={() => setConfirmDrop(true)}
					>
						Drop them
					</button>
					<button type="button" className="attn-link" onClick={onMemoryPage}>
						Open the Memory page
					</button>
				</div>
			)}
			{err !== null && <p className="error" role="alert">{err}</p>}
		</article>
	);
}

function OtherCard({
	item,
	onOpen,
}: {
	item: AppAttentionItem;
	onOpen: (target: AppAttentionTarget) => void;
}) {
	return (
		<article className="attn-card">
			<div className="attn-head">
				<h3>{item.title}</h3>
				<span className="pill">{KIND_LABEL[item.kind]}</span>
				<Age iso={item.createdAt} />
			</div>
			<p className="attn-detail">{item.detail}</p>
			<div className="attn-actions">
				<button type="button" className="ghost" onClick={() => onOpen(item.target)}>
					{item.target.kind === "conversation" ? "Open conversation" : "Open"}
				</button>
			</div>
		</article>
	);
}

export function AttentionView({
	token,
	onPage,
	onConversation,
}: {
	token: string | null;
	onPage: (page: AppAttentionPage) => void;
	onConversation: (conversationId: string) => void;
}) {
	const attention = useLive("attention");
	const skills = useLive("skills");
	const approvals = useApprovals();
	const [watching, setWatching] = useState(false);
	const [memoryStatus, setMemoryStatus] = useState<MemoryStatusResponse | null>(null);
	const [memoryStatusErr, setMemoryStatusErr] = useState<string | null>(null);
	const [dropped, setDropped] = useState<string[]>([]);

	// After Try again the exchanges leave the blocked list; the page follows
	// them (saved / queued / failed again) until the batch has settled, and
	// re-reads the cards so a failure that came back shows as a card again.
	const settled =
		memoryStatus !== null && memoryStatus.retry !== null && memoryStatus.retry.queued === 0;
	const polling = watching && !settled;
	const reloadAttention = attention.refresh;
	useEffect(() => {
		if (!polling) return;
		let live = true;
		const tick = () => {
			void getMemoryStatus(token).then(
				(s) => {
					if (!live) return;
					setMemoryStatus(s);
					setMemoryStatusErr(null);
					void reloadAttention();
				},
				(err: unknown) => {
					if (!live) return;
					setMemoryStatusErr(describe(err));
				},
			);
		};
		tick();
		const t = setInterval(tick, RETRY_POLL_MS);
		return () => {
			live = false;
			clearInterval(t);
		};
	}, [polling, token, reloadAttention]);

	if (attention.data === null)
		return (
			<div className="ops">
				{attention.error !== null ? (
					<LoadFailed what="what needs you" reason={describe(attention.error)} onRetry={attention.refresh} />
				) : (
					<p className="empty">Loading…</p>
				)}
			</div>
		);
	const { unavailable } = attention.data;
	const items = newestFirst(attention.data.items);

	const open = (target: AppAttentionTarget) => {
		if (target.kind === "page") onPage(target.page);
		else onConversation(target.conversationId);
	};
	const reloadAll = async () => {
		await Promise.all([approvals.refresh(), skills.refresh()]);
	};

	const isBroken = (i: AppAttentionItem) => i.kind === "memory-blocked" && i.memory !== undefined;
	const broken = items.filter(isBroken);
	const decisions = items.filter((i) => DECISION_KINDS.has(i.kind));
	const others = items.filter((i) => !isBroken(i) && !DECISION_KINDS.has(i.kind));
	const retry = watching ? (memoryStatus?.retry ?? null) : null;

	const decisionCard = (item: AppAttentionItem) => {
		const [, key = ""] = /^[^:]+:(.*)$/.exec(item.id) ?? [];
		if (item.kind === "bot-approval") {
			const proposal = approvals.data?.bots.find((p) => String(p.id) === key);
			if (proposal === undefined) return approvals.loading ? <p className="empty">Loading…</p> : null;
			return <BotApprovalCard token={token} proposal={proposal} onDone={reloadAll} />;
		}
		if (item.kind === "program-approval") {
			const proposal = approvals.data?.programs.find((p) => String(p.id) === key);
			if (proposal === undefined)
				return approvals.loading ? <p className="empty">Loading…</p> : null;
			return (
				<ProgramApprovalCard
					token={token}
					proposal={proposal}
					onDone={reloadAll}
					layout="page"
					serverTimeZone={approvals.data?.serverTimeZone ?? ""}
				>
					<IfYouWait>
						{proposal.kind === "create"
							? "the program does not exist yet, so nothing runs."
							: "it keeps running under its current rules."}
					</IfYouWait>
				</ProgramApprovalCard>
			);
		}
		if (item.kind === "mail-approval") {
			const draft = approvals.data?.mail.find((m) => String(m.id) === key);
			if (draft === undefined) return approvals.loading ? <p className="empty">Loading…</p> : null;
			return (
				<MailApprovalCard token={token} draft={draft} onDone={reloadAll} layout="page">
					<IfYouWait>it is not sent, and the draft expires.</IfYouWait>
				</MailApprovalCard>
			);
		}
		const proposal = skills.data?.proposed.find((p) => p.name === key);
		if (proposal === undefined)
			return skills.data === null && skills.error === null ? (
				<p className="empty">Loading…</p>
			) : null;
		return (
			<ProposalCard proposal={proposal} token={token} onDecided={() => {
				void reloadAll().catch((err: unknown) => console.error("reload attention failed", err));
			}}>
				<IfYouWait>Goblin keeps working with the skills it has.</IfYouWait>
			</ProposalCard>
		);
	};

	return (
		<div className="ops attn-page">
			<h1 className="attn-title phone-title">Attention</h1>
			{attention.error !== null && <LoadFailed what="what needs you" reason={describe(attention.error)} onRetry={attention.refresh} />}
			{memoryStatusErr !== null && <p className="error" role="alert">{memoryStatusErr}</p>}
			<p className="attn-summary" aria-live="polite">
				{summaryLine(broken.length, decisions.length, others.length)}
			</p>

			{(broken.length > 0 || retry !== null || dropped.length > 0) && (
				<section aria-label="Broken">
					<h2 className="ops-h2">Broken</h2>
					{broken.map((item) =>
						item.memory === undefined ? null : (
							<MemoryCauseCard
								key={item.id}
								cause={item.memory}
								since={item.createdAt}
								token={token}
								onMemoryPage={() => onPage("memory")}
								onActed={(action, affected) => {
									if (action === "retry") {
										// Drop the settled batch, or a second
										// retry never restarts the poll.
										setMemoryStatus(null);
										setWatching(true);
									} else
										setDropped((d) => [
											...d,
											`Dropped ${plural(affected, "exchange")}. They are not in memory.`,
										]);
									void attention.refresh();
								}}
							/>
						),
					)}
					{dropped.map((text, i) => (
						<p className="attn-done" key={`${i}:${text}`}>
							{text}
						</p>
					))}
					{retry !== null && <RetryCard retry={retry} />}
				</section>
			)}

			{decisions.length > 0 && (
				<section aria-label="Your decisions">
					<h2 className="ops-h2">Your decisions</h2>
					{decisions.map((item) => (
						<div className="attn-decision" key={item.id}>
							{decisionCard(item) ?? <OtherCard item={item} onOpen={open} />}
						</div>
					))}
				</section>
			)}

			{others.length > 0 && (
				<section aria-label="Needs you">
					<h2 className="ops-h2">Needs you</h2>
					{others.map((item) => (
						<OtherCard key={item.id} item={item} onOpen={open} />
					))}
				</section>
			)}

			{items.length === 0 && (
				<section className="attn-clear" aria-label="All clear">
					<h2>All clear</h2>
					<p>No work is waiting on you.</p>
				</section>
			)}

			{unavailable.length > 0 && (
				<p className="cap attn-unavailable">
					Turned off, so not checked: {unavailable.join(", ")}.
				</p>
			)}

			<PushControls token={token} />
		</div>
	);
}
