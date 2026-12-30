import { isComposing } from "@ui-sdk/core";
import { headOf } from "../../../src/text-head.ts";
import {
	forwardRef,
	useEffect,
	useImperativeHandle,
	useRef,
	useState,
} from "react";
import { File as FileIcon, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTitle } from "@ui-sdk/react/popover";
import type { Node as PMNode} from "@milkdown/kit/prose/model";
import { Fragment, Schema, Slice } from '@milkdown/kit/prose/model';
import type { DOMOutputSpec } from '@milkdown/kit/prose/model';
import { EditorState, NodeSelection, Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import type { Transaction } from '@milkdown/kit/prose/state';
import { Step, StepMap, StepResult } from "@milkdown/kit/prose/transform";
import { EditorView } from "@milkdown/kit/prose/view";
import { keymap } from "@milkdown/kit/prose/keymap";
import { baseKeymap, splitBlock } from "@milkdown/kit/prose/commands";
import { closeHistory, history, redo, undo } from "@milkdown/kit/prose/history";
import { inlineChipLabel } from "../../../src/inline-parts.ts";
import { useConfirm } from "../confirm.tsx";
import { bytes } from "../opsShared.tsx";
import { fetchAttachment, fetchAttachmentUrl } from "./attachmentUrl.ts";
import { isInlineImage } from "./inlineImage.ts";
import { downloadInApp } from "../download.ts";
import { openPhoto } from "../photoViewer.tsx";
import type { Photo } from "../photoViewer.tsx";
import { isButtonElement, isElement, matchesOf } from "../domTarget.ts";
import { resolveChip, resolveDraft, subscribe, thumbFor, uploadFailure } from "./uploads.ts";
import { chipKey, chipName, emptyDraft, isImageChip, normalizeDraft, parseChip, sameDraft } from './draft.ts';
import type { Chip, Draft, DraftItem, FileChip } from './draft.ts';
import { quoteBlock } from "./QuoteFab.tsx";

export interface MessageBoxHandle {
	getDraft(): Draft;
	setDraft(draft: Draft): void;
	insertChips(chips: Chip[]): void;
	prepend(draft: Draft): void;
	appendText(text: string): void;
	focus(caret?: "end"): void;
}

export interface MessageBoxProps {
	initial?: Draft | null | undefined;
	onChange?: ((draft: Draft) => void) | undefined;
	onEnter?: ((mode: "steer" | "followUp") => void) | undefined;
	enterAction?: "send" | "newline" | undefined;
	onFiles?: ((files: File[]) => void) | undefined;
	onOpenNote?: ((id: string) => void) | undefined;
	onGoToQuote?: ((messageId: string) => boolean) | undefined;
	onUploadFailed?: ((message: string) => void) | undefined;
	token: string | null;
	ariaLabel?: string | undefined;
	placeholder?: string | undefined;
}

interface PopState {
	chip: Chip;
	anchor: HTMLElement;
	key: string;
	mode: "details" | "quote-comment";
}

const CHIP_LABEL_MAX = 40;
const HELD_KEY_MS = 100;

function chipLabel(chip: Chip): string {
	const name = chipName(chip);
	return name.length > CHIP_LABEL_MAX ? `${headOf(name, CHIP_LABEL_MAX)}…` : name;
}

function chipAria(chip: Chip): string {
	if (chip.kind === "quote") {
		const from = chip.speaker === "assistant" ? " from Goblin" : chip.speaker === "user" ? " from you" : "";
		return `Quote${from}: ${chipLabel(chip)}`;
	}
	if (chip.kind === "note") return `Note ${chip.title}`;
	if (chip.kind === "skill") return `Skill ${chipName(chip)}`;
	return `File ${chipName(chip)}${chip.state === "uploading" ? ", uploading" : ""}`;
}

function skillHost(chip: Chip): string {
	if (chip.kind !== "skill" || "name" in chip.ref) return "";
	try {
		return new URL(chip.ref.url).host;
	} catch {
		return chip.ref.url;
	}
}

function chipOf(node: PMNode): Chip | null {
	return parseChip(node.attrs.chip);
}

const WORD_JOINER = "\u2060";

const boxSchema = new Schema({
	nodes: {
		doc: { content: "paragraph+" },
		paragraph: {
			content: "inline*",
			group: "block",
			parseDOM: [{ tag: "p" }],
			toDOM: () => ["p", 0],
		},
		text: { group: "inline" },
		goblinChip: {
			group: "inline",
			inline: true,
			atom: true,
			attrs: { chip: { default: null } },
			toDOM: (node: PMNode): DOMOutputSpec => {
				const chip = chipOf(node);
				if (chip === null) return ["span", { class: "goblin-chip" }, "?"];
				return [
					"span",
					{
						class: chip.kind === "file" && chip.state === "uploading" ? "goblin-chip uploading" : "goblin-chip",
						"data-goblin-chip": JSON.stringify(chip),
						"aria-label": chipAria(chip),
						contenteditable: "false",
					},
					["span", { class: "goblin-chip-icon", "aria-hidden": "true" }, `${WORD_JOINER}${chip.kind === "quote" ? "❝" : chip.kind === "skill" ? "⚡" : "•"}${WORD_JOINER}`],
					["span", { class: "goblin-chip-name" }, chipLabel(chip)],
					...(chip.kind === "quote" ? [
						["button", {
							class: "quote-comment-pencil",
							type: "button",
							"aria-label": chip.comment ? "Edit quote comment" : "Add quote comment",
							"aria-haspopup": "dialog",
						}, "✎"] satisfies DOMOutputSpec,
					] : []),
				];
			},
			parseDOM: [
				{
					tag: "span[data-goblin-chip]",
					getAttrs: (dom: string | HTMLElement) => {
						if (typeof dom === "string") return false;
						let value: unknown = null;
						try {
							value = JSON.parse(dom.getAttribute("data-goblin-chip") ?? "");
						} catch {
							return false;
						}
						const chip = parseChip(value);
						return chip === null ? false : { chip };
					},
				},
			],
			leafText: (node: PMNode): string => {
				const chip = chipOf(node);
				if (chip === null) return "";
				if (chip.kind === "quote") return quoteBlock(chip.text, chip.speaker ?? undefined) + (chip.comment ? `\n\n${chip.comment}` : "");
				return `[${inlineChipLabel(chip.kind, chipName(chip))}]`;
			},
		},
	},
});

class ShelfStep extends Step {
	constructor(
		readonly before: FileChip[],
		readonly after: FileChip[],
	) {
		super();
	}
	override apply(doc: PMNode) {
		return StepResult.ok(doc);
	}
	override getMap() {
		return StepMap.empty;
	}
	override invert() {
		return new ShelfStep(this.after, this.before);
	}
	override map() {
		return this;
	}
	override toJSON() {
		return { stepType: "shelf", before: this.before, after: this.after };
	}
}

const shelfKey = new PluginKey<FileChip[]>("shelf");

function shelfPlugin(initial: FileChip[]): Plugin<FileChip[]> {
	return new Plugin<FileChip[]>({
		key: shelfKey,
		state: {
			init: () => initial,
			apply: (tr, shelf) => tr.steps.reduce((current, step) => (step instanceof ShelfStep ? step.after : current), shelf),
		},
	});
}

function shelfOf(state: EditorState): FileChip[] {
	return shelfKey.getState(state) ?? [];
}

function withShelf(state: EditorState, tr: Transaction, next: FileChip[]): Transaction {
	const before = shelfOf(state);
	const { shelf } = normalizeDraft({ items: [], shelf: next });
	if (!sameDraft({ items: [], shelf: before }, { items: [], shelf })) tr.step(new ShelfStep(before, shelf));
	return tr;
}

function withPlacedImages(state: EditorState, tr: Transaction): Transaction {
	return withShelf(state, tr, normalizeDraft({ items: itemsFromDoc(tr.doc), shelf: shelfOf(state) }).shelf);
}

const viewBoxes = new WeakMap<Element, EditorView>();

export function boxView(el: Element | null | undefined): EditorView | undefined {
	if (el === null || el === undefined) return undefined;
	const own = viewBoxes.get(el);
	if (own !== undefined) return own;
	const inner = el.querySelector(".message-box");
	return inner === null ? undefined : (viewBoxes.get(inner) ?? undefined);
}

function itemsFromDoc(doc: PMNode): DraftItem[] {
	const items: DraftItem[] = [];
	let current = "";
	const flush = () => {
		if (current !== "") {
			items.push({ type: "text", text: current });
			current = "";
		}
	};
	doc.forEach((para, offset) => {
		if (offset > 0) current += "\n";
		para.forEach((node) => {
			if (node.isText) {
				current += node.text ?? "";
				return;
			}
			if (node.type === boxSchema.nodes.goblinChip) {
				flush();
				const chip = chipOf(node);
				if (chip !== null) items.push({ type: "chip", chip });
			}
		});
	});
	flush();
	return items;
}

function docFromDraft(draft: Draft): PMNode {
	let line: (PMNode | null)[] = [];
	const lines: (PMNode | null)[][] = [line];
	for (const item of normalizeDraft(draft).items) {
		if (item.type === "chip") {
			line.push(boxSchema.nodes.goblinChip.create({ chip: item.chip }));
			continue;
		}
		for (const [i, seg] of item.text.split("\n").entries()) {
			if (i > 0) {
				line = [];
				lines.push(line);
			}
			if (seg !== "") line.push(boxSchema.text(seg));
		}
	}
	return boxSchema.nodes.doc.create(
		null,
		lines.map((line) =>
			boxSchema.nodes.paragraph.create(
				null,
				line.filter((n): n is PMNode => n !== null),
			),
		),
	);
}

type Token = { t: "text"; text: string } | { t: "chip"; chip: Chip } | { t: "break" };

function parseChippedHtml(html: string): Token[] {
	const tokens: Token[] = [];
	const pushText = (text: string) => {
		if (text === "") return;
		const last = tokens[tokens.length - 1];
		if (last !== undefined && last.t === "text") {
			tokens[tokens.length - 1] = { t: "text", text: last.text + text };
			return;
		}
		tokens.push({ t: "text", text });
	};
	const pushBreak = () => {
		const last = tokens[tokens.length - 1];
		if (last === undefined || last.t === "break") return;
		tokens.push({ t: "break" });
	};
	const parsed = new DOMParser().parseFromString(html, "text/html");
	const walk = (node: Node) => {
		if (node.nodeType === 3) {
			pushText(node.nodeValue ?? "");
			return;
		}
		if (!isElement(node)) return;
		const el = node;
		const tag = el.tagName.toLowerCase();
		if (tag === "span" && el.hasAttribute("data-goblin-chip")) {
			let value: unknown = null;
			try {
				value = JSON.parse(el.getAttribute("data-goblin-chip") ?? "");
			} catch {
				value = null;
			}
			const chip = parseChip(value);
			if (chip !== null) tokens.push({ t: "chip", chip });
			else pushText(el.textContent ?? "");
			return;
		}
		if (tag === "br") {
			pushBreak();
			return;
		}
		const block = tag === "p" || tag === "div" || tag === "li" || tag === "pre" || tag === "blockquote" || /^h[1-6]$/.test(tag);
		if (block) pushBreak();
		for (const child of Array.from(el.childNodes)) walk(child);
		if (block) pushBreak();
	};
	walk(parsed.body);
	while (tokens[tokens.length - 1]?.t === "break") tokens.pop();
	return tokens;
}

function itemsFromChippedHtml(html: string, text: string): DraftItem[] {
	const tokens = parseChippedHtml(html);
	if (!tokens.some((t) => t.t === "chip")) return [{ type: "text", text }];
	return tokens.map((token) =>
		token.t === "chip" ? { type: "chip", chip: token.chip } : { type: "text", text: token.t === "break" ? "\n" : token.text },
	);
}

function sliceFromItems(items: DraftItem[]): Slice {
	const doc = docFromDraft({ items, shelf: [] });
	let end = doc.childCount;
	while (end > 1 && doc.child(end - 1).content.size === 0) end--;
	const paragraphs = Array.from({ length: end }, (_, i) => doc.child(i));
	return new Slice(Fragment.fromArray(paragraphs), 1, 1);
}

export const MessageBox = forwardRef<MessageBoxHandle, MessageBoxProps>(function MessageBox(
	{ initial, onChange, onEnter, enterAction, onFiles, onOpenNote, onGoToQuote, onUploadFailed, token, ariaLabel, placeholder },
	ref,
) {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const wrapRef = useRef<HTMLDivElement | null>(null);
	const viewRef = useRef<EditorView | null>(null);
	const hadFocusRef = useRef(false);
	const [shelf, setShelf] = useState<FileChip[]>(() => normalizeDraft(initial ?? { items: [], shelf: [] }).shelf);
	const lastDeleteAt = useRef(0);
	const confirm = useConfirm();
	const [pop, setPop] = useState<PopState | null>(null);
	const [showPlaceholder, setShowPlaceholder] = useState(
		normalizeDraft(initial ?? { items: [], shelf: [] }).items.every(
			(i) => i.type === "text" && i.text.trim() === "",
		),
	);
	const onChangeRef = useRef(onChange);
	const onEnterRef = useRef(onEnter);
	const enterActionRef = useRef(enterAction);
	const onFilesRef = useRef(onFiles);
	const onOpenNoteRef = useRef(onOpenNote);
	const onGoToQuoteRef = useRef(onGoToQuote);
	const onUploadFailedRef = useRef(onUploadFailed);
	const reportedRef = useRef(new Set<string>());
	const syncRef = useRef<() => void>(() => {});
	const popRef = useRef<PopState | null>(null);
	popRef.current = pop;

	onChangeRef.current = onChange;
	onEnterRef.current = onEnter;
	enterActionRef.current = enterAction;
	onFilesRef.current = onFiles;
	onOpenNoteRef.current = onOpenNote;
	onGoToQuoteRef.current = onGoToQuote;
	onUploadFailedRef.current = onUploadFailed;

	const removeImageRef = useRef<(chip: FileChip, fromKeyboard: boolean) => Promise<void>>(async () => {});
	const removeLastFile = (view: EditorView, repeat: boolean): boolean => {
		const now = performance.now();
		const held = repeat || now - lastDeleteAt.current < HELD_KEY_MS;
		lastDeleteAt.current = now;
		const last = shelfOf(view.state).at(-1);
		if (held || view.composing || last === undefined) return false;
		const selection = view.state.selection;
		if (!(selection instanceof TextSelection) || selection.$cursor?.pos !== 1) return false;
		void removeImageRef.current(last, false);
		return true;
	};

	const openPopoverAt = (view: EditorView, pos: number, mode: PopState["mode"] = "details") => {
		const node = view.state.doc.nodeAt(pos);
		if (node === null || node.type !== boxSchema.nodes.goblinChip) return;
		const chip = chipOf(node);
		if (chip === null) return;
		const dom = view.nodeDOM(pos);
		if (!(dom instanceof HTMLElement)) return;
		view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
		setPop({ chip, anchor: dom, key: chipKey(chip), mode });
	};

	const closePopover = (current: PopState) => {
		setPop(null);
		const view = viewRef.current;
		if (view === null) return;
		if (current.mode === "quote-comment") {
			const pos = findChipPos(view, current.key);
			const anchor = pos === null ? null : view.nodeDOM(pos);
			const pencil = anchor instanceof HTMLElement
				? anchor.querySelector<HTMLButtonElement>(".quote-comment-pencil")
				: null;
			if (pencil !== null) {
				pencil.focus({ preventScroll: true });
				return;
			}
		}
		view.focus();
	};

	syncRef.current = () => {
		const view = viewRef.current;
		if (view === null) return;
		const failures = new Map<string, string>();
		const files = shelfOf(view.state);
		const items = itemsFromDoc(view.state.doc);
		const attached = items.flatMap((item) => (item.type === "chip" ? [item.chip] : []));
		for (const chip of [...files, ...attached]) {
			const message = uploadFailure(chip);
			const key = chipKey(chip);
			if (message === null || reportedRef.current.has(key)) continue;
			reportedRef.current.add(key);
			failures.set(key, message);
		}
		const draft = resolveDraft({ items, shelf: files });
		const resolved = withShelf(view.state, resolveChipNodes(view.state), draft.shelf);
		if (resolved.steps.length > 0) {
			view.dispatch(resolved.setMeta("addToHistory", false));
			for (const message of failures.values()) onUploadFailedRef.current?.(message);
			return;
		}
		setShelf(files);
		setShowPlaceholder(draft.items.every((i) => i.type === "text" && i.text.trim() === ""));
		onChangeRef.current?.(draft);
		syncPopover(view);
		for (const message of failures.values()) onUploadFailedRef.current?.(message);
	};

	const syncPopover = (view: EditorView) => {
		const current = popRef.current;
		if (current !== null) {
			const pos = findChipPos(view, current.key);
			if (pos === null) {
				setPop(null);
			} else {
				const dom = view.nodeDOM(pos);
				if (dom instanceof HTMLElement && dom !== current.anchor) {
					setPop({ ...current, anchor: dom });
				}
			}
		}
	};

	useEffect(() => {
		const wrap = wrapRef.current;
		if (wrap === null) return;
		const state = EditorState.create({
			doc: docFromDraft(initial ?? { items: [], shelf: [] }),
			plugins: [
				shelfPlugin(shelf),
				history(),
				keymap({ "Mod-z": undo, "Mod-y": redo, "Shift-Mod-z": redo }),
				keymap({
					Enter: (st, dispatch, view) => {
						if (view === undefined) return false;
						const sel = st.selection;
						if (sel instanceof NodeSelection && sel.node.type === boxSchema.nodes.goblinChip) {
							openPopoverAt(view, sel.from);
							return true;
						}
						if (enterActionRef.current === "newline") return splitBlock(st, dispatch, view);
						if (onEnterRef.current === undefined) return false;
						onEnterRef.current("steer");
						return true;
					},
					"Mod-Enter": (st, dispatch, view) => {
						if (enterActionRef.current !== "newline") return false;
						if (onEnterRef.current === undefined) return splitBlock(st, dispatch, view);
						onEnterRef.current("steer");
						return true;
					},
					"Alt-Enter": (st, dispatch, view) => {
						if (onEnterRef.current === undefined) return splitBlock(st, dispatch, view);
						onEnterRef.current("followUp");
						return true;
					},
					"Shift-Enter": splitBlock,
				}),
				keymap(baseKeymap),
			],
		});
		const view = new EditorView(wrap, {
			state,
			attributes: {
				class: "message-box",
				role: "textbox",
				"aria-multiline": "true",
				"aria-label": ariaLabel ?? "Message draft",
				"data-placeholder": placeholder ?? "Message goblin",
			},
			dispatchTransaction: (tr: Transaction) => {
				const v = viewRef.current;
				if (v === null) return;
				v.updateState(v.state.apply(tr));
				syncRef.current();
			},
			handleKeyDown: (view, event) => {
				if (event.key === "Backspace") return removeLastFile(view, event.repeat);
				return event.key === "Enter" && event.isComposing;
			},
			handleDOMEvents: {
				keydown: (_view, event) => {
					const target = pencilTarget(event);
					if (target === null) return false;
					if (event.key === "Enter" || event.key === " ") {
						event.preventDefault();
						if (!event.repeat) target.click();
					}
					return true;
				},
				mousedown: (_view, event) => pencilTarget(event) !== null,
				beforeinput: (view, event) => {
					const e = event;
					const backward = e.inputType === "deleteContentBackward";
					if (!backward && e.inputType !== "deleteContentForward") return false;
					if (backward && removeLastFile(view, false)) {
						e.preventDefault();
						return true;
					}
					const pos = chipAtDeleteEdge(view, backward);
					if (pos === null) return false;
					const node = view.state.doc.nodeAt(pos);
					if (node === null || node.type !== boxSchema.nodes.goblinChip) return false;
					view.dispatch(view.state.tr.delete(pos, pos + node.nodeSize));
					e.preventDefault();
					return true;
				},
				click: (view, event) => {
					const target = event.target;
					if (!(target instanceof HTMLElement)) return false;
					const chipEl = target.closest(".goblin-chip");
					if (chipEl === null) return false;
					const pos = view.posAtDOM(chipEl, 0);
					const node = view.state.doc.nodeAt(pos);
					if (node === null || node.type !== boxSchema.nodes.goblinChip) return false;
					openPopoverAt(view, pos, target.matches(".quote-comment-pencil") ? "quote-comment" : "details");
					event.preventDefault();
					return true;
				},
			},
			handlePaste: (view, event) => {
				const files = Array.from(event.clipboardData?.items ?? []).flatMap((i) =>
					i.kind === "file" ? (i.getAsFile() ?? []) : [],
				);
				if (files.length > 0) {
					onFilesRef.current?.(files);
					return true;
				}
				const data = event.clipboardData;
				const html = data?.getData("text/html") ?? "";
				if (html !== "" && html.includes("data-goblin-chip")) {
					const text = data?.getData("text/plain") ?? "";
					const tr = view.state.tr.replaceSelection(sliceFromItems(itemsFromChippedHtml(html, text)));
					view.dispatch(withPlacedImages(view.state, tr));
					return true;
				}
				const text = data?.getData("text/plain");
				if (text !== undefined && text !== "") {
					view.dispatch(view.state.tr.replaceSelection(sliceFromItems([{ type: "text", text }])));
					return true;
				}
				return false;
			},
		});
		viewRef.current = view;
		const host = hostRef.current;
		viewBoxes.set(view.dom, view);
		viewBoxes.set(wrap, view);
		if (host !== null) viewBoxes.set(host, view);
		view.dom.addEventListener("focus", () => {
			hadFocusRef.current = true;
		});
		syncRef.current();
		return () => {
			viewBoxes.delete(view.dom);
			viewBoxes.delete(wrap);
			if (host !== null) viewBoxes.delete(host);
			view.destroy();
			viewRef.current = null;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => subscribe(() => syncRef.current()), []);

	const withoutChip = (view: EditorView, keys: Set<string>): Transaction => {
		const tr = view.state.tr;
		const found: number[] = [];
		view.state.doc.descendants((node, pos) => {
			const chip = node.type === boxSchema.nodes.goblinChip ? chipOf(node) : null;
			if (chip !== null && keys.has(chipKey(chip))) found.push(pos);
		});
		for (const pos of found.reverse()) tr.delete(pos, pos + 1);
		return tr;
	};

	const removeImage = async (chip: FileChip, fromKeyboard: boolean) => {
		const view = viewRef.current;
		if (view === null) return;
		if (findChipPos(view, chipKey(chip)) !== null) {
			const ok = await confirm.ask({
				message: `Remove ${chipName(chip)}? Your text mentions it, and the mention goes too.`,
				confirmLabel: "Remove",
				danger: true,
			});
			if (!ok || viewRef.current !== view) return;
		}
		const keys = new Set([chipKey(chip), chipKey(resolveChip(chip) ?? chip)]);
		const left = shelfOf(view.state).filter((other) => !keys.has(chipKey(other)));
		view.dispatch(withShelf(view.state, withoutChip(view, keys), left));
		if (fromKeyboard) view.focus();
	};
	removeImageRef.current = removeImage;

	useImperativeHandle(
		ref,
		() => ({
			getDraft: () => {
				const view = viewRef.current;
				if (view === null) return emptyDraft();
				return resolveDraft({ items: itemsFromDoc(view.state.doc), shelf: shelfOf(view.state) });
			},
			setDraft: (draft: Draft) => {
				const view = viewRef.current;
				if (view === null) return;
				const resolved = normalizeDraft(draft);
				const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, docFromDraft(resolved).content);
				tr.setSelection(TextSelection.near(tr.doc.resolve(Math.max(0, tr.doc.content.size - 1)), -1));
				view.dispatch(withShelf(view.state, tr, resolved.shelf));
			},
			insertChips: (chips: Chip[]) => {
				const view = viewRef.current;
				if (view === null) return;
				for (const chip of chips) {
					const st = view.state;
					const items = itemsFromDoc(st.doc);
					if (chip.kind === "file") {
						const key = chipKey(chip);
						const held = [...shelfOf(st), ...items.flatMap((item) => (item.type === "chip" ? [item.chip] : []))];
						if (held.some((other) => chipKey(other) === key)) continue;
						if (isImageChip(chip) && items.every((item) => item.type === "chip" || item.text.trim() === "")) {
							view.dispatch(withShelf(st, st.tr, [...shelfOf(st), chip]));
							continue;
						}
					}
					const sel = hadFocusRef.current
						? st.selection
						: TextSelection.near(st.doc.resolve(Math.max(0, st.doc.content.size - 1)), -1);
					const { from, to } = sel;
					const before = from > 0 ? st.doc.textBetween(from - 1, from, "\n", "\uFFFC") : "";
					const after =
						to < st.doc.content.size ? st.doc.textBetween(to, to + 1, "\n", "\uFFFC") : "";
					const nodes: PMNode[] = [];
					if (before !== "" && !/^\s$/.test(before)) nodes.push(boxSchema.text(" "));
					nodes.push(boxSchema.nodes.goblinChip.create({ chip }));
					if (after === "" || !/^\s$/.test(after)) nodes.push(boxSchema.text(" "));
					const content = Fragment.fromArray(nodes);
					const tr = from < to ? st.tr.replaceWith(from, to, content) : st.tr.insert(from, content);
					view.dispatch(closeHistory(withPlacedImages(st, tr)));
				}
			},
			prepend: (draft: Draft) => {
				const view = viewRef.current;
				if (view === null) return;
				const resolved = normalizeDraft(draft);
				const incoming = docFromDraft(resolved);
				const current = view.state.doc;
				const currentEmpty =
					current.childCount === 1 && current.child(0).content.size === 0;
				const blocks: PMNode[] = [];
				if (resolved.items.length > 0) incoming.forEach((child) => blocks.push(child));
				if (blocks.length > 0 && !currentEmpty)
					blocks.push(boxSchema.nodes.paragraph.create());
				if (!currentEmpty || blocks.length === 0) current.forEach((child) => blocks.push(child));
				const tr = view.state.tr.replaceWith(0, current.content.size, Fragment.fromArray(blocks));
				view.dispatch(withShelf(view.state, tr, [...resolved.shelf, ...shelfOf(view.state)]));
			},
			appendText: (text: string) => {
				const view = viewRef.current;
				if (view === null || text === "") return;
				const incoming = docFromDraft({ items: [{ type: "text", text }], shelf: [] });
				const blocks: PMNode[] = [];
				view.state.doc.forEach((child) => blocks.push(child));
				incoming.forEach((child) => blocks.push(child));
				view.dispatch(
					view.state.tr.replaceWith(0, view.state.doc.content.size, Fragment.fromArray(blocks)),
				);
			},
			focus: (caret?: "end") => {
				const view = viewRef.current;
				if (view === null) return;
				hadFocusRef.current = true;
				if (caret === "end") {
					const sel = TextSelection.near(
						view.state.doc.resolve(Math.max(0, view.state.doc.content.size - 1)),
						-1,
					);
					view.dispatch(view.state.tr.setSelection(sel));
				}
				view.focus();
			},
		}),
		[],
	);

	return (
		<div className="message-box-host" ref={hostRef}>
			{shelf.length > 0 && (
				<ul className="box-shelf" aria-label="Images">
					{shelf.map((chip) => (
						<ShelfItem key={chipKey(chip)} chip={chip} token={token} onRemove={(fromKeyboard) => void removeImage(chip, fromKeyboard)} />
					))}
				</ul>
			)}
			<div className="message-box-wrap" ref={wrapRef}>
				{showPlaceholder && (
					<span className="box-placeholder" aria-hidden="true">
						{placeholder ?? "Message goblin"}
					</span>
				)}
			</div>
			{pop !== null && (
				<Popover
					key={`${pop.key}:${pop.mode}`}
					open
					onOpenChange={(open) => {
						if (!open) closePopover(pop);
					}}
				>
					<PopoverContent
						anchor={pop.anchor}
						align="start"
						sideOffset={6}
						className="chip-pop"
						{...(pop.mode === "quote-comment" ? { initialFocus: '[aria-label="Quote comment"]' } : {})}
					>
						{pop.mode === "quote-comment" && pop.chip.kind === "quote" ? (
							<QuoteComment
								initial={pop.chip.comment ?? ""}
								onCancel={() => closePopover(pop)}
								onSave={(comment) => {
									const view = viewRef.current;
									const pos = view === null ? null : findChipPos(view, pop.key);
									const node = view === null || pos === null ? null : view.state.doc.nodeAt(pos);
									const chip = parseChip(node?.attrs.chip);
									if (view !== null && pos !== null && chip?.kind === "quote") {
										if (comment === "") delete chip.comment;
										else chip.comment = comment;
										view.dispatch(view.state.tr.setNodeMarkup(pos, null, { chip }));
									}
									closePopover(pop);
								}}
							/>
						) : (
							<ChipDetails
								chip={pop.chip}
								token={token}
								onOpenNote={(id) => onOpenNoteRef.current?.(id)}
								thumbUrl={pop.chip.kind === "file" ? thumbFor(pop.chip) : undefined}
								onViewPhoto={(photo) => {
									setPop(null);
									openPhoto(photo, viewRef.current?.dom ?? null);
								}}
								{...(onGoToQuoteRef.current === undefined
									? {}
									: {
											onGoToQuote: (id: string) => {
												const found = onGoToQuoteRef.current?.(id) ?? false;
												if (found) setPop(null);
												return found;
											},
										})}
								onRemove={() => {
									const view = viewRef.current;
									if (view !== null) view.dispatch(withoutChip(view, new Set([pop.key])));
									closePopover(pop);
								}}
							/>
						)}
					</PopoverContent>
				</Popover>
			)}
			{confirm.view}
		</div>
	);
});

function resolveChipNodes(state: EditorState): Transaction {
	const tr = state.tr;
	const lost: { from: number; to: number }[] = [];
	state.doc.descendants((node, pos) => {
		if (node.type !== boxSchema.nodes.goblinChip) return;
		const chip = chipOf(node);
		if (chip === null) return;
		const next = resolveChip(chip);
		if (next === null) lost.push({ from: pos, to: pos + node.nodeSize + extraSpace(state.doc, pos, node.nodeSize) });
		else if (next !== chip) tr.setNodeAttribute(pos, "chip", next);
	});
	for (const { from, to } of lost.reverse()) tr.delete(from, to);
	return tr;
}

function extraSpace(doc: PMNode, pos: number, size: number): number {
	const end = pos + size;
	if (end >= doc.content.size || doc.textBetween(end, end + 1, "\n", "\uFFFC") !== " ") return 0;
	if (doc.resolve(pos).parentOffset === 0) return 1;
	return /\s/.test(doc.textBetween(pos - 1, pos, "\n", "\uFFFC")) ? 1 : 0;
}

function QuoteComment({ initial, onSave, onCancel }: {
	initial: string;
	onSave: (comment: string) => void;
	onCancel: () => void;
}) {
	const [comment, setComment] = useState(initial);
	return (
		<div className="chip-details">
			<PopoverTitle className="chip-details-name">Quote comment</PopoverTitle>
			<textarea
				autoFocus
				aria-label="Quote comment"
				className="quote-comment-field"
				rows={3}
				value={comment}
				onInput={(event) => setComment(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (isComposing(event)) return;
					if (event.key === "Enter") event.stopPropagation();
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						onCancel();
					}
				}}
			/>
			<button type="button" onClick={() => onSave(comment.trim())}>Save</button>
			<button type="button" onClick={onCancel}>Cancel</button>
		</div>
	);
}

function pencilTarget(event: Event): HTMLButtonElement | null {
	const target = event.target;
	return isButtonElement(target) && matchesOf(target, ".quote-comment-pencil") ? target : null;
}

function chipAtDeleteEdge(view: EditorView, backward: boolean): number | null {
	const sel = view.state.selection;
	if (sel instanceof NodeSelection && sel.node.type === boxSchema.nodes.goblinChip) return sel.from;
	const cursor = sel instanceof TextSelection ? sel.$cursor : null;
	if (cursor !== null) {
		const node = backward ? cursor.nodeBefore : cursor.nodeAfter;
		if (node !== null && node !== undefined && node.type === boxSchema.nodes.goblinChip) {
			return backward ? sel.from - node.nodeSize : sel.to;
		}
	}
	const dom = view.dom.ownerDocument.getSelection()?.anchorNode ?? null;
	const el = dom === null ? null : dom.nodeType === 1 ? (isElement(dom) ? dom : null) : dom.parentElement;
	const chipEl = el === null ? null : el.closest(".goblin-chip");
	if (chipEl === null || chipEl === undefined) return null;
	const pos = view.posAtDOM(chipEl, 0);
	return view.state.doc.nodeAt(pos)?.type === boxSchema.nodes.goblinChip ? pos : null;
}

function findChipPos(view: EditorView, key: string): number | null {
	let found: number | null = null;
	view.state.doc.descendants((node, pos) => {
		if (found !== null) return false;
		if (node.type === boxSchema.nodes.goblinChip) {
			const chip = chipOf(node);
			if (chip !== null && chipKey(chip) === key) {
				found = pos;
				return false;
			}
		}
		return true;
	});
	return found;
}

function useRemoteThumb(chip: FileChip, token: string | null): string | undefined {
	const [remote, setRemote] = useState<string | null>(null);
	useEffect(() => {
		if (!isImageChip(chip) || chip.state !== "ready" || thumbFor(chip) !== undefined) return;
		let live = true;
		let url: string | null = null;
		void fetchAttachmentUrl(token, chip.ref.path).then(
			(u) => {
				if (live) {
					url = u;
					setRemote(u);
				} else {
					URL.revokeObjectURL(u);
				}
			},
			(error: unknown) => {
				console.warn("Couldn't load an attachment's thumbnail", error);
			},
		);
		return () => {
			live = false;
			if (url !== null) URL.revokeObjectURL(url);
		};
	}, [chip, token]);
	return thumbFor(chip) ?? remote ?? undefined;
}

function ShelfItem({ chip, token, onRemove }: { chip: FileChip; token: string | null; onRemove: (fromKeyboard: boolean) => void }) {
	const src = useRemoteThumb(chip, token);
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const name = chipName(chip);
	return (
		<li className="box-shelf-item" data-state={chip.state}>
			<button
				type="button"
				className="box-shelf-open"
				aria-label={`Image ${name}${chip.state === "uploading" ? ", uploading" : ""}`}
				title={name}
				onClick={(event) => {
					if (src !== undefined) openPhoto({ name, src }, event.currentTarget);
					else setAnchor(event.currentTarget);
				}}
			>
				{src !== undefined ? (
					<img src={src} alt="" />
				) : (
					<span className="box-shelf-icon" aria-hidden="true">
						{chip.state === "ready" && <FileIcon size={16} />}
					</span>
				)}
			</button>
			<button
				type="button"
				className="box-shelf-remove"
				aria-label={`Remove ${name}`}
				onMouseDown={(event) => event.preventDefault()}
				onClick={(event) => onRemove(event.detail === 0)}
			>
				<X size={12} aria-hidden="true" />
			</button>
			{anchor !== null && (
				<Popover open onOpenChange={(open) => { if (!open) setAnchor(null); }}>
					<PopoverContent anchor={anchor} align="start" sideOffset={6} className="chip-pop">
						<ChipDetails
							chip={chip}
							token={token}
							onOpenNote={() => {}}
							onViewPhoto={(photo) => {
								setAnchor(null);
								openPhoto(photo, anchor);
							}}
							onRemove={() => onRemove(false)}
						/>
					</PopoverContent>
				</Popover>
			)}
		</li>
	);
}

export function ChipDetails({
	chip,
	token,
	thumbUrl,
	onOpenNote,
	onGoToQuote,
	onViewPhoto,
	onRemove,
	readOnly = false,
}: {
	chip: Chip;
	token: string | null;
	thumbUrl?: string | undefined;
	onOpenNote: (id: string) => void;
	onGoToQuote?: (id: string) => boolean;
	onViewPhoto: (photo: Photo) => void;
	onRemove: () => void;
	readOnly?: boolean | undefined;
}) {
	const [openError, setOpenError] = useState<string | null>(null);
	const [quoteError, setQuoteError] = useState<string | null>(null);
	const readyFile = chip.kind === "file" && chip.state === "ready";
	const messageId = chip.kind === "quote" ? chip.messageId : undefined;
	const openImage = readyFile && isInlineImage(chip.ref.mediaType);
	const downloadFile = readyFile && !isInlineImage(chip.ref.mediaType);
	const viewPhoto = () => {
		if (chip.kind !== "file" || chip.state !== "ready") return;
		const { path, filename } = chip.ref;
		onViewPhoto({
			name: filename,
			src: thumbUrl ?? (async () => (await fetchAttachment(token, path)).blob()),
		});
	};
	const open = () => {
		if (chip.kind !== "file" || chip.state !== "ready") return;
		const { path, filename } = chip.ref;
		setOpenError(null);
		if (downloadInApp(filename, () => fetchAttachment(token, path))) return;
		void fetchAttachmentUrl(token, path).then(
			(u) => {
				const a = document.createElement("a");
				a.href = u;
				a.download = filename;
				a.click();
				setTimeout(() => URL.revokeObjectURL(u), 60000);
			},
			(e: unknown) => {
				setOpenError(e instanceof Error ? e.message : "download failed");
			},
		);
	};
	return (
		<div className="chip-details">
			<p className="chip-details-name">{chipName(chip)}</p>
			{chip.kind === "file" && (
				<p className="chip-details-meta">
					{chip.state === "ready"
						? `${chip.ref.mediaType} · ${bytes(chip.ref.size)}`
						: `upload ${chip.state}`}
				</p>
			)}
			{chip.kind === "skill" && (
				<p className="chip-details-meta">
					{"name" in chip.ref ? "Skill from your catalog" : `Skill from ${skillHost(chip)}`}
				</p>
			)}
			{chip.kind === "quote" && (
				<>
					<p className="chip-details-quote">{chip.text}</p>
					<p className="chip-details-meta">
						{chip.speaker === "assistant" ? "From Goblin's reply" : chip.speaker === "user" ? "From your message" : "Source unknown"}
					</p>
					{messageId !== undefined && onGoToQuote !== undefined && (
						<button type="button" onClick={() => {
							if (!onGoToQuote(messageId)) setQuoteError("That message is not on screen.");
						}}>Go to message</button>
					)}
					{quoteError !== null && <p role="status">{quoteError}</p>}
				</>
			)}
			{openImage && (
				<button type="button" onClick={viewPhoto}>
					Open
				</button>
			)}
			{downloadFile && (
				<button type="button" onClick={open}>
					Download
				</button>
			)}
			{chip.kind === "note" && (
				<button type="button" onClick={() => onOpenNote(chip.id)}>
					Open note
				</button>
			)}
			{!readOnly && (
				<button type="button" onClick={onRemove}>
					Remove
				</button>
			)}
			{openError !== null && <p className="chip-details-error">{openError}</p>}
		</div>
	);
}
