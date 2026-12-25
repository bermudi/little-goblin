// Outline contract: one dash per operator message (assistant turns are
// not sections), titles come from the message's first text line with a
// kind fallback for media-only sends, a click jumps the transcript to the
// section, the scroll spy marks the section in view, and hovering a dash
// shows one card with the section's message and the reply's opening. The DOM is real
// (happy-dom); only per-element layout rects are stubbed, which is the
// layout engine's job, not the component's.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { UIMessage } from "ai";
import { Window } from "happy-dom";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Outline, outlinePreview, outlineTitle } from "./Outline.tsx";

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let installed: string[] = [];

const installGlobal = (name: string, value: unknown) => {
	Reflect.set(globalThis, name, value);
	installed.push(name);
};

beforeEach(() => {
	win = new Window();
	const div = win.document.createElement("div");
	win.document.body.appendChild(div);
	container = div as unknown as HTMLElement;
	installed = [];
	installGlobal("window", win);
	installGlobal("document", win.document);
	installGlobal("Event", win.Event);
	installGlobal("MouseEvent", win.MouseEvent);
	installGlobal("getComputedStyle", win.getComputedStyle);
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
	if (root !== null) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	await win.happyDOM.close();
	for (const name of installed) Reflect.deleteProperty(globalThis, name);
	installed = [];
	Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

const settle = async () => {
	await act(async () => {
		await new Promise((r) => setTimeout(r, 10));
	});
};

const msg = (id: string, role: UIMessage["role"], text?: string): UIMessage =>
	({
		id,
		role,
		parts: text === undefined ? [] : [{ type: "text", text }],
	}) as UIMessage;

// Mirrors ChatView's mounting contract: anchors carry data-outline-anchor
// on the message row, the Outline shares the transcript's scroll ref.
function Harness({ messages }: { messages: UIMessage[] }) {
	const ref = useRef<HTMLDivElement | null>(null);
	return (
		<div ref={ref} className="transcript">
			<div className="transcript-inner">
				{messages.map((m) => (
					<div
						key={m.id}
						className={`msg ${m.role}`}
						data-outline-anchor={m.role === "user" ? m.id : undefined}
					/>
				))}
			</div>
			<Outline messages={messages} scrollRef={ref} />
		</div>
	);
}

const mount = async (messages: UIMessage[]) => {
	root = createRoot(container);
	await act(async () => {
		root?.render(<Harness messages={messages} />);
	});
	await settle();
};

const entries = (): HTMLButtonElement[] => [
	...container.querySelectorAll<HTMLButtonElement>(".outline button"),
];

describe("outlineTitle", () => {
	test("first line of text wins", () => {
		expect(outlineTitle(msg("a", "user", "first question\nsecond line"))).toBe("first question");
	});

	test("inline chip labels remain in the outline title at their text position", () => {
		expect(
			outlineTitle({
				id: "inline",
				role: "user",
				parts: [
					{ type: "text", text: "look at " },
					{ type: "data-note", data: { id: "n-1", title: "Budget", inline: true } },
					{ type: "text", text: " please" },
				],
			} as UIMessage),
		).toBe("look at [Budget] please");
	});

	test("media-only sends fall back to the staged chip kind", () => {
		const file = { type: "file", mediaType: "image/png" } as unknown as UIMessage["parts"][number];
		const note = { type: "data-note", data: {} } as unknown as UIMessage["parts"][number];
		const skill = { type: "data-skill", data: {} } as unknown as UIMessage["parts"][number];
		expect(outlineTitle({ id: "a", role: "user", parts: [file] } as UIMessage)).toBe("attachment");
		expect(outlineTitle({ id: "b", role: "user", parts: [note] } as UIMessage)).toBe("note");
		expect(outlineTitle({ id: "c", role: "user", parts: [skill] } as UIMessage)).toBe("skill");
		expect(outlineTitle(msg("d", "user"))).toBe("message");
	});
});

test("a message that is only an uploaded file is titled as an attachment", () => {
	const sent = {
		id: "a",
		role: "user",
		parts: [{ type: "data-attachment", data: { path: "u/photo.png", mediaType: "image/png", filename: "photo.png", size: 3 } }],
	} as UIMessage;
	expect(outlineTitle(sent)).toBe("attachment");
});

describe("a fired reminder", () => {
	test("gets no dash, and its reply is not shown as the answer to the message above", async () => {
		const reminder = {
			...msg("r", "user", '[watch #1 fired] Water\n\n<event source="watch">\n{"target":{"kind":"time"}}\n</event>'),
			metadata: { goblinOrigin: "watch" },
		} as UIMessage;
		await mount([
			msg("a", "user", "first"), msg("b", "assistant", "first answer"),
			reminder, msg("c", "assistant", "reminder reply"),
			msg("d", "user", "second"), msg("e", "assistant", "second answer"),
		]);
		expect(entries()).toHaveLength(2);
		await act(async () => {
			entries()[0]?.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
		});
		await settle();
		expect(container.querySelector(".outline-card-preview")?.textContent).toBe("first answer");
	});
});

describe("outlinePreview", () => {
	test("squashes whitespace from the last reply, none without one", () => {
		expect(outlinePreview([])).toBeNull();
		expect(
			outlinePreview([msg("a", "assistant", "one\n\n  two"), msg("b", "assistant", "x\ny  z")]),
		).toBe("x y z");
		expect(outlinePreview([msg("a", "assistant")])).toBeNull();
	});
});

describe("Outline", () => {
	test("hovering a dash fans its neighbours and shows one card with the reply", async () => {
		await mount([
			msg("u1", "user", "first"),
			msg("a1", "assistant", "first answer"),
			msg("u2", "user", "second"),
			msg("a2", "assistant", "second answer"),
			msg("u3", "user", "third"),
		]);
		expect(container.querySelector(".outline-card")).toBeNull();
		const dashes = () => [...container.querySelectorAll<HTMLElement>(".outline-dash")];
		// At rest every dash is the short resting width.
		expect(dashes().map((d) => d.style.transform)).toEqual(
			Array(3).fill("translateY(-50%) scaleX(0.333)"),
		);
		await act(async () => {
			entries()[1]?.dispatchEvent(
				new win.MouseEvent("mouseover", { bubbles: true }) as unknown as Event,
			);
		});
		expect(dashes().map((d) => d.style.transform)).toEqual([
			"translateY(-50%) scaleX(0.667)",
			"translateY(-50%) scaleX(1)",
			"translateY(-50%) scaleX(0.667)",
		]);
		expect(container.querySelectorAll(".outline-card").length).toBe(1);
		expect(container.querySelector(".outline-card-title")?.textContent).toBe("second");
		expect(container.querySelector(".outline-card-preview")?.textContent).toBe("second answer");
		await act(async () => {
			container
				.querySelector(".outline")
				?.dispatchEvent(new win.MouseEvent("mouseout", { bubbles: true }) as unknown as Event);
		});
		expect(container.querySelector(".outline-card")).toBeNull();
	});

	test("one entry per operator message, none for replies", async () => {
		await mount([
			msg("u1", "user", "first"),
			msg("a1", "assistant", "answer"),
			msg("u2", "user", "second"),
		]);
		const buttons = entries();
		expect(buttons.length).toBe(2);
		expect(buttons[0]?.getAttribute("aria-label")).toBe("Jump: first");
		expect(buttons[1]?.getAttribute("aria-label")).toBe("Jump: second");
	});

	test("no sections, no rail", async () => {
		await mount([msg("a1", "assistant", "answer")]);
		expect(container.querySelector(".outline")).toBeNull();
	});

	test("a click jumps the transcript to the section, headroom included", async () => {
		await mount([msg("u1", "user", "first"), msg("u2", "user", "second")]);
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		transcript.scrollTop = 100;
		// happy-dom rects read zero, so the jump's arithmetic is exactly
		// what the assertion pins: target(0) − container(0) − headroom(12).
		await act(async () => {
			entries()[1]?.dispatchEvent(
				new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event,
			);
		});
		expect(transcript.scrollTop).toBe(88);
	});

	test("the scroll spy marks the section in view", async () => {
		await mount([msg("u1", "user", "first"), msg("u2", "user", "second")]);
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		const anchors = [...transcript.querySelectorAll<HTMLElement>("[data-outline-anchor]")];
		const [first, second] = anchors;
		if (first === undefined || second === undefined) throw new Error("missing anchors");
		first.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
		second.getBoundingClientRect = () => ({ top: -50 }) as DOMRect;
		transcript.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;

		await act(async () => {
			transcript.dispatchEvent(new win.Event("scroll") as unknown as Event);
		});
		await settle();

		expect(entries()[0]?.getAttribute("aria-current")).toBeNull();
		expect(entries()[1]?.getAttribute("aria-current")).toBe("true");
	});

	test("at the tail the last section is current, its anchor below the mark or not", async () => {
		await mount([msg("u1", "user", "first"), msg("u2", "user", "second")]);
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		const anchors = [...transcript.querySelectorAll<HTMLElement>("[data-outline-anchor]")];
		const [first, second] = anchors;
		if (first === undefined || second === undefined) throw new Error("missing anchors");
		// A real tail: content overflows, scrollTop sits at the max, and the
		// last anchor rests below the quarter mark — the quarter-mark rule
		// alone would keep the earlier section lit.
		Object.defineProperty(transcript, "scrollHeight", { value: 2000, configurable: true });
		Object.defineProperty(transcript, "clientHeight", { value: 800, configurable: true });
		transcript.scrollTop = 1200;
		first.getBoundingClientRect = () => ({ top: -400 }) as DOMRect;
		second.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
		transcript.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;

		await act(async () => {
			transcript.dispatchEvent(new win.Event("scroll") as unknown as Event);
		});
		await settle();

		expect(entries()[0]?.getAttribute("aria-current")).toBeNull();
		expect(entries()[1]?.getAttribute("aria-current")).toBe("true");
	});

	test("a scrollable transcript off the tail keeps the quarter-mark rule", async () => {
		await mount([msg("u1", "user", "first"), msg("u2", "user", "second")]);
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		const anchors = [...transcript.querySelectorAll<HTMLElement>("[data-outline-anchor]")];
		const [first, second] = anchors;
		if (first === undefined || second === undefined) throw new Error("missing anchors");
		// 500px short of the bottom: the tail override must not fire.
		Object.defineProperty(transcript, "scrollHeight", { value: 2000, configurable: true });
		Object.defineProperty(transcript, "clientHeight", { value: 800, configurable: true });
		transcript.scrollTop = 700;
		first.getBoundingClientRect = () => ({ top: -400 }) as DOMRect;
		second.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
		transcript.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;

		await act(async () => {
			transcript.dispatchEvent(new win.Event("scroll") as unknown as Event);
		});
		await settle();

		expect(entries()[0]?.getAttribute("aria-current")).toBe("true");
		expect(entries()[1]?.getAttribute("aria-current")).toBeNull();
	});

	test("a scroll in a long transcript measures a few sections, not every one", async () => {
		const count = 500;
		await mount(Array.from({ length: count }, (_, i) => msg(`u${i}`, "user", `question ${i}`)));
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		let reads = 0;
		[...transcript.querySelectorAll<HTMLElement>("[data-outline-anchor]")].forEach((anchor, i) => {
			anchor.getBoundingClientRect = () => {
				reads += 1;
				return { top: (i - 300) * 40 } as DOMRect;
			};
		});
		transcript.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
		Object.defineProperty(transcript, "scrollHeight", { value: 40_000, configurable: true });
		Object.defineProperty(transcript, "clientHeight", { value: 800, configurable: true });
		transcript.scrollTop = 100;

		await act(async () => {
			transcript.dispatchEvent(new win.Event("scroll") as unknown as Event);
		});
		await settle();

		const current = entries().findIndex((entry) => entry.getAttribute("aria-current") === "true");
		expect(current).toBe(305);
		expect(reads).toBeLessThanOrEqual(12);
	});

	test("above every section nothing is current", async () => {
		await mount([msg("u1", "user", "first")]);
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		const anchor = transcript.querySelector<HTMLElement>("[data-outline-anchor]");
		if (anchor === null) throw new Error("no anchor");
		anchor.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
		transcript.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;

		await act(async () => {
			transcript.dispatchEvent(new win.Event("scroll") as unknown as Event);
		});
		await settle();

		expect(entries()[0]?.getAttribute("aria-current")).toBeNull();
	});

	test("stream-chunk re-renders keep the spy; a changed section set re-runs it", async () => {
		await mount([msg("u1", "user", "first"), msg("a1", "assistant", "answer")]);
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		// Each effect run re-registers the scroll listener — counting
		// "scroll" adds counts measure()s, which is what must not happen
		// per stream chunk.
		let adds = 0;
		const add = transcript.addEventListener.bind(transcript);
		Object.defineProperty(transcript, "addEventListener", {
			value: (type: string, listener: EventListenerOrEventListenerObject) => {
				if (type === "scroll") adds += 1;
				return add(type, listener);
			},
		});

		// A streaming assistant turn: fresh messages array, same anchors.
		await act(async () => {
			root?.render(
				<Harness
					messages={[msg("u1", "user", "first"), msg("a1", "assistant", "longer answer")]}
				/>,
			);
		});
		await settle();
		expect(adds).toBe(0);

		// A new operator message changes the section set — re-measure.
		await act(async () => {
			root?.render(
				<Harness
					messages={[
						msg("u1", "user", "first"),
						msg("a1", "assistant", "longer answer"),
						msg("u2", "user", "second"),
					]}
				/>,
			);
		});
		await settle();
		expect(adds).toBe(1);
		expect(entries().length).toBe(2);
	});

	test("the spy re-measures on relayout, no scroll event needed", async () => {
		// happy-dom's ResizeObserver never fires; record the registrations
		// so the test can play one relayout by hand.
		const callbacks: Array<() => void> = [];
		class RecordingObserver {
			constructor(callback: () => void) {
				callbacks.push(callback);
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		}
		Reflect.set(win, "ResizeObserver", RecordingObserver);

		await mount([msg("u1", "user", "first"), msg("u2", "user", "second")]);
		expect(callbacks.length).toBeGreaterThan(0);
		const transcript = container.querySelector<HTMLElement>(".transcript");
		if (transcript === null) throw new Error("no transcript");
		const anchors = [...transcript.querySelectorAll<HTMLElement>("[data-outline-anchor]")];
		const [first, second] = anchors;
		if (first === undefined || second === undefined) throw new Error("missing anchors");
		// At mount the zero rects made the last section current; after the
		// relayout only the first section sits above the quarter mark.
		expect(entries()[1]?.getAttribute("aria-current")).toBe("true");
		first.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
		second.getBoundingClientRect = () => ({ top: 500 }) as DOMRect;
		transcript.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;

		await act(async () => {
			for (const callback of callbacks) callback();
		});
		await settle();

		expect(entries()[0]?.getAttribute("aria-current")).toBe("true");
		expect(entries()[1]?.getAttribute("aria-current")).toBeNull();
	});
});
