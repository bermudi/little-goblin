// Bits shared across the operator views: error copy, time formatting,
// the KV row, and the reloadable load hook. Pure presentation — api.ts
// owns the server conversation.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ApiError } from "./api.ts";

export function describe(err: unknown): string {
	if (err instanceof ApiError) return err.message;
	console.error("unexpected app error", err);
	return "Something went wrong in the app. Reload and try again.";
}

export function PanelSection({ title, children }: { title: string; children: ReactNode }) {
	return (
		<details className="panel-section" open>
			<summary><h2 className="goblin-panel-group">{title}</h2></summary>
			{children}
		</details>
	);
}

export function capitalized(text: string): string {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

export function useReturnTo<T>(open: T | null): [T | null, (from: T | null) => void] {
	const [returnTo, setReturnTo] = useState<T | null>(null);
	useEffect(() => {
		if (open === null && returnTo !== null) setReturnTo(null);
	}, [open, returnTo]);
	return [returnTo, setReturnTo];
}

export function takeFocus(region: HTMLElement | null): void {
	if (region === null) return;
	const held = region.ownerDocument.activeElement;
	if (held === null || held === region.ownerDocument.body) region.focus({ preventScroll: true });
}

export function yearIfOther(at: number, now: number, timeZone?: string): { year?: "numeric" } {
	const year = (ms: number) => new Date(ms).toLocaleDateString("en-US", { year: "numeric", timeZone });
	return year(at) === year(now) ? {} : { year: "numeric" };
}

export function ts(iso: string | null, timeZone?: string, now = Date.now()): string {
	if (iso === null) return "—";
	const t = Date.parse(iso);
	return Number.isNaN(t)
		? iso
		: new Date(t).toLocaleString(undefined, {
				month: "short",
				day: "numeric",
				...yearIfOther(t, now, timeZone),
				hour: "2-digit",
				minute: "2-digit",
				timeZone,
			});
}

export function relTime(iso: string | null, now = Date.now()): string {
	if (iso === null) return "—";
	const ts = Date.parse(iso);
	if (Number.isNaN(ts)) return "";
	const diffSec = Math.floor((now - ts) / 1000);
	if (diffSec < 60) return "now";
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr}h`;
	const diffDay = Math.floor(diffHr / 24);
	if (diffDay < 7) return `${diffDay}d`;
	return new Date(ts).toLocaleDateString(undefined, {
		month: "short",
		day: "numeric",
		...yearIfOther(ts, now),
	});
}

export function relTimeAgo(iso: string | null, now = Date.now()): string {
	const t = relTime(iso, now);
	return /^\d+[mhd]$/.test(t) ? `${t} ago` : t;
}

export { tzAbbrev } from "../../src/cron-words.ts";

export function uptime(sec: number): string {
	if (sec < 60) return `${sec}s`;
	if (sec < 3600) return `${Math.floor(sec / 60)}m`;
	if (sec < 86400) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
	return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
}

export function bytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function KV({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) {
	return (
		<div className="kv">
			<span className="kv-k">{k}</span>
			<span className={mono ? "kv-v mono" : "kv-v"}>{v}</span>
		</div>
	);
}

export function useLoad<T>(load: () => Promise<T>) {
	const [data, setData] = useState<T | null>(null);
	const [err, setErr] = useState<string | null>(null);
	const [nonce, setNonce] = useState(0);
	const latestLoad = useRef(load);
	latestLoad.current = load;
	useEffect(() => {
		let live = true;
		latestLoad.current().then(
			(d) => {
				if (!live) return;
				setData(d);
				setErr(null);
			},
			(e: unknown) => live && setErr(describe(e)),
		);
		return () => {
			live = false;
		};
		// Runs once per mount plus on explicit reload() (post-mutation
		// refresh) — token changes still remount the view via App's page
		// switch.
	}, [nonce]);
	return { data, err, reload: () => setNonce((n) => n + 1) };
}

export function LoadFailed({ what, reason, onRetry }: {
	what: string;
	reason?: string | null | undefined;
	onRetry: () => unknown;
}) {
	const [retrying, setRetrying] = useState(false);
	const retry = () => {
		setRetrying(true);
		void Promise.resolve(onRetry()).finally(() => setRetrying(false));
	};
	return (
		<div className="load-failed">
			<p className="error" role="alert">
				Couldn't load {what}.{reason ? ` ${capitalized(reason)}` : ""}
			</p>
			<button type="button" className="ghost" disabled={retrying} onClick={retry}>Try again</button>
		</div>
	);
}
