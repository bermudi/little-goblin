import { useState } from "react";
import { ApiError, listConversations, saveToken } from "./api.ts";

// The token is the operator-pasted credential behind the auth.jsonl
// record config.appToken names; sessionStorage — dies with the tab.
// Trust mode (appToken unset) has no credential — App probes
// unauthenticated first so the gate never shows.

function tokenFailure(err: unknown): string {
	if (!(err instanceof ApiError)) return "Couldn't check the token. Try again.";
	if (err.status === 401) return "That token wasn't accepted.";
	if (err.status === 503) return "The app channel isn't configured on this goblin.";
	if (err.status === 0) return "Couldn't reach goblin, so the token wasn't checked. Check the connection, then try again.";
	return `Goblin had a problem (error ${err.status}), so the token wasn't checked. Check its log.`;
}

export function TokenGate({ hint, onToken, onRetry }: { hint: string | null; onToken: (token: string) => void; onRetry: () => void }) {
	const [draft, setDraft] = useState("");
	const [error, setError] = useState<string | null>(hint);
	const [busy, setBusy] = useState(false);
	const submit = async () => {
		const token = draft.trim();
		if (token === "") return;
		setBusy(true);
		setError(null);
		try {
			// Prove the token before storing it — a bad paste should fail here.
			await listConversations(token);
			saveToken(token);
			onToken(token);
		} catch (err) {
			setError(tokenFailure(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="gate">
			<h1>goblin</h1>
			<p className="gate-hint">
				{hint === null ? "Paste the app token to open the channel." : "Try again, or paste the app token."}
			</p>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					void submit();
				}}
			>
				<input
					type="password"
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					placeholder="app token"
					aria-label="App token"
					autoFocus
					autoComplete="off"
				/>
				<button type="submit" disabled={busy || draft.trim() === ""}>
					Open
				</button>
			</form>
			{error !== null && <p className="error" role="alert">{error}</p>}
			{hint !== null && (
				<button type="button" onClick={onRetry}>
					Try again
				</button>
			)}
		</div>
	);
}
