import { useEffect, useRef, useState } from "react";

const openSheets: symbol[] = [];

function canTakeFocus(el: Element | null): el is HTMLElement {
	return el?.isConnected === true && "focus" in el && typeof el.focus === "function";
}

export function useSheet(onClose: () => void, openedBy?: Element | null): void {
	const [opener] = useState(() => openedBy ?? document.activeElement);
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
			if (lost && canTakeFocus(opener)) opener.focus();
		};
	}, [opener]);
}
