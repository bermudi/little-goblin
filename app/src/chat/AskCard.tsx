import { useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { isComposing } from "@ui-sdk/core";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { closeAsk } from "../api.ts";
import { isObject } from "../../../src/narrow.ts";
import { ToolRun } from "../tools/mod.tsx";
import { useLive, useLiveStore } from "../useLive.tsx";

export function AskCard({
	part,
	onAction,
	busy,
	token,
}: {
	part: ToolUIPart | DynamicToolUIPart;
	onAction?: ((text: string) => void | Promise<boolean>) | undefined;
	busy: boolean;
	token: string | null;
}) {
	const input: Record<string, unknown> = isObject(part.input) ? part.input : {};
	const output =
		part.state === "output-available" && isObject(part.output) ? part.output : null;
	if (part.state === "input-streaming" || part.state === "input-available") {
		return <div className="ask-card ask-skeleton" aria-hidden="true" />;
	}
	if (part.state === "output-error" || typeof input.question !== "string" || typeof output?.id !== "number") {
		return <ul className="ask-tool-error"><ToolRun part={part} /></ul>;
	}
	const options = Array.isArray(input.options)
		? input.options.filter((option): option is string => typeof option === "string")
		: [];
	const context = typeof input.context === "string" && input.context.trim() !== ""
		? input.context
		: undefined;
	return (
		<OperatorQuestionCard
			id={output.id}
			question={input.question}
			options={options}
			onAction={onAction}
			busy={busy}
			token={token}
			{...(context !== undefined ? { context } : {})}
		/>
	);
}

export function OperatorQuestionCard({
	id,
	question,
	options,
	context,
	onAction,
	busy,
	token,
	label = "Question from Goblin",
	heading,
}: {
	id: number;
	question: string;
	options?: readonly string[];
	context?: string;
	onAction?: ((text: string) => void | Promise<boolean>) | undefined;
	busy?: boolean;
	token: string | null;
	label?: string;
	heading?: string;
}) {
	const live = useLive("attention");
	const store = useLiveStore();
	const [error, setError] = useState(false);
	const [answer, setAnswer] = useState("");
	const closing = useRef(false);
	const answered = useRef<string | null>(null);
	const [sending, setSending] = useState(false);
	const itemId = `ask:${id}`;
	const isOpen = live.data?.items.some((item) => item.id === itemId) ?? false;
	const known = live.data !== null && live.error === null;
	const blocked = busy === true || sending || !known;
	const trimmedAnswer = answer.trim();
	const close = async (by: "tap" | "dismiss", label?: string) => {
		if (closing.current) return;
		closing.current = true;
		setSending(true);
		setError(false);
		try {
			if (by === "tap" && label !== undefined && answered.current !== label) {
				if ((await onAction?.(`[ask] ${question} → ${label}`)) === false) return;
				answered.current = label;
			}
			await closeAsk(token, id, by);
			await store.refresh("attention");
		} catch {
			setError(true);
		} finally {
			closing.current = false;
			setSending(false);
		}
	};
	const submitAnswer = () => {
		if (blocked || trimmedAnswer === "") return;
		void close("tap", trimmedAnswer);
	};
	const onAnswerKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Enter" || isComposing(event)) return;
		event.preventDefault();
		submitAnswer();
	};
	return (
		<div className={`ask-card${isOpen ? "" : " closed"}`} role="group" aria-label={label}>
			{heading !== undefined && <strong>{heading}</strong>}
			{context !== undefined && <div className="ask-context">{context}</div>}
			<div className="ask-question">{question}</div>
			{isOpen ? (
				<>
					{options !== undefined && options.length > 0 && (
						<div className="ui-choice-row">
							{options.map((option) => (
								<button key={option} className="ui-choice" disabled={busy || sending || !known} onClick={() => void close("tap", option)}>
									{option}
								</button>
							))}
						</div>
					)}
					{onAction !== undefined && (
						<form className="ask-answer" onSubmit={(event) => {
							event.preventDefault();
							submitAnswer();
						}}>
							<input
								type="text"
								className="ui-input"
								aria-label="Your answer"
								placeholder={options !== undefined && options.length > 0 ? "Or type your answer" : "Type your answer"}
								maxLength={2000}
								value={answer}
								onChange={(event) => setAnswer(event.target.value)}
								onKeyDown={onAnswerKeyDown}
							/>
							<button type="submit" className="ask-send" disabled={blocked || trimmedAnswer === ""}>Send</button>
						</form>
					)}
					<button className="ask-dismiss" disabled={sending} onClick={() => void close("dismiss")}>No answer needed</button>
				</>
			) : known ? (
				<div className="ask-closed">Closed</div>
			) : (
				options !== undefined && options.length > 0 && (
					<div className="ui-choice-row">
						{options.map((option) => <button key={option} className="ui-choice" disabled>{option}</button>)}
					</div>
				)
			)}
			{error && <div className="ask-error" role="alert">Couldn't close the question. Try again.</div>}
		</div>
	);
}
