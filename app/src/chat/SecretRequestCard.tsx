import { useEffect, useRef, useState } from "react";
import type { DynamicToolUIPart, ToolUIPart } from "ai";
import { Button } from "@ui-sdk/react/button";
import type { AppTaskSecretResponse, AppTaskSecretWrongChat } from "../../../src/http/app-wire.ts";
import { ApiError, decideTaskSecret, getTaskSecret } from "../api.ts";
import { isObject } from "../../../src/narrow.ts";
import { ToolRun } from "../tools/mod.tsx";
import { useLive, useLiveStore } from "../useLive.tsx";

type State = AppTaskSecretResponse["state"] | AppTaskSecretWrongChat["code"];

function isWrongChat(error: unknown): boolean {
	if (!(error instanceof ApiError) || error.status !== 403) return false;
	const data = error.data;
	return typeof data === "object" && data !== null && "code" in data && data.code === "other-chat";
}

export function SecretRequestCard({ part, token, conversationId }: {
	part: ToolUIPart | DynamicToolUIPart;
	token: string | null;
	conversationId: string | null;
}) {
	if (part.state === "input-streaming" || part.state === "input-available") {
		return <div className="ask-card ask-skeleton" aria-hidden="true" />;
	}
	const input: Record<string, unknown> | null = isObject(part.input) ? part.input : null;
	const output =
		part.state === "output-available" && isObject(part.output) ? part.output : null;
	if (typeof input?.name !== "string" || typeof output?.id !== "string") {
		return <ul className="ask-tool-error"><ToolRun part={part} /></ul>;
	}
	return <SecretForm key={`${conversationId ?? ""}:${output.id}`} id={output.id} name={input.name} token={token} conversationId={conversationId} />;
}

