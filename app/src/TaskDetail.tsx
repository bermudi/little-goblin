import { Children, cloneElement, isValidElement, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Check, ChevronDown, ChevronLeft, MessageSquare } from "lucide-react";
import type { AppConversationListItem, AppNote, AppNoteSummary } from "../../src/http/app-wire.ts";
import { checklistDetail, flatTaskLine, taskProseInline, taskProseMarkdown } from "../../src/note-checklist.ts";
import type { Route } from "./routing.ts";
import type { ChecklistDetail, ChecklistStep, TaskProseInline } from "../../src/note-checklist.ts";
import { headOf } from "../../src/text-head.ts";
import { getNote, NoteConflictError, patchNote } from "./api.ts";
import { inline as renderInline, inlineLinkHref, labelsIn, Markdown, previewLink, previewLinkContext } from "./markdown.tsx";
import { relTime } from "./opsShared.tsx";
import { useLiveStoreOrNull } from "./useLive.tsx";
import { useUndoToast } from "./undoToast.tsx";

const PROSE_COLLAPSED = 230;
const PROSE_RENDER_MAX = 20_000;
const MAX_STEPS_RENDERED = 40;
const STEP_LABEL_MAX = 500;
const CONTROL_TEXT_MAX = 120;
const TOAST_TEXT_MAX = 120;

function stepLabelText(text: string): string {
	return flatTaskLine(text) || text.replace(/\s+/g, " ").trim();
}

interface ProsePreview extends TaskProseInline {
	namedLink?: { href: string; label: string; limit: number };
}

function clipLabel(label: ReactNode, remaining: number): ReactNode {
	function clip(children: ReactNode): ReactNode {
		return Children.map(children, (node) => {
			if (remaining <= 0) return null;
			if (typeof node === "string") {
				const visible = headOf(node, remaining);
				remaining -= node.length;
				return visible;
			}
			if (isValidElement<{ children?: ReactNode }>(node)) {
				return cloneElement(node, {}, clip(node.props.children));
			}
			return node;
		});
	}
	return clip(label);
}

function tokenLabel(token: TaskProseInline["tokens"][number]): string {
	return token === null ? "" : typeof token === "string" ? token : (token.label ?? token.href);
}

