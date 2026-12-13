import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { DESKTOP_STREAM_CLOSE } from '../../src/http/app-wire.ts';
import type { AppDesktopView } from '../../src/http/app-wire.ts';
import { desktopTicket, getDesktop } from "./api.ts";
import { useLiveVersion } from "./useLive.tsx";

export interface DesktopTarget {
	desktop: string;
	child: string | null;
}

export type LiveViewMode = "view" | "control";

export type LiveViewState =
	| { kind: "connecting" }
	| { kind: "live" }
	| { kind: "ended"; reason: string };

export interface DesktopStatus {
	title: string;
	short: string;
	line: string;
	tone: "working" | "waiting" | "operator" | "ended";
}

const POLL_MS = 3000;

export function desktopActive(view: AppDesktopView): boolean {
	const status = view.child?.status;
	if (status === undefined) return view.controller !== null;
	return status === "queued" || status === "running" || status === "needs-input";
}

export function desktopNeedsPolling(view: AppDesktopView): boolean {
	return desktopActive(view) || view.controller === "operator";
}

export function desktopStatus(view: AppDesktopView | null): DesktopStatus {
	if (view === null) return { title: "Browser", short: "Loading…", line: "Loading", tone: "ended" };
	if (view.controller === "operator") {
		return { title: "You have control", short: "You have control", line: "Goblin is paused", tone: "operator" };
	}
	switch (view.child?.status) {
		case "needs-input":
			return { title: "Action required", short: "Waiting for you", line: "Waiting for you", tone: "waiting" };
		case "queued":
			return { title: "Starting", short: "Starting", line: "Waiting for a free slot", tone: "working" };
		case "running":
			return { title: "Working", short: "Working", line: "Goblin is using the browser", tone: "working" };
		case "done":
			return { title: "Finished", short: "Finished", line: "The task ended", tone: "ended" };
		case "failed":
			return { title: "Failed", short: "Failed", line: "The task failed", tone: "ended" };
		case "stopped":
			return { title: "Stopped", short: "Stopped", line: "The task was stopped", tone: "ended" };
		default:
			return view.controller === "agent"
				? { title: "Working", short: "Working", line: "Goblin is using the browser", tone: "working" }
				: { title: "Idle", short: "Idle", line: "Nobody is using it", tone: "ended" };
	}
}

export function useDesktopStatus(
	token: string | null,
	target: DesktopTarget,
	revision = 0,
): { view: AppDesktopView | null; error: string | null; refresh: () => void } {
	const [view, setView] = useState<AppDesktopView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [nonce, setNonce] = useState(0);
	const refresh = useCallback(() => setNonce((n) => n + 1), []);
	const activity = useLiveVersion("activity");
	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const load = () => {
			void getDesktop(token, target.desktop, target.child).then(
				(next) => {
					if (cancelled) return;
					setView(next);
					setError(null);
					if (desktopNeedsPolling(next)) timer = setTimeout(load, POLL_MS);
				},
				(err: unknown) => {
					if (cancelled) return;
					setError(err instanceof Error ? err.message : String(err));
					timer = setTimeout(load, POLL_MS * 2);
				},
			);
		};
		load();
		return () => {
			cancelled = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, [token, target.desktop, target.child, nonce, revision, activity]);
	return { view, error, refresh };
}

function endReason(event: CloseEvent): string {
	if (event.reason !== "") return event.reason;
	if (event.code === DESKTOP_STREAM_CLOSE.controlEnded) return "Control ended.";
	return event.code === 1000 ? "The live view closed." : "The live view lost its connection.";
}

export function connectLiveView(
	target: HTMLElement,
	opts: { token: string | null; desktop: string; mode: LiveViewMode; onState(state: LiveViewState): void },
): () => void {
	let closed = false;
	let socket: WebSocket | null = null;
	let rfb: { disconnect(): void } | null = null;
	const report = (state: LiveViewState) => {
		if (!closed) opts.onState(state);
	};
	void (async () => {
		try {
			const [{ ticket }, { default: RFB }] = await Promise.all([
				desktopTicket(opts.token, opts.desktop, opts.mode),
				import("@novnc/novnc"),
			]);
			if (closed) return;
			const url = new URL(`/api/app/desktops/${encodeURIComponent(opts.desktop)}/stream`, window.location.href);
			url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
			url.searchParams.set("ticket", ticket);
			socket = new WebSocket(url);
			socket.addEventListener("close", (event) => report({ kind: "ended", reason: endReason(event) }));
			const view = new RFB(target, socket, { shared: true });
			view.viewOnly = opts.mode === "view";
			view.scaleViewport = true;
			view.focusOnClick = opts.mode === "control";
			view.background = "transparent";
			view.addEventListener("connect", () => report({ kind: "live" }));
			rfb = view;
		} catch (err) {
			report({ kind: "ended", reason: err instanceof Error ? err.message : String(err) });
		}
	})();
	return () => {
		closed = true;
		if (rfb !== null) rfb.disconnect();
		else socket?.close();
	};
}

export function useLiveView(
	token: string | null,
	desktop: string,
	mode: LiveViewMode,
): { ref: RefObject<HTMLDivElement | null>; state: LiveViewState; reconnect: () => void } {
	const ref = useRef<HTMLDivElement>(null);
	const [state, setState] = useState<LiveViewState>({ kind: "connecting" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		const el = ref.current;
		if (el === null) return;
		setState({ kind: "connecting" });
		const disconnect = connectLiveView(el, { token, desktop, mode, onState: setState });
		return () => {
			disconnect();
			el.replaceChildren();
		};
	}, [token, desktop, mode, attempt]);
	const reconnect = useCallback(() => setAttempt((n) => n + 1), []);
	return { ref, state, reconnect };
}
