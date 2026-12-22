import { useEffect, useRef, useState } from "react";

const openSheets: symbol[] = [];

function canTakeFocus(el: Element | null): el is HTMLElement {
	return el?.isConnected === true && "focus" in el && typeof el.focus === "function";
}

function menuTrigger(from: Element | null): Element | null {
	const id = from?.closest('[role="menu"]')?.getAttribute("aria-labelledby");
	return id === null || id === undefined ? null : document.getElementById(id);
}

export function useSheet(onClose: () => void, openedBy?: Element | null): void {
	const [origin] = useState(() => {
		const opener = openedBy ?? document.activeElement;
		return { opener, trigger: menuTrigger(opener) };
	});
	const close = useRef(onClose);
	useEffect(() => {
		close.current = onClose;
	}, [onClose]);
	useEffect(() => {
		const me = Symbol();
		openSheets.push(me);
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented || openSheets.at(-1) !== me) return;
			e.preventDefault();
			close.current();
		};
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("keydown", onKey);
			openSheets.splice(openSheets.indexOf(me), 1);
			const lost = document.activeElement === null || document.activeElement === document.body;
			if (!lost) return;
			if (canTakeFocus(origin.opener)) origin.opener.focus();
			else if (canTakeFocus(origin.trigger)) origin.trigger.focus();
		};
	}, [origin]);
}
