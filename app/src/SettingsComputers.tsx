import { useCallback, useEffect, useState } from "react";
import type { AppHand, AppHandCodeResponse, AppHandsResponse } from "../../src/http/app-wire.ts";
import { ApiError, createHandCode, listHands, removeHand } from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { SectionHead } from "./settingsKit.tsx";
import type { SettingsCtx } from "./settingsKit.tsx";
import { useCopy } from "./useCopy.ts";

const POLL_MS = 1000;

function expiryCountdown(expiresAt: string, nowMs: number): string | null {
	const ms = Date.parse(expiresAt) - nowMs;
	if (!Number.isFinite(ms) || ms <= 0) return null;
	const s = Math.floor(ms / 1000);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function failureText(err: unknown): string {
	return err instanceof ApiError ? err.message : "Couldn't reach goblin.";
}

export function SettingsComputers({ ctx }: { ctx: SettingsCtx }) {
	const { token } = ctx;
	const [data, setData] = useState<AppHandsResponse | null>(null);
	const [loadErr, setLoadErr] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [add, setAdd] = useState<AppHandCodeResponse | null>(null);
	const [addErr, setAddErr] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [actionErr, setActionErr] = useState<string | null>(null);
	const [nowMs, setNowMs] = useState(Date.now);
	const tick = useCallback((now = Date.now()) => setNowMs(now), []);
	const { copy, copied } = useCopy();
	const confirm = useConfirm();

	const refresh = useCallback(async () => {
		try {
			const next = await listHands(token);
			setData(next);
			setLoadErr(null);
		} catch (err) {
			setLoadErr(failureText(err));
		}
	}, [token]);

	useEffect(() => {
		let live = true;
		listHands(token).then(
			(next) => {
				if (!live) return;
				setData(next);
				setLoadErr(null);
			},
			(err: unknown) => {
				if (!live) return;
				setLoadErr(failureText(err));
			},
		);
		return () => {
			live = false;
		};
	}, [token, attempt]);

	useEffect(() => {
		if (add === null) return;
		let live = true;
		const poll = listHands(token).then(
			(next) => {
				if (!live) return;
				setData(next);
			},
			() => {},
		);
		void poll;
		const timer = setInterval(() => {
			void listHands(token).then(
				(next) => {
					if (!live) return;
					setData(next);
				},
				() => {},
			);
		}, POLL_MS);
		return () => {
			live = false;
			clearInterval(timer);
		};
	}, [add, token]);

	useEffect(() => {
		if (add === null) return;
		tick();
		const timer = setInterval(() => tick(), 1000);
		return () => clearInterval(timer);
	}, [add, tick]);

	const startAdd = async () => {
		setBusy(true);
		setAddErr(null);
		try {
			const code = await createHandCode(token);
			setAdd(code);
			tick();
		} catch (err) {
			setAddErr(failureText(err));
		} finally {
			setBusy(false);
		}
	};

	const remove = async (hand: AppHand) => {
		const ok = await confirm.ask({
			message: `Remove ${hand.name} from Goblin?`,
			confirmLabel: "Remove",
			danger: true,
		});
		if (!ok) return;
		setBusy(true);
		setActionErr(null);
		try {
			await removeHand(token, hand.id);
			setData((current) =>
				current === null
					? current
					: { ...current, hands: current.hands.filter((item) => item.id !== hand.id) },
			);
		} catch (err) {
			setActionErr(failureText(err));
			await refresh();
		} finally {
			setBusy(false);
		}
	};

	if (loadErr !== null && data === null) {
		return (
			<>
				<SectionHead title="Computers" purpose="Other computers Goblin can use." />
				<div className="card error" role="alert">
					Couldn't load computers: {loadErr}{" "}
					<button
						type="button"
						className="ghost"
						onClick={() => {
							setLoadErr(null);
							setAttempt((n) => n + 1);
						}}
					>
						Try again
					</button>
				</div>
			</>
		);
	}

	if (data === null) {
		return (
			<>
				<SectionHead title="Computers" purpose="Other computers Goblin can use." />
				<div className="card">
					<div className="cap">Loading computers…</div>
				</div>
			</>
		);
	}

	if (!data.configured) {
		return (
			<>
				<SectionHead title="Computers" purpose="Other computers Goblin can use." />
				<div className="card">
					<div className="cap">Adding computers needs the `hands` block in goblin.json5.</div>
				</div>
			</>
		);
	}

	const countdown = add === null ? null : expiryCountdown(add.expiresAt, nowMs);

	return (
		<>
			<SectionHead title="Computers" purpose="Other computers Goblin can use." />
			<div className="card hand-card">
				{data.hands.length === 0 ? (
					<div className="cap ops-cap">No computers yet.</div>
				) : (
					data.hands.map((hand) => (
						<div className="hand-row" key={hand.id}>
							<div className="rstack">
								<div className="rlabel">{hand.name}</div>
								<div className="cap hand-meta">
									{hand.online ? "Online" : "Offline"}
									{" · Windows user "}
									{hand.user ?? "unknown"}
								</div>
							</div>
							<button
								type="button"
								className="ghost"
								aria-label={`Remove ${hand.name}`}
								disabled={busy}
								onClick={() => void remove(hand)}
							>
								Remove
							</button>
						</div>
					))
				)}
				{actionErr !== null && (
					<div className="cap err-inline" role="alert">
						{actionErr}
					</div>
				)}
				<div className="hand-add">
					{add === null ? (
						<button
							type="button"
							className="addbtn"
							disabled={busy}
							onClick={() => void startAdd()}
						>
							Add a computer
						</button>
					) : (
						<div className="hand-panel">
							<div className="rstack">
								<div className="rlabel">Add a computer</div>
								<div className="cap">
									Paste this line into PowerShell on the other computer.
								</div>
							</div>
							<code className="mono hand-command">{add.command}</code>
							<div className="addrow hand-actions">
								<button
									type="button"
									className="addbtn"
									onClick={() => copy(add.command)}
								>
									{copied ? "Copied" : "Copy"}
								</button>
								<button
									type="button"
									className="ghost"
									onClick={() => {
										setAdd(null);
										setAddErr(null);
									}}
								>
									Close
								</button>
							</div>
							<div className="cap">
								{countdown === null ? "Code expired." : `Expires in ${countdown}`}
							</div>
						</div>
					)}
					{addErr !== null && (
						<div className="cap err-inline" role="alert">
							{addErr}
						</div>
					)}
				</div>
			</div>
			{confirm.view}
		</>
	);
}
