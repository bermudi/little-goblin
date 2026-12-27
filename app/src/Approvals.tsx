import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ChatName } from "./ChatName.tsx";
import { cronWords, tzAbbrev } from "../../src/cron-words.ts";
import { parsePublicLookupArgs } from "../../src/public-brief.ts";
import type {
	AppApprovalDecisionResponse,
	AppApprovalsResponse,
	AppMailApprovalDetail,
	AppMailDraft,
	AppMailDecisionInput,
	AppMailDecisionResponse,
	AppProgramChange,
	AppProgramProposal,
	AppBotProposal,
	AppActionRequest,
} from "../../src/http/app-wire.ts";
import { ApiError, decideActionApproval, getActionApproval, getBotApproval, getMailApproval, getProgramApproval, decideBotApproval, decideMailApproval, decideProgramApproval } from "./api.ts";
import { DiffView } from "./DiffView.tsx";
import { revealHookUrl } from "./hookReveals.tsx";
import { ArtifactCard, artifactOf, DocViewerProvider } from "./docview.tsx";
import { Markdown } from "./markdown.tsx";
import { describe, LoadFailed, ts } from "./opsShared.tsx";
import { useLive, useLiveStore } from "./useLive.tsx";

export interface ApprovalState {
	data: AppApprovalsResponse | null;
	err: string | null;
	loading: boolean;
	refresh: () => Promise<void>;
}

export function useApprovals(): ApprovalState {
	const store = useLiveStore();
	const { data, error } = useLive("approvals");
	return {
		data,
		err: error === null ? null : describe(error),
		loading: data === null && error === null,
		refresh: () => store.refresh("approvals", "attention", "programs", "conversations"),
	};
}

export function ApprovalCard({
	token,
	kind,
	id,
}: {
	token: string | null;
	kind: "program" | "mail" | "bot" | "action";
	id: number;
}) {
	const approvals = useApprovals();
	if (approvals.loading) return <div className="approval-card empty">Loading approval…</div>;
	if (approvals.data === null) return <div className="approval-card error">{approvals.err}</div>;
	if (kind === "action") {
		const item = approvals.data?.actions.find((a) => a.id === id);
		if (item === undefined) {
			const working = approvals.data.workingActions?.includes(id) ?? false;
			return <SettledActionApprovalCard token={token} id={id} working={working} />;
		}
		return <ActionApprovalCard token={token} request={item} onDone={approvals.refresh} />;
	}
	if (kind === "bot") {
		const item = approvals.data?.bots.find((p) => p.id === id);
		if (item === undefined) return <SettledApprovalCard token={token} kind="bot" id={id} />;
		return <BotApprovalCard token={token} proposal={item} onDone={approvals.refresh} />;
	}
	if (kind === "program") {
		const item = approvals.data?.programs.find((p) => p.id === id);
		if (item === undefined) return <SettledApprovalCard token={token} kind="program" id={id} />;
		return <ProgramApprovalCard token={token} proposal={item} onDone={approvals.refresh} />;
	}
	const item = approvals.data?.mail.find((m) => m.id === id);
	if (item === undefined) return <SettledApprovalCard token={token} kind="mail" id={id} />;
	return <MailApprovalCard token={token} draft={item} onDone={approvals.refresh} />;
}

type DecidedApproval =
	| { kind: "program"; proposal: AppProgramProposal }
	| { kind: "mail"; draft: AppMailApprovalDetail }
	| { kind: "bot"; proposal: AppBotProposal };

function programStateWords(state: AppProgramProposal["state"]): string {
	switch (state) {
		case "approved":
			return "Approved";
		case "rejected":
			return "Declined";
		case "superseded":
			return "Changed — replaced by a newer proposal";
		case "pending":
			return "Pending";
	}
}

function botStateWords(state: AppBotProposal["state"]): string {
	switch (state) {
		case "approved":
			return "Approved";
		case "declined":
			return "Declined";
		case "pending":
			return "Pending";
	}
}

