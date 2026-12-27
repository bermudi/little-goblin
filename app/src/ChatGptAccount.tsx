// The ChatGPT sign-in card: device-code pairing against goblin's own
// accounts/chatgpt routes. The heavy lifting is server-side — this
// card only renders ChatGptStatus and fires the four endpoints.

import { useEffect, useRef, useState } from "react";
import type { ChatGptStatus } from "../../src/http/operator-wire.ts";
import {
	ApiError,
	cancelChatGptLogin,
	getChatGptStatus,
	signOutChatGpt,
	startChatGptLogin,
	telegramDoor,
} from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { useCopy } from "./useCopy.ts";
import { LoadFailed } from "./opsShared.tsx";
import { Row } from "./settingsKit.tsx";

const POLL_MS = 3000;

function expiryCountdown(expiresAt: string, nowMs: number): string | null {
	const ms = Date.parse(expiresAt) - nowMs;
	if (!Number.isFinite(ms) || ms <= 0) return null;
	const s = Math.floor(ms / 1000);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function ChatGptAccount({
	token,
	onSignedIn,
}: {
	token: string | null;
	/** Fired once on each transition to signed-in — the parent may want
	 *  to reload the settings view (a codex provider may have landed). */
	onSignedIn?: () => void;
}) {
	const [status, setStatus] = useState<ChatGptStatus | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const [readErr, setReadErr] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [nowMs, setNowMs] = useState(() => Date.now());
	const { copy, copied } = useCopy();
	const confirm = useConfirm();
	const wasPending = useRef(false);
	// onSignedIn rides a ref, not the deps: the parent rebuilds its ctx
	// (and this callback) on every render, and a dep here would refetch
	// and restart the poll per parent render — renders faster than
	// POLL_MS would starve setNowMs and freeze the pairing countdown.
	const onSignedInRef = useRef(onSignedIn);
	useEffect(() => {
		onSignedInRef.current = onSignedIn;
	}, [onSignedIn]);

	const applyStatus = (s: ChatGptStatus) => {
		// Fallback credentials can report signed-in with an error when the
		// requested pairing itself failed — that is not completion.
		const completed = wasPending.current && s.state === "signed-in" && s.error === null;
		wasPending.current = s.state === "pending";
		setStatus(s);
		if (completed) onSignedInRef.current?.();
	};

	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		let dead = false;
		const load = () =>
			getChatGptStatus(token)
				.then((s) => {
					if (dead) return;
					setReadErr(null);
					applyStatus(s);
				})
				.catch((e: unknown) => {
					// UI boundary: report HTTP/network/decoding failures on the
					// card; never present a failed read as signed-out.
					if (!dead) setReadErr(e instanceof ApiError ? e.message : "Couldn't reach goblin.");
				});
		void load();
		// Only a live pairing is polled — quiet otherwise.
		const t = setInterval(() => {
			setNowMs(Date.now());
			if (wasPending.current) void load();
		}, POLL_MS);
		return () => {
			dead = true;
			clearInterval(t);
		};
	}, [token, attempt]);

	const act = async (fn: (t: string | null) => Promise<ChatGptStatus>) => {
		setBusy(true);
		setErr(null);
		try {
			applyStatus(await fn(token));
		} catch (e) {
			// UI boundary: a failed sign-in/cancel/logout stays visible
			// without replacing the last known account state.
			setErr(e instanceof ApiError ? e.message : "Couldn't reach goblin.");
		} finally {
			setBusy(false);
		}
	};

	if (status === null) {
		return (
			<>
				<h2 className="ops-h2 set-h2">ChatGPT</h2>
				<div className="card">
					{readErr === null
						? <div className="cap">Loading…</div>
						: <LoadFailed what="the ChatGPT account" reason={readErr} onRetry={() => {
							setReadErr(null);
							setAttempt((n) => n + 1);
						}} />}
				</div>
			</>
		);
	}

	const doorNote = telegramDoor() ? "Finish the pairing in the browser tab that opens." : null;
	const signIn = (
		<button
			type="button"
			className="addbtn"
			disabled={busy}
			onClick={() => void act(startChatGptLogin)}
		>
			Sign in with ChatGPT
		</button>
	);

	const pending = status.pending;
	return (
		<>
			<h2 className="ops-h2 set-h2">ChatGPT</h2>
			<div className="card">
				{status.state === "pending" && pending !== null ? (
					<>
						<Row
							label="Pairing code"
							cap={`Enter it at OpenAI's sign-in page${doorNote !== null ? ` — ${doorNote}` : ""}.`}
						>
							<code className="mono chatgpt-code">{pending.userCode}</code>
						</Row>
						<div className="addrow">
							<button
								type="button"
								className="addbtn"
								onClick={() => copy(pending.userCode)}
							>
								{copied ? "Copied" : "Copy"}
							</button>
							<a
								href={pending.verificationUrl}
								target="_blank"
								rel="noopener noreferrer"
								className="keylink"
							>
								Open sign-in page
							</a>
							<button
								type="button"
								className="ghost"
								disabled={busy}
								onClick={() => void act(cancelChatGptLogin)}
							>
								Cancel
							</button>
						</div>
						<div className="cap">
							{expiryCountdown(pending.expiresAt, nowMs) !== null
								? `Expires in ${expiryCountdown(pending.expiresAt, nowMs)}`
								: "Pairing code expired — start again."}
						</div>
					</>
				) : status.state === "signed-in" && status.source === "goblin" ? (
					<Row
						label="Status"
						cap={`Signed in as ${status.email ?? "your ChatGPT account"}${status.plan !== null ? ` · ${status.plan}` : ""}`}
					>
						<button
							type="button"
							className="ghost"
							disabled={busy}
							onClick={() => {
								void confirm
									.ask({ message: "Sign goblin out of ChatGPT?", confirmLabel: "Sign out" })
									.then((ok) => {
										if (ok) void act(signOutChatGpt);
									});
							}}
						>
							Sign out
						</button>
					</Row>
				) : status.state === "signed-in" && status.source === "codex-cli" ? (
					<>
						<Row
							label="Status"
							cap={`Using your Codex CLI login${status.email !== null ? ` (${status.email})` : ""} — sign in here to give goblin its own login; your terminal's codex stays untouched.`}
						>
							{signIn}
						</Row>
					</>
				) : status.pinned ? (
					<Row
						label="Status"
						cap="Using the auth file set in goblin.json5 — remove authFile from the codex provider to sign in here."
					>
						<span className="cap">read-only</span>
					</Row>
				) : (
					<Row label="Status" cap="Not signed in.">
						{signIn}
					</Row>
				)}
				{status.error !== null && <div className="cap err-inline">{status.error}</div>}
				{(err ?? readErr) !== null && <div className="cap err-inline">{err ?? readErr}</div>}
			</div>
			{confirm.view}
		</>
	);
}
