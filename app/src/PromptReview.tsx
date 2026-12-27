import { useCallback, useEffect, useId, useState } from "react";
import type {
	AppPromptInput,
	AppPromptInputsResponse,
} from "../../src/http/app-wire.ts";
import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { ApiError, getPromptInputs, trustPromptInputRequest } from "./api.ts";

export function PromptReview({
	token,
	onCountChange,
}: {
	token: string | null;
	onCountChange?: (count: number) => void;
}) {
	const [data, setData] = useState<AppPromptInputsResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [trusting, setTrusting] = useState<string | null>(null);
	const sectionId = useId();

	const refresh = useCallback(async () => {
		setError(null);
		try {
			const response = await getPromptInputs(token);
			setData(response);
			onCountChange?.(response.inputs.filter((input) => input.trust !== "trusted").length);
			return null;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			setError(message);
			return message;
		} finally {
			setLoading(false);
		}
	}, [onCountChange, token]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const trust = async (input: AppPromptInput) => {
		if (input.sha256 === null || trusting !== null) return;
		setTrusting(input.key);
		setError(null);
		try {
			await trustPromptInputRequest(token, { key: input.key, sha256: input.sha256 });
			await refresh();
		} catch (err) {
			if (err instanceof ApiError && err.status === 409) {
				const message = "This file changed since you opened it. Review the new version.";
				const refreshError = await refresh();
				setError(refreshError === null ? message : `${message} ${refreshError}`);
			} else if (err instanceof ApiError && [404, 410, 422].includes(err.status)) {
				const message = err.status === 422
					? "This input can't be trusted right now. The list was refreshed."
					: "This input is no longer available. The list was refreshed.";
				const refreshError = await refresh();
				setError(refreshError === null ? message : `${message} ${refreshError}`);
			} else {
				setError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			setTrusting(null);
		}
	};

	const grouped = new Map<string, AppPromptInput[]>();
	for (const input of data?.inputs ?? []) {
		const group = grouped.get(input.group) ?? [];
		group.push(input);
		grouped.set(input.group, group);
	}

	if (loading && data === null) return <p className="empty">Loading prompt inputs…</p>;
	const untrusted = data === null ? 0 : data.inputs.filter((input) => input.trust !== "trusted").length;
	return (
		<section className="prompt-review">
			<h2 className="ops-h2 set-h2">Prompt review</h2>
			<p className="set-purpose">
				A new chat checks the inputs its prompt uses. Any untrusted input marks that chat. A chat that is already
				marked stays marked until you start a new conversation.
			</p>
			{data !== null && (
				<p className="prompt-review-count set-purpose" aria-live="polite">
					{untrusted} {untrusted === 1 ? "input" : "inputs"} not trusted
				</p>
			)}
			{error !== null && <p className="error" role="alert">{error}</p>}
			{error !== null && <button type="button" className="ghost" onClick={() => void refresh()}>Try again</button>}
			{[...grouped].map(([group, inputs], index) => (
				<section key={group} aria-labelledby={`${sectionId}-group-${index}`}>
					<h3 className="ops-h3" id={`${sectionId}-group-${index}`}>{group}</h3>
					{inputs.map((input) => (
						<article className="prompt-review-item" key={input.key}>
							<div className="prompt-review-heading">
								<div>
									<h4>{input.label}</h4>
									<code>{input.key}</code>
								</div>
								<span className={input.trust === "trusted" ? "prompt-review-badge trusted" : "prompt-review-badge"}>
									{input.trust === "trusted" ? "Trusted" : "Not trusted"}
								</span>
							</div>
							{input.text === null ? (
								<p>Can&apos;t read this file</p>
							) : (
								<Collapsible>
									<CollapsibleTrigger className="ghost" aria-label={`Show exact text of ${input.label}`}>Show exact text</CollapsibleTrigger>
									<CollapsiblePanel>
										<pre className="prompt-review-text">{input.text}</pre>
									</CollapsiblePanel>
								</Collapsible>
							)}
							{input.trust !== "trusted" && input.sha256 !== null && (
								<Button
									type="button"
									className="addbtn"
									disabled={trusting !== null}
									pendingAnnouncement="Trusting prompt version"
									onClick={() => trust(input)}
								>
									{trusting === input.key ? "Trusting…" : "Trust this version"}
								</Button>
							)}
						</article>
					))}
				</section>
			))}
		</section>
	);
}