function mailStateWords(status: AppMailApprovalDetail["status"]): string {
	switch (status) {
		case "sent":
			return "Sent";
		case "cancelled":
			return "Cancelled";
		case "expired":
			return "Expired";
		case "sending":
			return "Uncertain — send outcome unresolved";
		case "pending":
			return "Pending";
	}
}

function SettledApprovalCard({
	token,
	kind,
	id,
}: {
	token: string | null;
	kind: "program" | "mail" | "bot";
	id: number;
}) {
	const [item, setItem] = useState<DecidedApproval | null | undefined>(undefined);
	const [failure, setFailure] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		setFailure(null);
		setItem(undefined);
		const load: Promise<DecidedApproval> =
			kind === "program"
				? getProgramApproval(token, id).then((proposal) => ({ kind: "program" as const, proposal }))
				: kind === "mail"
					? getMailApproval(token, id).then((draft) => ({ kind: "mail" as const, draft }))
					: getBotApproval(token, id).then((proposal) => ({ kind: "bot" as const, proposal }));
		load
			.then((value) => { if (live) setItem(value); })
			.catch((err: unknown) => {
				if (!live) return;
				if (err instanceof ApiError && err.status === 404) setItem(null);
				else setFailure(describe(err));
			});
		return () => { live = false; };
	}, [kind, id, token, attempt]);
	if (failure !== null)
		return (
			<div className="approval-card error">
				Couldn't load approval #{id}: {failure}{" "}
				<button type="button" className="pill" onClick={() => setAttempt((n) => n + 1)}>
					Try again
				</button>
			</div>
		);
	if (item === undefined) return <div className="approval-card empty">Loading approval result…</div>;
	if (item === null) return <div className="approval-card settled">Approval #{id} is no longer available.</div>;
	if (item.kind === "program") {
		const name = item.proposal.candidate?.name ?? null;
		const title =
			name === null
				? `Program proposal #${item.proposal.id}`
				: item.proposal.kind === "create"
					? `New program “${name}”`
					: `Program “${name}” — update`;
		return (
			<article className="approval-card">
				<div className="op-item-head">
					<span className="op-item-title">{title}</span>
					<span className="pill">{programStateWords(item.proposal.state)}</span>
				</div>
			</article>
		);
	}
	if (item.kind === "bot") {
		return (
			<article className="approval-card">
				<div className="op-item-head">
					<span className="op-item-title">New bot “{item.proposal.name}”</span>
					<span className="pill">{botStateWords(item.proposal.state)}</span>
				</div>
			</article>
		);
	}
	return (
		<article className="approval-card">
			<div className="op-item-head">
				<span className="op-item-title">Mail draft #{item.draft.id}</span>
				<span className="pill">{mailStateWords(item.draft.status)}</span>
			</div>
			<div className="approval-facts">
				<span>Subject: {item.draft.subject || "(no subject)"}</span>
			</div>
		</article>
	);
}

function SettledActionApprovalCard({ token, id, working }: { token: string | null; id: number; working: boolean }) {
	const [request, setRequest] = useState<AppActionRequest | null | undefined>(undefined);
	const [failure, setFailure] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let live = true;
		setFailure(null);
		getActionApproval(token, id)
			.then((value) => { if (live) setRequest(value); })
			.catch((err: unknown) => {
				if (!live) return;
				if (err instanceof ApiError && err.status === 404) setRequest(null);
				else setFailure(describe(err));
			});
		return () => { live = false; };
	}, [id, token, attempt, working]);
	if (failure !== null)
		return (
			<div className="approval-card error">
				Couldn't load approval #{id}: {failure}{" "}
				<button type="button" className="pill" onClick={() => setAttempt((n) => n + 1)}>
					Try again
				</button>
			</div>
		);
	if (request === undefined) return <div className="approval-card empty">Loading action result…</div>;
	if (request === null) return <div className="approval-card settled">Approval #{id} is no longer available.</div>;
	return <ActionApprovalCard key={request.state} token={token} request={request} />;
}

