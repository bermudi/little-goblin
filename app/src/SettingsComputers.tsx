import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
	AppHand,
	AppHandCodeResponse,
	AppHandScreen,
	AppHandsResponse,
} from "../../src/http/app-wire.ts";
import { ApiError, createHandCode, decideHandScreen, listHands, removeHand } from "./api.ts";
import { useConfirm } from "./confirm.tsx";
import { SectionHead } from "./settingsKit.tsx";
import type { SettingsCtx } from "./settingsKit.tsx";
import { useCopy } from "./useCopy.ts";
import { noSubscribe, useLiveStoreOrNull } from "./useLive.tsx";

const POLL_VISIBLE_MS = 5000;
const POLL_PANEL_MS = 2000;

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
	const [connected, setConnected] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [actionErr, setActionErr] = useState<string | null>(null);
	const [nowMs, setNowMs] = useState(Date.now);
	const tick = useCallback((now = Date.now()) => setNowMs(now), []);
	const { copy, copied, failed } = useCopy();
	const confirm = useConfirm();
	const codeRequest = useRef(0);
	const removed = useRef(new Set<string>());
	const addRef = useRef(add);
	addRef.current = add;
	const rescheduleRef = useRef<() => void>(() => {});
	const liveStore = useLiveStoreOrNull();
	const attention = useSyncExternalStore(
		liveStore?.subscribe ?? noSubscribe,
		() => {
			const topic = liveStore?.topic("attention");
			return topic === undefined || topic.error !== null ? null : topic.data;
		},
		() => null,
	);
	useEffect(() => {
		if (liveStore === null) return;
		return liveStore.retain("attention");
	}, [liveStore]);

	const applyList = useCallback((next: AppHandsResponse) => {
		setData({ ...next, hands: next.hands.filter((hand) => !removed.current.has(hand.id)) });
		setLoadErr(null);
		const pairingId = addRef.current?.pairingId;
		if (pairingId === undefined) return;
		const joined = next.hands.find((hand) => hand.online && hand.pairingId === pairingId);
		if (joined === undefined) return;
		setAdd(null);
		setAddErr(null);
		setConnected(joined.name);
	}, []);

	useEffect(() => {
		let live = true;
		let inFlight = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const clear = () => {
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
		};
		const delay = () => (addRef.current !== null ? POLL_PANEL_MS : POLL_VISIBLE_MS);
		const schedule = (ms = delay()) => {
			clear();
			if (!live || document.visibilityState !== "visible") return;
			timer = setTimeout(() => {
				timer = null;
				void load();
			}, ms);
		};
		const load = async () => {
			if (!live || inFlight) return;
			if (document.visibilityState !== "visible") return;
			inFlight = true;
			try {
				const next = await listHands(token);
				if (!live) return;
				applyList(next);
			} catch (err) {
				if (!live) return;
				setLoadErr(failureText(err));
			} finally {
				inFlight = false;
				if (live) schedule();
			}
		};
		rescheduleRef.current = () => {
			if (!inFlight) schedule();
		};
		const onVisibility = () => {
			if (document.visibilityState === "visible") {
				if (!inFlight) {
					clear();
					void load();
				}
			} else {
				clear();
			}
		};
		document.addEventListener("visibilitychange", onVisibility);
		void load();
		return () => {
			live = false;
			clear();
			document.removeEventListener("visibilitychange", onVisibility);
			rescheduleRef.current = () => {};
		};
	}, [token, attempt, applyList]);

	const addOpen = add !== null;
	useEffect(() => {
		rescheduleRef.current();
	}, [addOpen]);

	useEffect(() => {
		if (add === null) return;
		tick();
		const timer = setInterval(() => tick(), 1000);
		return () => clearInterval(timer);
	}, [add, tick]);

	const closePanel = () => {
		codeRequest.current += 1;
		setAdd(null);
		setAddErr(null);
	};

	const requestCode = async () => {
		const request = ++codeRequest.current;
		setBusy(true);
		setAddErr(null);
		setConnected(null);
		try {
			const code = await createHandCode(token);
			if (request !== codeRequest.current) return;
			setAdd(code);
			tick();
		} catch (err) {
			if (request === codeRequest.current) setAddErr(failureText(err));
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
			removed.current.add(hand.id);
			setData((current) =>
				current === null
					? current
					: { ...current, hands: current.hands.filter((item) => item.id !== hand.id) },
			);
		} catch (err) {
			setActionErr(failureText(err));
			setAttempt((n) => n + 1);
		} finally {
			setBusy(false);
		}
	};

	const stopScreen = async (hand: AppHand, sessionId: string) => {
		setBusy(true);
		setActionErr(null);
		try {
			await decideHandScreen(token, hand.id, sessionId, "stop");
			setData((current) =>
				current === null
					? current
					: {
							...current,
							hands: current.hands.map((item) =>
								item.id === hand.id ? { ...item, screen: null } : item,
							),
						},
			);
		} catch (err) {
			setActionErr(failureText(err));
			setAttempt((n) => n + 1);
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
	const liveScreens: AppHandScreen[] | null =
		attention === null ? null : (attention.screens ?? []);
	const screenSessionOf = (hand: AppHand): string | null => {
		if (liveScreens !== null) {
			const active = liveScreens
				.filter(
					(screen) =>
						screen.handId === hand.id &&
						(screen.state === "active" || screen.state === "paused"),
				)
				.at(-1);
			return active === undefined ? null : active.sessionId;
		}
		if (hand.screen !== undefined && hand.screen !== null && (hand.screen.state === "active" || hand.screen.state === "paused")) {
			return hand.screen.sessionId;
		}
		return null;
	};

	return (
		<>
			<SectionHead title="Computers" purpose="Other computers Goblin can use." />
			{loadErr !== null && (
				<div className="card error" role="alert">
					Couldn't refresh this list, so it may be old: {loadErr}{" "}
					<button type="button" className="ghost" onClick={() => setAttempt((n) => n + 1)}>
						Try again
					</button>
				</div>
			)}
			<div className="card hand-card">
				{data.hands.length === 0 ? (
					<div className="cap ops-cap">No computers yet.</div>
				) : (
					data.hands.map((hand) => {
						const screenSession = screenSessionOf(hand);
						return (
							<div className="hand-row" key={hand.id}>
								<div className="rstack">
									<div className="rlabel">{hand.name}</div>
									<div className="cap hand-meta">
										{hand.online ? "Online" : "Offline"}
										{" · Windows user "}
										{hand.user ?? "unknown"}
									</div>
									{screenSession !== null && (
										<div className="hand-screen-in-use">
											<span className="cap">Goblin is using the screen</span>
											<button
												type="button"
												className="ghost"
												aria-label={`Stop using the screen on ${hand.name}`}
												disabled={busy}
												onClick={() => void stopScreen(hand, screenSession)}
											>
												Stop
											</button>
										</div>
									)}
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
						);
					})
				)}
				{actionErr !== null && (
					<div className="cap err-inline" role="alert">
						{actionErr}
					</div>
				)}
				<div className="hand-add">
					{connected !== null && (
						<div className="cap hand-connected" role="status">
							{connected} is connected.
						</div>
					)}
					{add === null ? (
						<button
							type="button"
							className="addbtn"
							disabled={busy}
							onClick={() => void requestCode()}
						>
							Add a computer
						</button>
					) : (
						<div className="hand-panel">
							<div className="rstack">
								<div className="rlabel">Add a computer</div>
								<div className="cap">
									Paste this line into PowerShell on the other computer. You do not need to
									run it as administrator.
								</div>
							</div>
							{countdown === null ? (
								<div className="hand-actions">
									<span className="cap">Code expired.</span>
									<button
										type="button"
										className="addbtn"
										disabled={busy}
										onClick={() => void requestCode()}
									>
										New code
									</button>
									<button
										type="button"
										className="ghost"
										onClick={closePanel}
									>
										Close
									</button>
								</div>
							) : (
								<>
									<code className="mono hand-command">{add.command}</code>
									<div className="addrow hand-actions">
										<button
											type="button"
											className="addbtn"
											onClick={() => copy(add.command)}
										>
											{copied ? "Copied" : failed ? "Copy failed. Select the line." : "Copy"}
										</button>
										<button
											type="button"
											className="ghost"
											onClick={closePanel}
										>
											Close
										</button>
									</div>
									<div className="cap">Expires in {countdown}</div>
								</>
							)}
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
