const SETTLE_MS = 500;

const held = new Set<symbol>();
const waiting = new Set<() => void>();

function runWaiting(): void {
	if (held.size > 0) return;
	for (const run of waiting) {
		waiting.delete(run);
		run();
	}
}

export function holdReload(): () => void {
	const hold = Symbol();
	held.add(hold);
	return () => {
		if (held.delete(hold) && held.size === 0) setTimeout(runWaiting, SETTLE_MS);
	};
}

export function whenNothingHeld(run: () => void): void {
	waiting.add(run);
	runWaiting();
}