export function ActionApprovalCard({ token, request, onDone, onSettled }: {
	token: string | null;
	request: AppActionRequest;
	onDone?: () => Promise<void>;
	onSettled?: (request: AppActionRequest) => void;
}) {
	const [busy, setBusy] = useState(false);
	const [settled, setSettled] = useState(request.state !== "pending");
	const [outcome, setOutcome] = useState<string | null>(request.state === "pending" ? null : request.state);
	const [artifact, setArtifact] = useState(() =>
		request.state === "done" && request.tool === "artifact" ? artifactOf(request.outcome) : null,
	);
	const [error, setError] = useState<string | null>(null);
	const cardRef = useRef<HTMLElement | null>(null);
	const decidedHere = useRef(false);
	const publicParsed = request.tool === "public_lookup" ? parsePublicLookupArgs(request.args) : null;
	const outcomeText = outcome === "mismatch" ? "This request changed. Nothing ran." : outcome;
	useEffect(() => {
		if (settled && decidedHere.current) cardRef.current?.focus();
	}, [settled]);
	const decide = async (action: "approve" | "decline") => {
		if (busy || settled) return;
		decidedHere.current = true;
		setBusy(true);
		setError(null);
		try {
			const result = await decideActionApproval(token, request.id, action, {
				key: request.key ?? null,
				...(publicParsed?.ok ? { brief: publicParsed.brief } : {}),
			});
			setSettled(true);
			setOutcome(result.status);
			setArtifact(result.status === "done" && request.tool === "artifact" ? artifactOf(result.outcome) : null);
			onSettled?.({
				...request,
				state: result.status,
				...(result.outcome === undefined ? {} : { outcome: result.outcome }),
			});
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};
	if (publicParsed !== null && !publicParsed.ok) {
		return <article ref={cardRef} tabIndex={-1} className="approval-card">
			<h3>Public lookup{settled ? ` · ${outcomeText ?? "settled"}` : ""}</h3>
			<p role="status" aria-live="polite" className="sr-only">{settled ? outcomeText ?? "" : ""}</p>
			<p role="alert">This request can't be shown safely ({publicParsed.reason}). Decline it.</p>
			{!settled && <div className="approval-actions">
				<button type="button" className="danger" disabled={busy} onClick={() => void decide("decline")}>Decline</button>
				{busy && <span className="cap" role="status">Working…</span>}
			</div>}
			{settled && onDone !== undefined && <button type="button" onClick={() => void onDone()}>Done</button>}
			<p className="cap">Chat: {request.conversationTitle ?? request.conversationId}</p>
			{error !== null && <p role="alert" className="error">{error}</p>}
		</article>;
	}
	if (publicParsed !== null && publicParsed.ok) {
		const brief = publicParsed.brief;
		return <article ref={cardRef} tabIndex={-1} className="approval-card">
			<h3>Public lookup{settled ? ` · ${outcomeText ?? "settled"}` : ""}</h3>
			<p role="status" aria-live="polite" className="sr-only">{settled ? outcomeText ?? "" : ""}</p>
			<pre className="public-brief" dir="ltr" aria-label="Public lookup brief">{brief}</pre>
			<p>Only this brief is shared with a separate lookup. It can run multiple public searches and read pages, and its sourced findings come back to this chat. It sees nothing else from this chat and can't send, spend or act.</p>
			{!settled && <div className="approval-actions">
				<button type="button" disabled={busy} onClick={() => void decide("approve")}>Approve lookup</button>
				<button type="button" className="danger" disabled={busy} onClick={() => void decide("decline")}>Decline</button>
				{busy && <span className="cap" role="status">Working…</span>}
			</div>}
			{settled && onDone !== undefined && <button type="button" onClick={() => void onDone()}>Done</button>}
			<p className="cap">Chat: {request.conversationTitle ?? request.conversationId}</p>
			{error !== null && <p role="alert" className="error">{error}</p>}
		</article>;
	}
	return <article ref={cardRef} tabIndex={-1} className="approval-card">
		<h3>Action request · {request.tool} {settled ? `· ${outcomeText ?? "settled"}` : "· waiting for you"}</h3>
		{outcome === "mismatch" && <p role="status">This request changed. Nothing ran.</p>}
		<pre>{JSON.stringify(request.args, null, 2)}</pre>
		<p>Chat: {request.conversationTitle ?? request.conversationId}</p>
		<pre aria-label="Resolved action target">{request.target === null ? "No target snapshot." : JSON.stringify(request.target, null, 2)}</pre>
		<p>This chat read outside content: {request.origins.join(", ") || "none recorded"}</p>
		<p>Approve runs this exact action once.</p>
		{artifact !== null && (
			<DocViewerProvider token={token} conversationId={request.conversationId}>
				<ArtifactCard artifact={artifact} />
			</DocViewerProvider>
		)}
		{!settled && <div className="approval-actions">
			<button type="button" disabled={busy} onClick={() => void decide("approve")}>Approve</button>
			<button type="button" className="danger" disabled={busy} onClick={() => void decide("decline")}>Decline</button>
			{busy && <span className="cap" role="status">Working…</span>}
		</div>}
		{settled && onDone !== undefined && <button type="button" onClick={() => void onDone()}>Done</button>}
		{error !== null && <p role="alert" className="error">{error}</p>}
	</article>;
}

export function BotApprovalCard({ token, proposal, onDone }: {
	token: string | null;
	proposal: AppBotProposal;
	onDone: () => Promise<void>;
}) {
	const [decision, setDecision] = useState<"approved" | "declined" | "settled" | null>(proposal.state === "pending" ? null : proposal.state);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const act = async (action: "approve" | "decline") => {
		if (busy || decision !== null) return;
		setBusy(true); setError(null);
		try {
			const result = await decideBotApproval(token, proposal.id, action);
			setDecision(result.status === "activated" ? "approved" : result.status === "rejected" ? "declined" : "settled");
			await onDone();
		} catch (err) { setError(err instanceof Error ? err.message : String(err)); }
		finally { setBusy(false); }
	};
	return <article className="approval-card">
		<div className="op-item-head">
			<span className="op-item-title">New bot “{proposal.name}”</span>
			<span className={`pill${decision === null ? " pending" : ""}`}>{decision ?? "pending"}</span>
		</div>
		<pre aria-label="Instructions">{proposal.instructions}</pre>
		<div className="approval-facts">
			<span>Model: {proposal.model ?? "App default"}</span>
			<span>Thinking: {proposal.thinking ?? "App default"}</span>
		</div>
		{decision === null && <div className="approval-actions">
			<button type="button" disabled={busy} onClick={() => void act("approve")}>Approve</button>
			<button type="button" className="danger" disabled={busy} onClick={() => void act("decline")}>Decline</button>
			{busy && <span className="cap" role="status">Working…</span>}
		</div>}
		{error !== null && <p className="error" role="alert">{error}</p>}
	</article>;
}

export function ApprovalsPanel({
	token,
	approvals,
}: {
	token: string | null;
	approvals: ApprovalState;
}) {
	const [settledActions, setSettledActions] = useState<AppActionRequest[]>([]);
	const rememberSettledAction = useCallback((request: AppActionRequest) => {
		setSettledActions((current) => [
			...current.filter((item) => item.id !== request.id),
			request,
		]);
		void approvals.refresh();
	}, [approvals]);
	const dismissSettledAction = useCallback(async (id: number) => {
		setSettledActions((current) => current.filter((item) => item.id !== id));
		await approvals.refresh();
	}, [approvals]);
	if (approvals.loading) return <p className="empty">Loading approvals…</p>;
	const failed =
		approvals.err === null ? null : <LoadFailed what="approvals" reason={approvals.err} onRetry={approvals.refresh} />;
	if (approvals.data === null) return failed;
	const programs = approvals.data.programs;
	const mail = approvals.data.mail;
	const actions = approvals.data.actions ?? [];
	const pendingActionIds = new Set(actions.map((request) => request.id));
	const settled = settledActions.filter((request) => !pendingActionIds.has(request.id));
	const serverTimeZone = approvals.data.serverTimeZone ?? "";
	if (programs.length === 0 && mail.length === 0 && actions.length === 0 && settled.length === 0) {
		return failed ?? <p className="empty">No pending approvals.</p>;
	}
	return (
		<div className="approval-list ap-list">
			{failed}
			{programs.map((proposal) => (
				<ProgramApprovalCard
					key={`p${proposal.id}`}
					token={token}
					proposal={proposal}
					onDone={approvals.refresh}
					layout="page"
					serverTimeZone={serverTimeZone}
				/>
			))}
			{mail.map((draft) => (
				<MailApprovalCard
					key={`m${draft.id}`}
					token={token}
					draft={draft}
					onDone={approvals.refresh}
					layout="page"
				/>
			))}
			{[...actions, ...settled].map((request) => (
				<ActionApprovalCard
					key={`a${request.id}`}
					token={token}
					request={request}
					onDone={() => dismissSettledAction(request.id)}
					onSettled={rememberSettledAction}
				/>
			))}
		</div>
	);
}

function useDecision<T extends AppMailDecisionResponse = AppApprovalDecisionResponse>(onDone: () => Promise<void>, name: string | null = null): {
	busy: boolean;
	result: T | null;
	err: string | null;
	run(action: () => Promise<T>): Promise<void>;
} {
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<T | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const run = useCallback(
		async (action: () => Promise<T>) => {
			setBusy(true);
			setErr(null);
			setResult(null);
			try {
				const res = await action();
				setResult(res);
				if (res.hookUrl !== undefined) revealHookUrl({
						url: res.hookUrl,
						name,
						...(res.programId === undefined ? {} : { programId: res.programId }),
					});
				if (res.status !== "form") await onDone();
			} catch (e) {
				setErr(e instanceof Error ? e.message : String(e));
			} finally {
				setBusy(false);
			}
		},
		[onDone, name],
	);
	return { busy, result, err, run };
}

export function ProgramApprovalCard({
	token,
	proposal,
	onDone,
	layout,
	children,
	serverTimeZone = "",
}: {
	token: string | null;
	proposal: AppProgramProposal;
	onDone: () => Promise<void>;
	layout?: "page";
	children?: ReactNode;
	serverTimeZone?: string;
}) {
	const candidate = proposal.candidate;
	const decision = useDecision(onDone, candidate?.name ?? null);
	const head = (
		<div className="op-item-head">
			<span className="op-item-title">
				{candidate === null
					? `Program proposal #${proposal.id} — ${proposal.kind === "create" ? "new" : "update"}`
					: proposal.kind === "create"
						? `New program “${candidate.name}”`
						: `Program “${candidate.name}” — update`}
			</span>
			<span className="pill pending">pending</span>
		</div>
	);
	const actions = (
		<>
			<div className="approval-actions">
				<button
					type="button"
					disabled={decision.busy || candidate === null}
					onClick={() =>
						void decision.run(() => decideProgramApproval(token, proposal.id, "approve"))
					}
				>
					Approve
				</button>
				<button
					type="button"
					className="danger"
					disabled={decision.busy}
					onClick={() =>
						void decision.run(() => decideProgramApproval(token, proposal.id, "reject"))
					}
				>
					Reject
				</button>
			</div>
			<DecisionResult decision={decision} />
		</>
	);
	const page = layout === "page";
	// On the page the facts move to the reason column, so the evidence shows
	// the program text alone.
	const Program = page ? CandidateBody : ProgramCandidateView;
	const evidence =
		candidate === null ? (
			<p className="error" role="alert">The target program is gone; approval will refuse.</p>
		) : (
			<>
				{proposal.changes !== null && (
					<ProgramChanges changes={proposal.changes} serverTimeZone={serverTimeZone} />
				)}
				{proposal.changes !== null ? (
					<details className="approval-full">
						<summary>Full program after approval</summary>
						<Program candidate={candidate} />
					</details>
				) : (
					<Program candidate={candidate} />
				)}
			</>
		);
	if (page) {
		// Reason on the left, evidence already open on the right; stacked on a
		// narrow pane with the evidence before the buttons.
		return (
			<div className="approval-card ap-page">
				<div className="ap-meta">
					{head}
					{candidate !== null && (
						<div className="approval-facts">
							<span>
								{proposal.kind === "create" ? "New program" : `Update to “${candidate.name}”`}
							</span>
							<span>Chat: <ChatName target={proposal.target} /></span>
							<CandidateFacts candidate={candidate} serverTimeZone={serverTimeZone} />
						</div>
					)}
				</div>
				<div className="ap-evidence">{evidence}</div>
				<div className="ap-actions">
					{children}
					{actions}
				</div>
			</div>
		);
	}
	return (
		<div className="approval-card">
			{head}
			{evidence}
			{children}
			{actions}
		</div>
	);
}

type Candidate = NonNullable<AppProgramProposal["candidate"]>;

type ZoneProps = { serverTimeZone?: string };

function CandidateBody({ candidate }: { candidate: Candidate }) {
	return (
		<div className="op-item-body">
			<strong>{candidate.name}</strong>
			<pre>{candidate.charter}</pre>
		</div>
	);
}

function CandidateFacts({ candidate, serverTimeZone = "" }: { candidate: Candidate } & ZoneProps) {
	return (
		<>
			{candidate.cron !== null && (
				<span>
					<Schedule cron={candidate.cron} serverTimeZone={serverTimeZone} />
				</span>
			)}
			{candidate.maxLatenessMinutes !== null && (
				<span>max {candidate.maxLatenessMinutes}m late</span>
			)}
			{candidate.hook && <span>webhook</span>}
			{candidate.mailFilter !== null && <span>mail {candidate.mailFilter}</span>}
			<span>
				Runs in: {candidate.runMode === "fresh" ? "Fresh chat each run" : "This chat"}
			</span>
		</>
	);
}

function ProgramCandidateView({
	candidate,
	serverTimeZone = "",
}: { candidate: Candidate } & ZoneProps) {
	return (
		<>
			<CandidateBody candidate={candidate} />
			<div className="approval-facts">
				<CandidateFacts candidate={candidate} serverTimeZone={serverTimeZone} />
			</div>
		</>
	);
}

function Schedule({ cron, serverTimeZone = "" }: { cron: string; serverTimeZone?: string }) {
	const words = cronWords(cron);
	const zone =
		serverTimeZone === "" ? null : <span className="cron-tz">{tzAbbrev(serverTimeZone)}</span>;
	return words === null ? (
		<>
			{cron}
			{zone !== null && <> {zone}</>}
		</>
	) : (
		<>
			{words}
			{zone !== null && <> {zone}</>} <span className="cron-raw">({cron})</span>
		</>
	);
}

/** Old → new for a single-line field; a schedule reads in words, cron beside it. */
function ChangeValues({ change, serverTimeZone = "" }: { change: AppProgramChange } & ZoneProps) {
	const show = (v: string) =>
		change.field === "cron" && v !== "none" ? (
			<Schedule cron={v} serverTimeZone={serverTimeZone} />
		) : (
			v
		);
	return (
		<div className="approval-change-values">
			<span className="old">{show(change.before)}</span>
			<span aria-hidden="true"> → </span>
			<span className="new">{show(change.after)}</span>
		</div>
	);
}

function ProgramChanges({ changes, serverTimeZone = "" }: { changes: AppProgramChange[] } & ZoneProps) {
	if (changes.length === 0) {
		return <p className="cap">No fields change — the update matches the running program.</p>;
	}
	return (
		<div className="approval-changes">
			<div className="cap">What changes</div>
			{changes.map((change) => (
				<div key={change.field} className="approval-change">
					<div className="approval-change-label">{change.label}</div>
					{change.lines === null ? (
						<ChangeValues change={change} serverTimeZone={serverTimeZone} />
					) : (
						<DiffView lines={change.lines} />
					)}
				</div>
			))}
		</div>
	);
}

export function MailApprovalCard({
	token,
	draft,
	onDone,
	layout,
	children,
}: {
	token: string | null;
	draft: AppMailDraft;
	onDone: () => Promise<void>;
	layout?: "page";
	children?: ReactNode;
}) {
	const decision = useDecision<AppMailDecisionResponse>(onDone);
	const sending = draft.status === "sending";
	const form = decision.result?.status === "form" ? decision.result : null;
	const formTitle = useRef<HTMLHeadingElement>(null);
	const formTitleId = useId();
	const sendButton = useRef<HTMLButtonElement>(null);
	const lastAction = useRef<AppMailDecisionInput["action"] | null>(null);
	useEffect(() => {
		if (decision.busy || sending) return;
		if (form !== null) formTitle.current?.focus();
		else if (lastAction.current === "answer") sendButton.current?.focus();
	}, [decision.busy, form, sending]);
	const act = (input: AppMailDecisionInput) => {
		if (decision.busy) return;
		lastAction.current = input.action;
		void decision.run(() => decideMailApproval(token, draft.id, input));
	};
	const head = (
		<div className="op-item-head">
			<span className="op-item-title">Mail draft #{draft.id}</span>
			<span className="pill pending">
				{sending ? "send outcome unresolved" : `expires ${ts(draft.expiresAt)}`}
			</span>
		</div>
	);
	const facts = (
		<div className="approval-facts">
			<span>From: {draft.from ?? "Gmail"}</span>
			<span>To: {draft.to.join(", ")}</span>
			{draft.cc.length > 0 && <span>Cc: {draft.cc.join(", ")}</span>}
			<span>Subject: {draft.subject || "(no subject)"}</span>
			{draft.replyToId !== null && <span>Reply to: {draft.replyToId}</span>}
		</div>
	);
	const body = <pre className="mail-body">{draft.body}</pre>;
	const actions = (
		<>
			{sending && (
				<p role="alert">
					This send may still be in progress or may have completed; {draft.sendCheck
						?? "verify delivery before cancelling or re-queuing"}.
					Cancelling an abandoned send does not prove it was unsent.
				</p>
			)}
			{form !== null && !sending ? (
				<section aria-labelledby={formTitleId}>
					<p className="cap">Gmail approval · send_message</p>
					<h3 id={formTitleId} tabIndex={-1} ref={formTitle}>{form.form.title}</h3>
					<Markdown text={form.form.message} allowNoteCards={false} />
					<div className="approval-actions">
						{form.form.choices.map(({ value, label }) => (
							<button
								key={value}
								type="button"
								className={value === "DENY_ONCE" ? "danger" : undefined}
								disabled={decision.busy}
								onClick={() => act({ action: "answer", formId: form.formId, choice: value })}
							>
								{label}
							</button>
						))}
					</div>
				</section>
			) : (
				<div className="approval-actions">
					<button
						ref={sendButton}
						type="button"
						disabled={sending || decision.busy}
						onClick={() => act({
							action: "send",
							...(draft.draftVersion === undefined ? {} : { draftVersion: draft.draftVersion }),
						})}
					>
						Send
					</button>
					<button
						type="button"
						className="danger"
						disabled={decision.busy}
						onClick={() => act({ action: "cancel" })}
					>
						Cancel
					</button>
				</div>
			)}
			<DecisionResult decision={decision} />
		</>
	);
	if (layout === "page") {
		return (
			<div className="approval-card ap-page">
				<div className="ap-meta">
					{head}
					{facts}
				</div>
				<div className="ap-evidence">{body}</div>
				<div className="ap-actions">
					{children}
					{actions}
				</div>
			</div>
		);
	}
	return (
		<div className="approval-card">
			{head}
			{facts}
			{body}
			{children}
			{actions}
		</div>
	);
}

function DecisionResult({
	decision,
}: {
	decision: {
		busy: boolean;
		result: AppMailDecisionResponse | null;
		err: string | null;
	};
}) {
	return (
		<>
			{decision.busy && <p className="cap" role="status">Working…</p>}
			{decision.err !== null && <p className="error" role="alert">{decision.err}</p>}
			{decision.result !== null && decision.result.status !== "form" && (
				<div role="status" className={`approval-result st-${decision.result.status}`}>
					{decision.result.message}
				</div>
			)}
		</>
	);
}
