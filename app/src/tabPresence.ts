const LOCK_PREFIX = "goblin.tab:";

let tabId = crypto.randomUUID();
let heldTab: Promise<string | null> | null = null;

function lockManager(): LockManager | null {
	if (typeof navigator === "undefined") return null;
	const locks = navigator.locks;
	if (!locks || typeof locks.request !== "function" || typeof locks.query !== "function") return null;
	return locks;
}

export function _resetTabPresenceForTest(): void {
	tabId = crypto.randomUUID();
	heldTab = null;
}

export function holdTab(): Promise<string | null> {
	if (heldTab !== null) return heldTab;
	const locks = lockManager();
	if (locks === null) {
		heldTab = Promise.resolve(null);
		return heldTab;
	}
	const id = tabId;
	heldTab = new Promise<string | null>((resolve) => {
		let granted = false;
		const fail = (err: unknown) => {
			if (granted) return;
			console.warn("tab presence lock request failed", err instanceof Error ? err.name : "unknown");
			resolve(null);
		};
		try {
			const request = locks.request(`${LOCK_PREFIX}${id}`, { mode: "exclusive" }, () => {
				granted = true;
				resolve(id);
				return new Promise<void>(() => {});
			});
			void request.catch(fail);
		} catch (err) {
			fail(err);
		}
	});
	return heldTab;
}

export async function liveTabs(): Promise<Set<string>> {
	const ids = new Set<string>();
	const locks = lockManager();
	if (locks === null) return ids;
	try {
		const state = await locks.query();
		for (const lock of state.held ?? []) {
			if (typeof lock.name !== "string") continue;
			if (lock.name.startsWith(LOCK_PREFIX)) ids.add(lock.name.slice(LOCK_PREFIX.length));
		}
	} catch (err) {
		console.warn("tab presence lock query failed", err instanceof Error ? err.name : "unknown");
	}
	return ids;
}
