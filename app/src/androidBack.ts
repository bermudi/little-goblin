const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"][popover], .ctx-pop';
const NOT_CLOSABLE = "[hidden], .hook-reveals";

declare global {
	interface Window {
		goblinBack?: (canGoBack: boolean) => boolean;
	}
}

function closeTopOverlay(doc: Document): boolean {
	const open = [...doc.querySelectorAll(OVERLAYS)].filter((el) => el.closest(NOT_CLOSABLE) === null);
	const top = open.at(-1);
	if (top === undefined) return false;
	const focused = doc.activeElement;
	const from = focused !== null && open.some((el) => el.contains(focused)) ? focused : top;
	from.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
	return true;
}

export function startAndroidBack(goToChats: () => boolean): () => void {
	window.goblinBack = (canGoBack) => closeTopOverlay(document) || (!canGoBack && goToChats());
	return () => {
		delete window.goblinBack;
	};
}
