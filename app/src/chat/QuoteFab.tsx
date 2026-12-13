// Select-to-quote: the selection pill, quote-draft formatting, and
// speaker attribution.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { nodeOf } from "../domTarget.ts";

// Who wrote a quoted selection. The annotation names the retention
// document's speaker labels (Operator/Goblin) so both readers — Goblin
// in chat and memory extraction — see whose words the blockquote holds;
// unattributed quotes used to extract as the operator's own statements
// (#182).
export type QuoteSpeaker = "user" | "assistant";

type QuoteButtonPlacement = { x: number; y: number | null };
const quoteButtonSize = { width: 72, height: 32 };
const touchSelectionQuietMs = 180;

export function quoteButtonPosition({
	lineRects,
	pointer,
	viewport,
	bounds,
	dockBottom = bounds.bottom,
}: {
	lineRects: DOMRect[];
	pointer: { x: number; y: number } | null;
	viewport: { width: number; height: number };
	bounds: Pick<DOMRect, "top" | "right" | "bottom" | "left">;
	dockBottom?: number;
}): QuoteButtonPlacement | null {
	const top = Math.max(bounds.top, 0);
	const bottom = Math.min(bounds.bottom, viewport.height);
	const visibleBottom = Math.min(Math.max(bounds.bottom, dockBottom), viewport.height);
	const visible = lineRects.filter((rect) => rect.bottom > top && rect.top < visibleBottom);
	const last = visible.reduce<DOMRect | undefined>((lowest, rect) =>
		lowest === undefined || rect.bottom >= lowest.bottom ? rect : lowest, undefined);
	if (last === undefined) return null;
	const follows = pointer !== null && visible.some((r) =>
		pointer.x >= r.left - 8 && pointer.x <= r.right + 8 &&
		pointer.y >= r.top - 8 && pointer.y <= r.bottom + 8,
	);
	const minX = Math.max(bounds.left, 0) + 8;
	const maxX = Math.min(bounds.right, viewport.width) - 8 - quoteButtonSize.width;
	const x = Math.max(minX, Math.min(follows ? pointer.x : last.right, maxX));
	const y = last.bottom + 6;
	return { x, y: y + quoteButtonSize.height + 8 <= bottom ? y : null };
}

export function quoteSourceNote(speaker: QuoteSpeaker): string {
	return speaker === "assistant"
		? "[quoting Goblin's earlier reply]"
		: "[quoting the operator's earlier message]";
}

export function quoteBlock(text: string, speaker?: QuoteSpeaker): string {
	const block = text
		.trim()
		.split("\n")
		.map((l) => (l.trim() === "" ? ">" : `> ${l}`))
		.join("\n");
	return speaker === undefined ? block : `${quoteSourceNote(speaker)}\n${block}`;
}

// The selection's element, or null with no selection — used both to
// keep the pill inside the transcript and to find the quoted bubble.
function selectionElement(sel: Selection | null): Element | null {
	if (sel === null || sel.rangeCount === 0) return null;
	const node = sel.getRangeAt(0).commonAncestorContainer;
	return node instanceof Element ? node : node.parentElement;
}

// Speaker of a quoted selection: the message bubble's class says who
// wrote it. No bubble — a selection across messages or in transcript
// chrome — has no speaker; that quote lands unattributed, as before.
export function quoteSpeaker(el: Element | null): QuoteSpeaker | null {
	const msg = el?.closest(".msg") ?? null;
	if (msg?.classList.contains("user")) return "user";
	if (msg?.classList.contains("assistant")) return "assistant";
	return null;
}

