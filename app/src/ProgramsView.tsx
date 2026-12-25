// The Programs page (design/app.md → Non-chat page layout, #183): a summary
// strip, pending approvals with their evidence open, programs as a table.
// Opening a program replaces the list with its detail and a back link.
import { useRef, useState } from "react";
import { ChatName } from "./ChatName.tsx";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import {
	SegmentedControl,
	SegmentedControlIndicator,
	SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { cssVars } from "./cssVars.ts";
import { cronWords } from "../../src/cron-words.ts";
import type { AppProgramMutationResponse } from "../../src/http/app-wire.ts";
import type {
	OperatorProgramItem,
	OperatorProgramRun,
	OperatorProgramRunOutcome,
} from "../../src/http/operator-wire.ts";
import { ApprovalsPanel, useApprovals } from "./Approvals.tsx";
import { deleteProgram, programHook, toggleProgram, updateProgram } from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { retireHookReveals, revealHookUrl } from "./hookReveals.tsx";
import { describe, KV, LoadFailed, ts, tzAbbrev, useReturnTo } from "./opsShared.tsx";
import { pathOfRoute } from "./routing.ts";
import { RemindersSection } from "./RemindersSection.tsx";
import { useLive } from "./useLive.tsx";

// The scheduler scans every 30 s (src/scheduler.ts TICK_MS); a program is
// only "late" once a few scans have passed its due time.
const LATE_AFTER_MS = 90_000;
const RECENT_RUNS = 5;

type RunTone = "neutral" | "active" | "reported" | "unconfirmed" | "warn" | "bad";

interface RunStatusView {
	label: string;
	tone: RunTone;
	problem: boolean;
}

const OUTCOME_WORDS: Record<OperatorProgramRunOutcome, string> = {
	done: "done",
	no_change: "no change",
	blocked: "blocked",
	needs_operator: "needs operator",
};

export function executionStatus(run: OperatorProgramRun): RunStatusView {
	switch (run.status) {
		case "starting":
			return { label: "starting", tone: "active", problem: false };
		case "submitted":
			return { label: "submitted", tone: "active", problem: false };
		case "submit_failed":
			return { label: "submit failed", tone: "bad", problem: true };
		case "skipped_late":
			return { label: "skipped (late)", tone: "warn", problem: true };
		case "turn_completed":
			return { label: "completed", tone: "neutral", problem: false };
		case "turn_failed":
			return { label: "turn failed", tone: "bad", problem: true };
		case "interrupted":
			return { label: "interrupted", tone: "warn", problem: true };
	}
}

export function reportedOutcome(run: OperatorProgramRun): RunStatusView | null {
	if (run.outcome === null) return null;
	const problem = run.outcome === "blocked" || run.outcome === "needs_operator";
	return {
		label: problem ? (run.outcome === "blocked" ? "blocked" : "needs you") : `reported ${OUTCOME_WORDS[run.outcome]}`,
		tone: problem ? "warn" : "reported",
		problem,
	};
}

export function runSummary(run: OperatorProgramRun): RunStatusView {
	const execution = executionStatus(run);
	if (execution.problem) return execution;
	const reported = reportedOutcome(run);
	if (run.status === "turn_completed") {
		if (reported !== null) return reported;
		return { label: "unconfirmed", tone: "unconfirmed", problem: true };
	}
	if (reported?.problem === true) return reported;
	return execution;
}

function runNote(run: OperatorProgramRun): string {
	switch (run.status) {
		case "starting":
			return "Starting the run.";
		case "submitted":
			return "Waiting for the turn to finish.";
		case "submit_failed":
			return "Could not submit the run to the conversation.";
		case "skipped_late":
			return "Skipped because it was beyond the lateness grace.";
		case "turn_completed":
			return "Goblin finished the turn without reporting a result.";
		case "turn_failed":
			return "The turn failed before completion.";
		case "interrupted":
			return "Interrupted before completion.";
	}
}

export type ProgramStatus =
	| { kind: "disabled" }
	| { kind: "late"; minutes: number }
	| { kind: "enabled" };

export function programStatus(p: OperatorProgramItem, now: number): ProgramStatus {
	if (!p.enabled) return { kind: "disabled" };
	if (p.cron !== null && p.nextRun !== null) {
		const overdue = now - Date.parse(p.nextRun);
		if (overdue > LATE_AFTER_MS) return { kind: "late", minutes: Math.floor(overdue / 60_000) };
	}
	return { kind: "enabled" };
}

/** The schedule in words, or how a program without one is triggered. */
export function triggerWords(p: OperatorProgramItem): string {
	if (p.cron !== null) return cronWords(p.cron) ?? p.cron;
	if (p.hasHook) return "Webhook";
	if (p.mailFilter !== null) return "On new mail";
	return "Manual";
}

/** Trigger words plus the zone the cron is evaluated in — the same zone the
 *  run-time columns render, so the two never read as different clocks. */
export function scheduleLabel(p: OperatorProgramItem, timeZone: string | undefined): string {
	const words = triggerWords(p);
	return p.cron === null || timeZone === undefined ? words : `${words} ${tzAbbrev(timeZone)}`;
}

function nextRun(p: OperatorProgramItem, timeZone: string): string {
	return p.enabled ? ts(p.nextRun, timeZone) : "—";
}

function lateness(p: OperatorProgramItem): string {
	if (p.cron === null) return "—";
	return p.maxLatenessMinutes === null ? "unlimited" : `${p.maxLatenessMinutes} min`;
}

function StatusPill({ status }: { status: ProgramStatus }) {
	switch (status.kind) {
		case "disabled":
			return <span className="pill">disabled</span>;
		case "late":
			return <span className="pill warn">late {status.minutes} min</span>;
		case "enabled":
			return <span className="pill on">enabled</span>;
	}
}

function RunPill({ view }: { view: RunStatusView }) {
	return <span className={`pill run-${view.tone}`}>{view.label}</span>;
}

export function ProgramsView({
	token,
	now = Date.now(),
	onOpenConversation,
}: {
	token: string | null;
	now?: number;
	onOpenConversation?: ((id: string) => void) | undefined;
}) {
	const { data, error, refresh } = useLive("programs");
	const approvals = useApprovals();
	const [openId, setOpenId] = useState<number | null>(null);
	const [returnTo, setReturnTo] = useReturnTo(openId);
	if (data === null)
		return (
			<div className="ops">
				{error !== null ? (
					<LoadFailed what="programs" reason={describe(error)} onRetry={refresh} />
				) : (
					<p className="empty">Loading…</p>
				)}
			</div>
		);
	const reload = () => void refresh();
	const timeZone = data.serverTimeZone;
	const open = data.programs.find((p) => p.id === openId) ?? null;
	if (open !== null) {
		return (
			<>
				{error !== null && <LoadFailed what="programs" reason={describe(error)} onRetry={refresh} />}
				<ProgramDetail
					token={token}
					program={open}
					now={now}
					timeZone={timeZone}
					onBack={() => {
						setReturnTo(openId);
						setOpenId(null);
					}}
					onChanged={reload}
					onOpenConversation={onOpenConversation}
				/>
			</>
		);
	}
	const waiting =
		(approvals.data?.programs.length ?? 0) +
		(approvals.data?.mail.length ?? 0) +
		(approvals.data?.actions?.length ?? 0);
	const enabled = data.programs.filter((p) => p.enabled).length;
	const late = data.programs.filter((p) => programStatus(p, now).kind === "late").length;
	const runViews = data.programs.map((p) => {
		const latest = p.recentRuns?.[0];
		return latest === undefined ? null : runSummary(latest);
	});
	const problems = runViews.filter((v) => v?.problem === true).length;
	const badRun = runViews.some((v) => v?.problem === true && v.tone === "bad");
	return (
		<div className="ops programs-page">
			{error !== null && <LoadFailed what="programs" reason={describe(error)} onRetry={refresh} />}
			<div className="sumstrip">
				<Tile n={waiting} label="awaiting approval" warn={waiting > 0} />
				<Tile n={`${enabled}/${data.programs.length}`} label="enabled" />
				<Tile n={late} label="late" warn={late > 0} />
				<Tile n={problems} label="run problems" bad={badRun} warn={problems > 0 && !badRun} />
			</div>
			<h2 className="ops-h2">Pending approvals ({waiting})</h2>
			<ApprovalsPanel token={token} approvals={approvals} />
			<RemindersSection token={token} now={now} />
			<h2 className="ops-h2">Programs ({data.programs.length})</h2>
			{data.programs.length === 0 ? (
				<p className="empty">No programs defined.</p>
			) : (
				<ProgramTable programs={data.programs} now={now} timeZone={timeZone} onOpen={setOpenId} returnTo={returnTo} />
			)}
		</div>
	);
}

function Tile({
	n,
	label,
	warn,
	bad,
}: {
	n: number | string;
	label: string;
	warn?: boolean;
	bad?: boolean;
}) {
	return (
		<div className={bad === true ? "sumtile bad" : warn === true ? "sumtile warn" : "sumtile"}>
			<b>{n}</b>
			<span>{label}</span>
		</div>
	);
}

const PROGRAM_COLS = cssVars({
	"--dt-cols":
		"minmax(0, 1.4fr) minmax(0, 1fr) 5rem 7.5rem 7.5rem 8rem 5rem",
});

function ProgramTable({
	programs,
	now,
	timeZone,
	onOpen,
	returnTo,
}: {
	programs: OperatorProgramItem[];
	now: number;
	timeZone: string;
	onOpen: (id: number) => void;
	returnTo: number | null;
}) {
	return (
		<div className="dtable" style={PROGRAM_COLS}>
			<div className="dt-head" aria-hidden="true">
				<span>Program</span>
				<span>Schedule</span>
				<span>Max lateness</span>
				<span>Last trigger</span>
				<span>Next run</span>
				<span>Latest execution</span>
				<span>Status</span>
			</div>
			{programs.map((p) => {
				const latest = p.recentRuns?.[0];
				const summary = latest === undefined ? null : runSummary(latest);
				return (
					<button
						type="button"
						className={
							summary?.problem === true ? `dt-row run-${summary.tone}` : "dt-row"
						}
						key={p.id}
						autoFocus={p.id === returnTo}
						onClick={() => onOpen(p.id)}
					>
						<span className="dt-cell dt-main">{p.name}<small>#{p.id}</small></span>
						<span className="dt-cell" data-label="Schedule">
							{scheduleLabel(p, timeZone)}
						</span>
						<span className="dt-cell dt-hide-m" data-label="Max lateness">{lateness(p)}</span>
						<span className="dt-cell" data-label="Last trigger">
							{p.lastRun === null ? "never" : ts(p.lastRun, timeZone)}
						</span>
						<span className="dt-cell" data-label="Next run">
							{nextRun(p, timeZone)}
						</span>
						<span className="dt-cell dt-run" data-label="Latest execution">
							{summary === null ? "—" : <RunPill view={summary} />}
						</span>
						<span className="dt-cell dt-status">
							<StatusPill status={programStatus(p, now)} />
						</span>
					</button>
				);
			})}
		</div>
	);
}

function ProgramDetail({
	token,
	program,
	now,
	timeZone,
	onBack,
	onChanged,
	onOpenConversation,
}: {
	token: string | null;
	program: OperatorProgramItem;
	now: number;
	timeZone: string;
	onBack: () => void;
	onChanged: () => void;
	onOpenConversation?: ((id: string) => void) | undefined;
}) {
	const [editing, setEditing] = useState(false);
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<AppProgramMutationResponse | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const [name, setName] = useState(program.name);
	const [charter, setCharter] = useState(program.charter);
	const [cron, setCron] = useState(program.cron ?? "");
	const [maxLateness, setMaxLateness] = useState(
		program.maxLatenessMinutes === null ? "" : String(program.maxLatenessMinutes),
	);
	const [mailFilter, setMailFilter] = useState(program.mailFilter ?? "");
	const [runMode, setRunMode] = useState(program.runMode);
	const appTarget = program.target.startsWith("app/");
	const confirm = useConfirm();
	const opened = useRef(program);

	const toggleEditor = () => {
		if (!editing) {
			opened.current = program;
			setName(program.name);
			setCharter(program.charter);
			setCron(program.cron ?? "");
			setMaxLateness(program.maxLatenessMinutes === null ? "" : String(program.maxLatenessMinutes));
			setMailFilter(program.mailFilter ?? "");
			setRunMode(program.runMode);
		}
		setEditing(!editing);
	};

	const run = async (action: () => Promise<AppProgramMutationResponse>) => {
		setBusy(true);
		setErr(null);
		setResult(null);
		try {
			const out = await action();
			setResult(out);
			if (out.hookUrl !== undefined) revealHookUrl({ url: out.hookUrl, name: program.name, programId: program.id });
			if (out.status === "deleted" || out.program?.hasHook === false) retireHookReveals(program.id);
			if (out.status === "deleted") onBack();
			if (out.status !== "error") onChanged();
		} catch (e) {
			setErr(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const save = async () => {
		const text = maxLateness.trim();
		const parsed = text === "" ? null : Number(text);
		if (parsed !== null && (!Number.isInteger(parsed) || parsed <= 0)) {
			setResult(null);
			setErr("max lateness must be a positive whole number of minutes");
			return;
		}
		const missing = name.trim() === "" ? "a name" : charter.trim() === "" ? "instructions" : null;
		if (missing !== null) {
			setResult(null);
			setErr(`the program needs ${missing}`);
			return;
		}
		const from = opened.current;
		const next = {
			name: name.trim(),
			charter,
			cron: cron.trim() === "" ? null : cron.trim(),
			maxLatenessMinutes: parsed,
			mailFilter: mailFilter.trim() === "" ? null : mailFilter.trim(),
		};
		const patch = {
			...(next.name === from.name ? {} : { name: next.name }),
			...(next.charter === from.charter ? {} : { charter: next.charter }),
			...(next.cron === from.cron ? {} : { cron: next.cron }),
			...(next.maxLatenessMinutes === from.maxLatenessMinutes
				? {}
				: { maxLatenessMinutes: next.maxLatenessMinutes }),
			...(next.mailFilter === from.mailFilter ? {} : { mailFilter: next.mailFilter }),
			...(appTarget && runMode !== from.runMode ? { runMode } : {}),
		};
		await run(async () => {
			const out = await updateProgram(token, program.id, patch);
			if (out.status === "updated") opened.current = { ...opened.current, ...patch };
			return out;
		});
	};

	const remove = async () => {
		if (
			!(await confirm.ask({
				message: `Delete program "${program.name}"?`,
				confirmLabel: "Delete",
				danger: true,
			}))
		)
			return;
		await run(() => deleteProgram(token, program.id));
	};

	const words = program.cron === null ? null : cronWords(program.cron);
	return (
		<div className="ops programs-page">
			<div className="ops-back">
				<button type="button" className="ghost" autoFocus onClick={onBack}>
					‹ Programs
				</button>
			</div>
			<div className="prog-title">
				<h2>{program.name} <small>#{program.id}</small></h2>
				<StatusPill status={programStatus(program, now)} />
			</div>
			<h2 className="ops-h2">Facts</h2>
			<div className="card prog-facts">
				<KV k="schedule" v={scheduleLabel(program, timeZone)} />
				{words !== null && program.cron !== null && <KV k="cron" v={program.cron} mono />}
				<KV k="max lateness" v={lateness(program)} />
				<KV
					k="last trigger"
					v={program.lastRun === null ? "never" : ts(program.lastRun, timeZone)}
				/>
				<KV k="next run" v={nextRun(program, timeZone)} />
				{program.lastSkippedAt !== null && (
					<KV
						k="last skip"
						v={`${ts(program.lastSkippedAt, timeZone)} — ${program.lastSkipReason ?? "skipped"}`}
					/>
				)}
				{program.hasHook && <KV k="hook" v="attached" mono />}
				{program.mailFilter !== null && <KV k="mail filter" v={program.mailFilter} mono />}
				<KV
					k="Runs in"
					v={program.runMode === "fresh" ? "a fresh chat each time" : "this chat"}
				/>
				<KV k="chat" v={<ChatName target={program.target} />} />
			</div>
			<RecentExecutions
				runs={program.recentRuns ?? []}
				timeZone={timeZone}
				onOpenConversation={onOpenConversation}
			/>
			<h2 className="ops-h2">Instructions</h2>
			{program.charter === "" ? (
				<p className="empty">No instructions.</p>
			) : (
				<div className="prose prog-charter">{program.charter}</div>
			)}
			<div className="approval-actions prog-actions">
				<button
					type="button"
					disabled={busy}
					onClick={() => void run(() => toggleProgram(token, program.id))}
				>
					{program.enabled ? "Disable" : "Enable"}
				</button>
				<button type="button" disabled={busy} onClick={toggleEditor}>
					{editing ? "Close editor" : "Edit"}
				</button>
				<button
					type="button"
					disabled={busy}
					onClick={() =>
						void run(() => programHook(token, program.id, program.hasHook ? "rotate" : "enable"))
					}
				>
					{program.hasHook ? "Rotate hook" : "Enable hook"}
				</button>
				{program.hasHook && (
					<button
						type="button"
						disabled={busy}
						onClick={() => void run(() => programHook(token, program.id, "disable"))}
					>
						Disable hook
					</button>
				)}
				<button
					type="button"
					className="danger"
					disabled={busy}
					onClick={() => void remove()}
				>
					Delete
				</button>
			</div>
			{editing && (
				<div className="program-editor prose">
					<label>
						Name
						<input value={name} onChange={(e) => setName(e.target.value)} />
					</label>
					<label>
						Instructions
						<textarea value={charter} onChange={(e) => setCharter(e.target.value)} rows={8} />
					</label>
					<label>
						Cron ({tzAbbrev(timeZone)})
						<input
							value={cron}
							onChange={(e) => setCron(e.target.value)}
							placeholder="blank clears the schedule"
						/>
					</label>
					<label>
						Max lateness minutes
						<input
							value={maxLateness}
							onChange={(e) => setMaxLateness(e.target.value)}
							placeholder="blank = unlimited"
						/>
					</label>
					<label>
						Mail filter
						<input
							value={mailFilter}
							onChange={(e) => setMailFilter(e.target.value)}
							placeholder="blank clears the filter"
						/>
					</label>
					{appTarget && (
						<Field>
							<FieldLabel>Runs in</FieldLabel>
							<SegmentedControl
								value={runMode}
								onValueChange={(next) => {
									if (next === "chat" || next === "fresh") setRunMode(next);
								}}
							>
								<SegmentedControlIndicator />
								<SegmentedControlItem value="fresh">Fresh chat each run</SegmentedControlItem>
								<SegmentedControlItem value="chat">This chat</SegmentedControlItem>
							</SegmentedControl>
						</Field>
					)}
					<div className="approval-actions">
						<button type="button" disabled={busy} onClick={() => void save()}>
							Save changes
						</button>
					</div>
				</div>
			)}
			{busy && <p className="cap" role="status">Working…</p>}
			{err !== null && <p className="error" role="alert">{err}</p>}
			{result !== null && (
				<div role="status" className={`approval-result st-${result.status}`}>
					{result.message}
				</div>
			)}
			{confirm.view}
		</div>
	);
}

function RecentExecutions({
	runs,
	timeZone,
	onOpenConversation,
}: {
	runs: OperatorProgramRun[];
	timeZone: string;
	onOpenConversation?: ((id: string) => void) | undefined;
}) {
	const recent = runs.slice(0, RECENT_RUNS);
	return (
		<>
			<h2 className="ops-h2">Recent executions</h2>
			<p className="prog-runs-note">
				The last {RECENT_RUNS} scheduled runs show how each turn ended and what Goblin reported.
			</p>
			{recent.length === 0 ? (
				<p className="empty">No executions recorded.</p>
			) : (
				<ol className="prog-runs">
					{recent.map((run) => {
						const execution = executionStatus(run);
						const reported = reportedOutcome(run);
						const runChat = run.conversationId;
						return (
							<li className="prog-run" key={run.id}>
								<div className="prog-run-head">
									<time className="prog-run-time" dateTime={run.scheduledFor}>
										{ts(run.scheduledFor, timeZone)}
									</time>
									<RunPill view={execution} />
									{runChat !== null && (
										<a
											className="prog-run-chat"
											href={pathOfRoute({ kind: "conversation", id: runChat })}
											onClick={(event) => {
												if (
													onOpenConversation === undefined ||
													event.metaKey ||
													event.ctrlKey ||
													event.shiftKey ||
													event.altKey ||
													event.button !== 0
												)
													return;
												event.preventDefault();
												onOpenConversation(runChat);
											}}
										>
											Open run chat
										</a>
									)}
								</div>
								{run.outcome !== null ? (
									<div
										className={
											reported?.problem === true
												? "prog-run-reported warn"
												: "prog-run-reported"
										}
									>
										<b>Goblin reported {OUTCOME_WORDS[run.outcome]}</b>
										{run.reason !== null && <span> — {run.reason}</span>}
									</div>
								) : (
									<div className="prog-run-note">{runNote(run)}</div>
								)}
								<div className="prog-run-meta">
									started {ts(run.startedAt, timeZone)} · updated{" "}
									{ts(run.updatedAt, timeZone)}
								</div>
							</li>
						);
					})}
				</ol>
			)}
		</>
	);
}
