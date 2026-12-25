import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { startOpenLinks } from "./openLink.ts";
import type { Route } from "./routing.ts";

describe("a notification tap inside the running app", () => {
	let win: Window;
	const globals = new Map<string, PropertyDescriptor | undefined>();
	let opened: Route[] = [];
	let stop: (() => void) | null = null;
	const worker = new EventTarget();
	let started = 0;

	beforeEach(() => {
		win = new Window({ url: "https://goblin.test/app/settings" });
		Object.defineProperty(win.navigator, "serviceWorker", {
			configurable: true,
			value: Object.assign(worker, { startMessages: () => void started++ }),
		});
		for (const [name, value] of [["window", win], ["navigator", win.navigator]] as const) {
			globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
		}
		opened = [];
		started = 0;
		stop = startOpenLinks((route) => opened.push(route));
	});

	afterEach(async () => {
		stop?.();
		await win.happyDOM.close();
		for (const [name, descriptor] of globals) {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, descriptor);
		}
		globals.clear();
	});

	test("the Android shell's link opens the chat and says it did", () => {
		expect(window.goblinOpen?.("https://goblin.test/app/c/room-1")).toBe(true);
		expect(window.goblinOpen?.("https://goblin.test/app/")).toBe(true);
		expect(opened).toEqual([
			{ kind: "conversation", id: "app/room-1" },
			{ kind: "page", page: "rolling" },
		]);
	});

	test.each([
		"https://elsewhere.test/app/c/room-1",
		"https://goblin.test/t/",
		"https://goblin.test/app/c/room-1?share=1",
		"not a link at all",
	])("%s is left for a full load", (link) => {
		expect(window.goblinOpen?.(link)).toBe(false);
		expect(opened).toEqual([]);
	});

	test("the service worker's message is opened and acknowledged", () => {
		const answers: unknown[] = [];
		const port = { postMessage: (value: unknown) => answers.push(value) };
		const send = (data: unknown) => {
			worker.dispatchEvent(Object.assign(new Event("message"), { data, ports: [port] }));
		};
		send({ type: "open", url: "https://goblin.test/app/c/room-2" });
		send({ type: "other", url: "https://goblin.test/app/c/room-3" });
		expect(started).toBe(1);
		expect(opened).toEqual([{ kind: "conversation", id: "app/room-2" }]);
		expect(answers).toEqual([true]);
	});

	test("stopping takes the link handler away", () => {
		stop?.();
		stop = null;
		expect(window.goblinOpen).toBeUndefined();
	});
});