export function QuoteFab({
	root,
	onQuote,
}: {
	root: RefObject<HTMLElement | null>;
	onQuote: (text: string, speaker: QuoteSpeaker | null, messageId: string | null) => void;
}) {
	const dockRef = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<QuoteButtonPlacement | null>(null);
	const docked = pos?.y === null;
	useLayoutEffect(() => {
		if (!docked) return;
		const el = root.current;
		const dock = dockRef.current;
		const selection = document.getSelection();
		if (el === null || dock === null || !selection?.rangeCount || selection.isCollapsed) return;
		const bottom = el.getBoundingClientRect().bottom;
		const row = dock.getBoundingClientRect();
		const hidden = Array.from(selection.getRangeAt(0).getClientRects()).reduce((depth, rect) =>
			rect.width > 0 && rect.top < row.bottom ? Math.max(depth, rect.bottom - bottom) : depth, 0);
		if (hidden > 0) el.scrollTop += Math.min(row.height, Math.ceil(hidden + 6));
	}, [docked, root]);
	useEffect(() => {
		let pointer: { x: number; y: number } | null = null;
		let heldMouse = false;
		let hiddenByEscape = false;
		let touchSelection = window.navigator.maxTouchPoints > 0;
		let touching = false;
		let touchTimer: ReturnType<typeof setTimeout> | null = null;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const update = () => {
			if (touchSelection && (touching || touchTimer !== null)) return;
			const sel = document.getSelection();
			const el = root.current;
			if (
				sel === null ||
				el === null ||
				sel.isCollapsed ||
				sel.rangeCount === 0 ||
				sel.toString().trim() === ""
			) {
				setPos(null);
				return;
			}
			const range = sel.getRangeAt(0);
			const container = selectionElement(sel);
			if (container === null || !el.contains(container)) {
				setPos(null);
				return;
			}
			const bounds = el.getBoundingClientRect();
			const next = quoteButtonPosition({
				lineRects: Array.from(range.getClientRects()).filter((rect) => rect.width > 0),
				pointer,
				viewport: { width: window.innerWidth, height: window.innerHeight },
				bounds,
				dockBottom: dockRef.current?.getBoundingClientRect().bottom ?? bounds.bottom,
			});
			if (heldMouse || hiddenByEscape) setPos(null);
			else setPos(next);
		};
		const settleTouchSelection = () => {
			if (touchTimer !== null) clearTimeout(touchTimer);
			touchTimer = setTimeout(() => {
				touchTimer = null;
				update();
			}, touchSelectionQuietMs);
		};
		const touchChange = (event: TouchEvent) => {
			touchSelection = true;
			pointer = null;
			touching = event.touches.length > 0;
			if (!touching) settleTouchSelection();
		};
		const pointerDown = (event: PointerEvent) => {
			if (event.pointerType === "touch") {
				touchSelection = true;
				pointer = null;
			}
			if (event.pointerType === "mouse" && event.button === 0 && root.current?.contains(nodeOf(event.target))) {
				touchSelection = false;
				heldMouse = true;
				pointer = { x: event.clientX, y: event.clientY };
				setPos(null);
			}
		};
		const pointerUp = (event: PointerEvent) => {
			if (event.pointerType !== "mouse" || !heldMouse) return;
			heldMouse = false;
			pointer = { x: event.clientX, y: event.clientY };
			update();
		};
		const keyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") { hiddenByEscape = true; setPos(null); }
			else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
				touchSelection = false;
				pointer = null;
				hiddenByEscape = false;
			}
		};
		const scroll = () => {
			setPos((current) => current?.y === null ? current : null);
			if (timer !== null) clearTimeout(timer);
			timer = setTimeout(() => update(), 150);
		};
		const repeatedClick = (event: MouseEvent) => {
			if (event.detail >= 2 && root.current?.contains(nodeOf(event.target))) { pointer = null; update(); }
		};
		const selectionChange = () => {
			hiddenByEscape = false;
			if (touchSelection) settleTouchSelection();
			else update();
		};
		document.addEventListener("selectionchange", selectionChange);
		document.addEventListener("pointerdown", pointerDown);
		document.addEventListener("pointerup", pointerUp);
		document.addEventListener("touchstart", touchChange, { capture: true, passive: true });
		document.addEventListener("touchend", touchChange, { capture: true, passive: true });
		document.addEventListener("touchcancel", touchChange, { capture: true, passive: true });
		document.addEventListener("keydown", keyDown);
		document.addEventListener("click", repeatedClick);
		window.addEventListener("resize", update);
		const el = root.current;
		el?.addEventListener("scroll", scroll);
		return () => {
			document.removeEventListener("selectionchange", selectionChange);
			document.removeEventListener("pointerdown", pointerDown);
			document.removeEventListener("pointerup", pointerUp);
			document.removeEventListener("touchstart", touchChange, true);
			document.removeEventListener("touchend", touchChange, true);
			document.removeEventListener("touchcancel", touchChange, true);
			document.removeEventListener("keydown", keyDown);
			document.removeEventListener("click", repeatedClick);
			window.removeEventListener("resize", update);
			el?.removeEventListener("scroll", scroll);
			if (timer !== null) clearTimeout(timer);
			if (touchTimer !== null) clearTimeout(touchTimer);
		};
	}, [root]);
	return (
		<div className="quote-dock" ref={dockRef}>
			{pos !== null && (
				<button
					type="button"
					className="quote-fab"
					data-docked={docked ? "" : undefined}
					style={{ ...quoteButtonSize, ...(pos.y === null ? {} : { left: pos.x, top: pos.y }) }}
					onPointerDown={(e) => e.preventDefault()}
					onClick={() => {
						const sel = document.getSelection();
						const text = sel === null ? "" : sel.toString();
						const element = selectionElement(sel);
						const speaker = quoteSpeaker(element);
						const messageId = element?.closest(".msg")?.getAttribute("data-message-id") ?? null;
						sel?.removeAllRanges();
						setPos(null);
						if (text.trim() !== "") onQuote(text, speaker, messageId);
					}}
				>
					Quote
				</button>
			)}
		</div>
	);
}