function longLinkPreview(text: string, limit: number): ProsePreview | null {
	const bounded = headOf(text, PROSE_RENDER_MAX).trimStart();
	const parsed = taskProseInline(bounded, limit);
	const boundary = parsed.boundary ?? limit;
	const bracket = parsed.text.lastIndexOf("[", boundary - 1);
	if (bracket >= 0) {
		const { source, closing, named } = previewLinkContext(parsed.text, bracket);
		if (named && !/\s/.test(parsed.text.slice(named.end, boundary))) {
			const prefix = source.slice(0, named.start);
			const tail = source.slice(named.end);
			const room = limit - labelsIn(prefix, parsed.tokens.map(tokenLabel)).length;
			const punctuation = /^[\p{P}~]*$/u.test(tail) && tail.length < room ? tail : "";
			const suffix = punctuation + closing;
			const available = Math.max(1, room - suffix.length);
			const href = inlineLinkHref(named.href, parsed.tokens);
			return {
				text: prefix + `\uE000${parsed.tokens.length}\uE001` + suffix,
				tokens: parsed.tokens,
				namedLink: { href, label: named.label, limit: available },
			};
		}
	}
	const start = bounded.search(/<?https?:\/\//i);
	if (start < 0 || start >= limit) return null;
	const word = bounded.slice(start).split(/\s/, 1)[0] ?? "";
	const first = bounded.slice(0, start + word.length);
	const exceedsCap = text.length > PROSE_RENDER_MAX && bounded === first;
	if (first.length <= limit && !exceedsCap) return null;
	const marker = "\uE0000\uE001";
	const code = first.slice(0, start).match(/`/g);
	if (code && code.length % 2 === 1) {
		const open = first.lastIndexOf("`", start);
		return {
			text: first.slice(0, open + 1) + marker + "`",
			tokens: [headOf(first.slice(open + 1), limit - open - 1) + "…"],
		};
	}
	if (exceedsCap) {
		return { text: marker, tokens: [headOf(first.replace(/<(?=https?:\/\/)/i, ""), limit) + "…"] };
	}
	const saved = parsed.tokens.findIndex((token) => token !== null && typeof token === "object");
	const savedMarker = `\uE000${saved}\uE001`;
	const savedAt = saved < 0 ? -1 : parsed.text.indexOf(savedMarker);
	const bareAt = parsed.text.search(/https?:\/\//i);
	const useSaved = savedAt >= 0 && (bareAt < 0 || savedAt < bareAt);
	const at = useSaved ? savedAt : bareAt;
	if (at < 0 || at >= limit) return null;
	const { source, closing } = previewLinkContext(parsed.text, at);
	const prefix = source.slice(0, at);
	const token = parsed.tokens[saved];
	const link = useSaved && token && typeof token === "object"
		? { href: token.href, label: token.href, end: savedMarker.length }
		: previewLink(source.slice(at), "start");
	if (!link) return null;
	const tail = source.slice(prefix.length + link.end);
	const room = limit - prefix.length - closing.length;
	if (room <= 0) return null;
	const suffix = /^[\p{P}~]*$/u.test(tail) && tail.length < room ? tail + closing : closing;
	const href = useSaved ? link.href : inlineLinkHref(link.href, parsed.tokens);
	const available = limit - prefix.length - suffix.length;
	parsed.text = prefix + `\uE000${parsed.tokens.length}\uE001` + suffix;
	parsed.tokens.push({ href, label: headOf(href, available) + "…" });
	return parsed;
}

function proseInline(text: string, expanded: boolean): ProsePreview {
	const limit = expanded ? PROSE_RENDER_MAX : PROSE_COLLAPSED;
	if (text.length <= limit) return taskProseInline(text);

	const head = headOf(text, limit);
	if (/https?:\/\/|\[/i.test(head)) {
		const preview = longLinkPreview(text, limit);
		if (preview) return preview;
	}
	const cut = head.replace(/\s\S*$/, "").trimEnd();
	const parsed = taskProseInline(cut || head.trimEnd());
	const trailing = previewLink(parsed.text, "end");
	if (trailing) {
		const href = inlineLinkHref(trailing.href, parsed.tokens);
		const punctuation = parsed.text.slice(trailing.start + trailing.href.length);
		parsed.text = `${parsed.text.slice(0, trailing.start)}\uE000${parsed.tokens.length}\uE001${punctuation}`;
		parsed.tokens.push({ href });
	}
	parsed.text += "…";
	return parsed;
}

function stepDisplay(text: string): { label: string; truncated: boolean } {
	const line = stepLabelText(text);
	const label = headOf(line, STEP_LABEL_MAX).trim();
	return { label, truncated: line.length > label.length };
}

export function useTaskActions(token: string | null) {
	const live = useLiveStoreOrNull();
	const toast = useUndoToast();
	const [pending, setPending] = useState<string | null>(null);
	const [error, setError] = useState<{ noteId: string; message: string } | null>(null);

	const undoBody = async (id: string, body: string, rev: number, stateRev: number) => {
		setError(null);
		try {
			await patchNote(token, id, { body }, { ifMatch: rev, expectedStateRev: stateRev });
		} catch (err) {
			setError({
				noteId: id,
				message: err instanceof NoteConflictError
					? "The note changed. Open it to undo this item."
					: "Couldn't undo. Check the note.",
			});
		} finally {
			await live?.refresh("notes");
		}
	};

	const setStepDone = async (input: {
		id: string;
		stateRev: number;
		offset: number;
		label: string;
		done: boolean;
	}): Promise<void> => {
		if (pending !== null) return;
		const key = `${input.id}:${input.offset}`;
		setPending(key);
		setError(null);
		try {
			const { data } = await getNote(token, input.id);
			if (data.stateRev !== input.stateRev) throw new NoteConflictError(data);
			const mark = data.body.charAt(input.offset);
			const currentDone = mark !== " ";
			const bracket = data.body.slice(input.offset - 1, input.offset + 2);
			if (!/^\[[ xX]\]$/.test(bracket) || currentDone === input.done) throw new NoteConflictError(data);
			const body = data.body.slice(0, input.offset) + (input.done ? "x" : " ") + data.body.slice(input.offset + 1);
			const saved = await patchNote(
				token,
				input.id,
				{ body },
				{ ifMatch: data.rev, expectedStateRev: data.stateRev },
			);
			const original = data.body;
			toast.show({
				message: `${input.done ? "Done" : "Reopened"} · ${headOf(input.label, TOAST_TEXT_MAX).trim() || "step"}`,
				undo: () => void undoBody(input.id, original, saved.data.rev, saved.data.stateRev),
			});
		} catch (err) {
			setError({
				noteId: input.id,
				message: err instanceof NoteConflictError
					? "The note changed. Check the list and try again."
					: "Couldn't confirm this item. Check the note.",
			});
		} finally {
			await live?.refresh("notes");
			setPending(null);
		}
	};

	return { pending, error, setStepDone, toastView: toast.view };
}

export type TaskActions = ReturnType<typeof useTaskActions>;

function LongProse({
	text,
	className,
	onOpenNote,
}: {
	text: string;
	className: string;
	onOpenNote: () => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const long = text.length > PROSE_COLLAPSED;
	const beyondMax = text.length > PROSE_RENDER_MAX;
	const inline = useMemo(() => {
		const parsed = proseInline(text, expanded);
		const chipLabels = parsed.tokens.map(tokenLabel);
		const chips = parsed.tokens.map((token, index) => {
			if (token === null) return <br />;
			if (typeof token === "string") return token;
			return <a href={token.href} target="_blank" rel="noreferrer">{chipLabels[index]}</a>;
		});
		if (parsed.namedLink) {
			const { href, label, limit } = parsed.namedLink;
			const content = renderInline(label, undefined, chips, chipLabels, true);
			chips.push(<a href={href} target="_blank" rel="noreferrer">{clipLabel(content, limit)}…</a>);
		}
		return { text: parsed.text, chips, chipLabels };
	}, [text, expanded]);
	return (
		<div className={className}>
			<Markdown
				text={inline.text}
				allowNoteCards={false}
				{...(inline.chips.length === 0 ? {} : { chips: inline.chips, chipLabels: inline.chipLabels })}
			/>
			{long && (
				<div className="task-detail-prose-actions">
					<button
						type="button"
						className="link"
						aria-expanded={expanded}
						onClick={() => setExpanded((value) => !value)}
					>
						{expanded ? "Show less" : "Show more"}
					</button>
					{expanded && beyondMax && (
						<button type="button" className="link" onClick={onOpenNote}>
							Open note for the rest
						</button>
					)}
				</div>
			)}
		</div>
	);
}

export interface TaskDetailReplyInput {
	title: string;
	stepText: string | null;
	linkedChat: string | null;
}

export interface TaskDetailProps {
	note: AppNoteSummary;
	actions: TaskActions;
	token: string | null;
	conversations: readonly AppConversationListItem[];
	openConversationId?: string | null;
	route?: Route | undefined;
	initialSelectedOffset?: number | null;
	sharePending?: boolean;
	littleGoblin?: boolean;
	onBack: () => void;
	onOpenNote: (id: string) => void;
	onOpenChat: (id: string, historicalRolling?: boolean) => void;
	onReply: (input: TaskDetailReplyInput) => Promise<boolean | void> | boolean | void;
}

export function TaskDetail({
	note,
	actions,
	token,
	conversations,
	openConversationId = null,
	route,
	initialSelectedOffset = null,
	sharePending = false,
	littleGoblin = false,
	onBack,
	onOpenNote,
	onOpenChat,
	onReply,
}: TaskDetailProps) {
	const live = useLiveStoreOrNull();
	const { pending, setStepDone } = actions;
	const [full, setFull] = useState<AppNote | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(true);
	const [attempt, setAttempt] = useState(0);
	const [selection, setSelection] = useState({ stateRev: note.stateRev, offset: initialSelectedOffset });
	const selectedOffset = selection.stateRev === note.stateRev ? selection.offset : null;
	const [replyBusy, setReplyBusy] = useState(false);
	const [replyError, setReplyError] = useState<string | null>(null);
	const headingRef = useRef<HTMLHeadingElement | null>(null);
	const requestedRoll = useRef<string | null>(null);
	const openConversationSeq = useRef(0);
	const openVerifiedRoll = useEffectEvent((id: string) => onOpenChat(id, true));

	useEffect(() => {
		headingRef.current?.focus({ preventScroll: true });
	}, []);

	useLayoutEffect(() => () => {
		openConversationSeq.current += 1;
		requestedRoll.current = null;
	}, [route, openConversationId]);

	useEffect(() => {
		let active = true;
		const roll = requestedRoll.current;
		const rollConversationSeq = openConversationSeq.current;
		requestedRoll.current = null;
		setRefreshing(true);
		setLoadError(null);
		getNote(token, note.id).then(
			({ data }) => {
				if (!active) return;
				setRefreshing(false);
				const sameOwner = (data.botId ?? null) === (note.botId ?? null);
				const sameRevision = data.id === note.id && data.rev === note.rev && data.stateRev === note.stateRev;
				if (!sameOwner || !sameRevision) {
					setLoadError("This checklist changed. Retry to load the latest revision.");
					void live?.refresh("notes");
					return;
				}
				setFull(data);
				if (
					roll !== null &&
					rollConversationSeq === openConversationSeq.current &&
					data.lastChat === roll &&
					data.lastChatRolling &&
					data.archivedAt === null
				) {
					openVerifiedRoll(roll);
				}
			},
			() => {
				if (!active) return;
				setRefreshing(false);
				setLoadError("Couldn't load this checklist.");
			},
		);
		return () => {
			active = false;
		};
	}, [token, note.id, note.rev, note.stateRev, note.botId, attempt, live]);

	const ownerMatches = full !== null && (full.botId ?? null) === (note.botId ?? null);
	const revisionMatches = full !== null && full.id === note.id && full.rev === note.rev && full.stateRev === note.stateRev;
	const stale = refreshing || loadError !== null || !ownerMatches || !revisionMatches;
	const { steps, intro, updates } = useMemo<ChecklistDetail>(
		() => (full === null ? { steps: [], intro: "", updates: "" } : checklistDetail(full.body)),
		[full],
	);
	const prose = useMemo(() => {
		const contexts = new Map<number, string>();
		for (const step of steps) {
			if (step.context === undefined) continue;
			const text = taskProseMarkdown(step.context);
			if (text.trim() !== "") contexts.set(step.offset, text);
		}
		const shownIntro = intro === "" ? "" : taskProseMarkdown(intro);
		const shownUpdates = updates === "" ? "" : taskProseMarkdown(updates);
		return {
			intro: shownIntro.trim() === "" ? "" : shownIntro,
			updates: shownUpdates.trim() === "" ? "" : shownUpdates,
			contexts,
		};
	}, [steps, intro, updates]);
	const openSteps = useMemo(() => steps.filter((step) => !step.done), [steps]);
	const doneSteps = useMemo(() => steps.filter((step) => step.done), [steps]);
	const selectedStep = stale || selectedOffset === null
		? null
		: openSteps.find((step) => step.offset === selectedOffset) ?? null;
	const lastChat = stale ? undefined : full?.lastChat;
	const linkedConversation = lastChat === undefined ? undefined : conversations.find((chat) => chat.id === lastChat);
	const linkedChat = linkedConversation?.archivedAt === null ? linkedConversation : undefined;
	const historicalRolling = littleGoblin && !linkedConversation && full?.lastChatRolling && full.archivedAt === null
		? lastChat
		: undefined;
	const actionError = actions.error?.noteId === note.id ? actions.error.message : null;
	const shownError = loadError ?? actionError;
	const title = stale ? note.title : full.title;
	const shownOpen = openSteps.slice(0, MAX_STEPS_RENDERED);
	const shownDone = doneSteps.slice(0, MAX_STEPS_RENDERED);
	const replyDisabled = stale || full === null || pending !== null || replyBusy || sharePending;

	const retry = () => setAttempt((value) => value + 1);
	const openChat = () => {
		if (linkedChat) onOpenChat(linkedChat.id);
		else if (historicalRolling) {
			requestedRoll.current = historicalRolling;
			retry();
		}
	};

	async function toggleStep(step: ChecklistStep, done: boolean) {
		if (full === null || stale || pending !== null) return;
		await setStepDone({
			id: full.id,
			stateRev: full.stateRev,
			offset: step.offset,
			label: stepLabelText(step.text),
			done,
		});
	}

	async function sendReply() {
		if (replyDisabled || full === null) return;
		setReplyError(null);
		setReplyBusy(true);
		try {
			const accepted = await onReply({
				title: full.title,
				stepText: selectedStep?.text ?? null,
				linkedChat: linkedChat?.id ?? null,
			});
			if (accepted === false) setReplyError("Couldn't start a reply. Try again.");
		} catch {
			setReplyError("Couldn't start a reply. Try again.");
		} finally {
			setReplyBusy(false);
		}
	}

	function stepCheckbox(step: ChecklistStep) {
		const key = `${note.id}:${step.offset}`;
		const busy = pending === key;
		const label = headOf(stepLabelText(step.text), CONTROL_TEXT_MAX).trim() || "step";
		const actionLabel = step.done ? `Reopen ${label}` : `Complete ${label}`;
		return (
			<Checkbox
				aria-label={actionLabel}
				checked={busy ? !step.done : step.done}
				readOnly={pending !== null || stale}
				onCheckedChange={() => void toggleStep(step, !step.done)}
			>
				<CheckboxIndicator><Check size={13} aria-hidden="true" /></CheckboxIndicator>
			</Checkbox>
		);
	}

	function stepLabel(step: ChecklistStep) {
		const { label, truncated } = stepDisplay(step.text);
		const text = truncated ? `${label}…` : label;
		const context = prose.contexts.get(step.offset);
		return (
			<div className="task-step-body">
				{step.done ? (
					<span className="task-step-label">{text}</span>
				) : (
					<button
						type="button"
						className="task-step-label"
						aria-pressed={selectedOffset === step.offset}
						disabled={stale}
						onClick={() => setSelection({
							stateRev: note.stateRev,
							offset: selectedOffset === step.offset ? null : step.offset,
						})}
					>
						{text}
					</button>
				)}
				{truncated && (
					<button type="button" className="link task-step-more" onClick={() => onOpenNote(note.id)}>
						Open note for the full step
					</button>
				)}
				{context !== undefined && (
					<LongProse
						text={context}
						className="task-step-context"
						onOpenNote={() => onOpenNote(note.id)}
					/>
				)}
			</div>
		);
	}

	return (
		<div className="task-detail">
			<div className="task-detail-bar">
				<button type="button" className="task-detail-back" aria-label="Back to Activity" onClick={onBack}>
					<ChevronLeft size={17} aria-hidden="true" />
					<span>Activity</span>
				</button>
				<button type="button" className="task-detail-open-note" onClick={() => onOpenNote(note.id)}>
					Open note
				</button>
			</div>
			<div className="task-detail-scroll">
				<h2 className="task-detail-title" ref={headingRef} tabIndex={-1}>{title}</h2>
				{full !== null && ownerMatches && prose.intro !== "" && (
					<LongProse text={prose.intro} className="task-detail-intro" onOpenNote={() => onOpenNote(note.id)} />
				)}
				{full !== null && ownerMatches && (
					<div className="task-detail-meta">
						<span>
							{steps.length > 0 ? `${doneSteps.length} of ${steps.length} done · ` : ""}
							Updated {relTime(full.updatedAt)}
						</span>
						{(linkedChat || historicalRolling) && (
							<button type="button" className="link task-detail-chat" onClick={openChat}>
								Open chat
							</button>
						)}
					</div>
				)}
				{shownError !== null && (
					<div className="task-detail-error error" role="alert">
						<span>{shownError}</span>
						{loadError !== null && (
							<button type="button" className="link" onClick={retry}>Retry</button>
						)}
					</div>
				)}
				{full === null && loadError === null && <p className="empty">Loading checklist…</p>}
				{full !== null && ownerMatches && (
					<>
						{openSteps.length > 0 && (
							<ul className="task-steps" aria-label="Open steps">
								{shownOpen.map((step) => (
									<li key={step.offset} className="task-step">
										{stepCheckbox(step)}
										{stepLabel(step)}
									</li>
								))}
							</ul>
						)}
						{openSteps.length > MAX_STEPS_RENDERED && (
							<button type="button" className="link task-detail-more" onClick={() => onOpenNote(note.id)}>
								Open note for all {openSteps.length} open steps
							</button>
						)}
						{doneSteps.length > 0 && (
							<Collapsible className="task-detail-done">
								<CollapsibleTrigger className="task-detail-done-trigger">
									<span>{doneSteps.length} completed {doneSteps.length === 1 ? "step" : "steps"}</span>
									<ChevronDown size={16} aria-hidden="true" />
								</CollapsibleTrigger>
								<CollapsiblePanel className="task-detail-done-panel">
									<ul className="task-steps task-steps-done" aria-label="Completed steps">
										{shownDone.map((step) => (
											<li key={step.offset} className="task-step task-step-done">
												{stepCheckbox(step)}
												{stepLabel(step)}
											</li>
										))}
									</ul>
									{doneSteps.length > MAX_STEPS_RENDERED && (
										<button type="button" className="link task-detail-more" onClick={() => onOpenNote(note.id)}>
											Open note for all {doneSteps.length} completed steps
										</button>
									)}
								</CollapsiblePanel>
							</Collapsible>
						)}
						{prose.updates !== "" && (
							<LongProse
								text={prose.updates}
								className="task-detail-update"
								onOpenNote={() => onOpenNote(note.id)}
							/>
						)}
					</>
				)}
			</div>
			<div className="task-detail-footer">
				{replyError !== null && (
					<p className="error task-detail-reply-error" role="alert">{replyError}</p>
				)}
				<button
					type="button"
					className="task-detail-reply"
					disabled={replyDisabled}
					title={sharePending ? "Finish the pending share first." : undefined}
					onClick={() => void sendReply()}
				>
					<MessageSquare size={15} aria-hidden="true" />
					<span>{selectedStep !== null ? "Reply about step" : "Reply to task"}</span>
				</button>
			</div>
			{actions.toastView}
		</div>
	);
}