function SecretForm({ id, name, token, conversationId }: {
	id: string;
	name: string;
	token: string | null;
	conversationId: string | null;
}) {
	const live = useLive("attention");
	const store = useLiveStore();
	const attention = live.data?.items.find((item) => item.id === `task-secret:${id}` && item.conversationId === conversationId)?.detail;
	const input = useRef<HTMLInputElement>(null);
	const inFlight = useRef(false);
	const [state, setState] = useState<State | null>(conversationId === null ? "dismissed" : null);
	const [candidates, setCandidates] = useState<AppTaskSecretResponse["candidates"]>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [loadFailed, setLoadFailed] = useState(false);
	const [retry, setRetry] = useState(0);
	useEffect(() => {
		if (busy || conversationId === null) return;
		const controller = new AbortController();
		void getTaskSecret(token, conversationId, id, controller.signal).then(
			(result) => {
				if (controller.signal.aborted) return;
				setLoadFailed(false);
				setState(result.state);
			},
			(err: unknown) => {
				if (controller.signal.aborted) return;
				if (isWrongChat(err)) {
					setLoadFailed(false);
					setState("other-chat");
					return;
				}
				const missing = err instanceof ApiError && err.status === 404;
				setLoadFailed(!missing);
				setState(missing ? "dismissed" : null);
			},
		);
		return () => controller.abort();
	}, [token, id, conversationId, attention, busy, retry]);
	const decide = async (action: "submit" | "dismiss" | "list" | "choose", candidateId = "") => {
		if (inFlight.current || conversationId === null || (state !== "open" && state !== "uncertain")) return;
		const field = input.current;
		const value = action === "submit" ? field?.value ?? "" : "";
		if (action === "submit" && value.trim() === "") {
			setError("Enter an API key.");
			return;
		}
		if (field !== null) field.value = "";
		inFlight.current = true;
		setBusy(true);
		setCandidates(undefined);
		setError(null);
		try {
			const result = await decideTaskSecret(token, conversationId, id, action === "submit"
				? { action, value } : action === "choose" ? { action, candidateId } : { action });
			setCandidates(result.candidates);
			setState(result.state);
			if (result.state === "open" && result.candidates === undefined) setError("Request still open. Please try again.");
		} catch (err) {
			if (isWrongChat(err)) {
				setState("other-chat");
				return;
			}
			const status = err instanceof ApiError ? err.status : 0;
			setError(status === 503
				? "Proton Pass is unavailable. Check the Goblin agent session and vault setup."
				: status === 409 ? "The item changed or Proton Pass is busy. Please try again."
				: status === 413 || status === 422 ? "Enter a non-empty API key up to 4,096 characters."
				: "Couldn't confirm the result. Check the request or Proton Pass before trying again.");
			setState(null);
		} finally {
			inFlight.current = false;
			setBusy(false);
			void store.refresh("attention");
		}
	};
	return (
		<div className={`ask-card secret-request${state === "dismissed" || state === "saved" || state === "other-chat" ? " closed" : ""}`} role="group" aria-label="Private API key request">
			<strong>Private API key request</strong>
			<div className="ask-question">{name}</div>
			{state === "open" && !busy && (
				<form className="secret-request-form" onSubmit={(event) => {
					event.preventDefault();
					void decide("submit");
				}}>
					{candidates === undefined ? <>
						<Button type="button" className="ui-choice" onClick={() => void decide("list")}>Choose from Proton Pass</Button>
						<label>
							API key
							<input ref={input} className="mono" type="password" autoComplete="off"
								spellCheck={false} autoCapitalize="off" required maxLength={4096} />
						</label>
						<div className="secret-request-help">Saves to the Goblin vault in Proton Pass, not to chat.</div>
						<div className="ui-choice-row">
							<button type="submit" className="ui-choice">Save to Proton Pass</button>
						</div>
					</> : <>
						<strong>Goblin vault · Standing access</strong>
						<div className="secret-request-help">Choose a custom item with an api_key field. Goblin can reuse it while it has vault access.</div>
						{candidates.length === 0 && <div role="status">No custom items in this vault.</div>}
						{candidates.map(({ id, title }) => id === null
							? <div key={`blocked:${title}`} className="secret-request-help">{title === ""
								? "Give items with blank titles names in Proton Pass."
								: <>Give the items named “{title}” different names in Proton Pass.</>}</div>
							: <Button key={id} type="button" className="ui-choice" onClick={() => void decide("choose", id)}>Use {title}</Button>)}
						{candidates.some(({ id }) => id === null) && <Button type="button" className="ui-choice"
							onClick={() => void decide("list")}>Refresh list</Button>}
						<Button type="button" className="ui-choice" onClick={() => setCandidates(undefined)}>Enter a new key</Button>
					</>}
					<button type="button" className="ask-dismiss" onClick={() => void decide("dismiss")}>Dismiss request</button>
				</form>
			)}
			{(busy || state === "saving") && <div role="status">{busy ? "Working…" : "Saving to Proton Pass…"}</div>}
			{state === "saved" && !busy && <div role="status">Key ready in Proton Pass.</div>}
			{state === "dismissed" && !busy && <div className="ask-closed">Request closed.</div>}
			{state === "other-chat" && !busy && <div className="ask-closed" role="status">This request belongs to another chat.</div>}
			{state === "uncertain" && !busy && <>
				<div role="status">Couldn't confirm the save. Check Proton Pass for “{name} (Goblin {id})” before asking for another key.</div>
				<button type="button" className="ask-dismiss" onClick={() => void decide("dismiss")}>Dismiss request</button>
			</>}
			{state === null && !busy && !loadFailed && error === null && <div role="status">Checking request…</div>}
			{error !== null && !busy && (state === "open" || state === null) && <div className="ask-error" role="alert">{error}</div>}
			{state === null && !busy && loadFailed && <>
				{error === null && <div className="ask-error" role="alert">Couldn't check whether this request is open.</div>}
				<button type="button" className="ask-dismiss" onClick={() => {
					setLoadFailed(false);
					setRetry((n) => n + 1);
				}}>Check request</button>
			</>}
		</div>
	);
}
