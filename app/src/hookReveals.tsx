import { useEffect, useState, useSyncExternalStore } from "react";

export interface HookReveal {
	url: string;
	name: string | null;
	programId?: number;
}

let reveals: readonly (HookReveal & { key: number })[] = [];
let issued = 0;
const listeners = new Set<() => void>();

function publish(next: typeof reveals) {
	reveals = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

const snapshot = () => reveals;

export function revealHookUrl(reveal: HookReveal): void {
	const kept = reveals.filter((old) => reveal.programId === undefined || old.programId !== reveal.programId);
	publish([...kept, { ...reveal, key: ++issued }]);
}

export function retireHookReveals(programId: number): void {
	if (reveals.some((old) => old.programId === programId)) {
		publish(reveals.filter((old) => old.programId !== programId));
	}
}

export function HookUrlReveals() {
	const shown = useSyncExternalStore(subscribe, snapshot, snapshot);
	const pending = shown.length > 0;
	useEffect(() => {
		if (!pending) return;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [pending]);
	if (!pending) return null;
	return (
		<div className="hook-reveals">
			{shown.map((reveal) => (
				<div key={reveal.key} className="hook-reveal" role="dialog" aria-label="Webhook URL">
					<div className="hook-reveal-title">
						{reveal.name === null ? "Webhook URL" : `Webhook URL for “${reveal.name}”`}
					</div>
					<SecretReveal url={reveal.url} />
					<button type="button" onClick={() => publish(reveals.filter((old) => old.key !== reveal.key))}>
						Done
					</button>
				</div>
			))}
		</div>
	);
}

function SecretReveal({ url }: { url: string }) {
	const [copied, setCopied] = useState<boolean | null>(null);
	return (
		<div className="secret-reveal">
			<div className="cap">Shown once. Copy it now and keep it secret.</div>
			<pre>{url}</pre>
			<button
				type="button"
				onClick={() => {
					void navigator.clipboard
						.writeText(url)
						.then(() => setCopied(true))
						.catch(() => setCopied(false));
				}}
			>
				{copied === true ? "Copied" : "Copy URL"}
			</button>
			{copied === false && <p className="error" role="alert">Couldn't copy. Select the URL and copy it yourself.</p>}
		</div>
	);
}
