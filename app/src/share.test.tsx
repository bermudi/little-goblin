import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { parseSharedPayload, usePendingShare, type GoblinSharePlugin, type PendingShare } from "./share.ts";

describe("Goblin share adapter", () => {
	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	const globals = new Map<string, PropertyDescriptor | undefined>();

	beforeEach(() => {
		win = new Window();
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			["localStorage", win.localStorage],
			["IS_REACT_ACT_ENVIRONMENT", true],
		] as const) {
			globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Reflect.set(globalThis, name, value);
		}
	});

	afterEach(async () => {
		if (root !== null) {
			await act(async () => root?.unmount());
			root = null;
		}
		await win.happyDOM.close();
		for (const [name, descriptor] of globals) {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, descriptor);
		}
		globals.clear();
	});

	test("valid shared files become Files with their names, media types and bytes", async () => {
		const share = parseSharedPayload({
			share: {
				text: "See this",
				subject: "A photo",
				files: [{ name: "image.png", mediaType: "image/png", base64: "AQID" }],
			},
		});
		expect(share.text).toBe("See this");
		expect(share.subject).toBe("A photo");
		expect(share.files).toHaveLength(1);
		expect(share.files[0]?.name).toBe("image.png");
		expect(share.files[0]?.type).toBe("image/png");
		expect([...new Uint8Array(await share.files[0]!.arrayBuffer())]).toEqual([1, 2, 3]);
	});

	test("the bridge leaves out a missing subject or text, and the share still parses", () => {
		const text = parseSharedPayload({ share: { text: "warmtext1", files: [] } });
		expect(text.text).toBe("warmtext1");
		expect(text.subject).toBeNull();
		const photo = parseSharedPayload({
			share: { files: [{ name: "small-red.png", mediaType: "image/png", base64: "AQID" }] },
		});
		expect(photo.text).toBeNull();
		expect(photo.subject).toBeNull();
		expect(photo.files[0]?.name).toBe("small-red.png");
	});

	test("invalid payloads are refused with an Error", () => {
		expect(() => parseSharedPayload({ share: { text: 4, subject: null, files: [] } })).toThrow(Error);
		expect(() => parseSharedPayload({
			share: { text: null, subject: null, files: [{ name: "x", mediaType: "x/y", base64: "???" }] },
		})).toThrow(Error);
	});

	test("large files come from the app in pieces and arrive whole", async () => {
		const stored = new Map([["one", [1, 2, 3, 4, 5]], ["two", [6, 7]]]);
		const reads: string[] = [];
		install({
			async take() {
				return {
					share: {
						files: [...stored].map(([id, bytes]) => ({ name: `${id}.jpg`, mediaType: "image/jpeg", id, size: bytes.length })),
					},
				};
			},
			async readChunk({ id, offset }: { id: string; offset: number }) {
				reads.push(`${id}@${offset}`);
				return { base64: btoa(String.fromCharCode(...stored.get(id)!.slice(offset, offset + 2))) };
			},
		});
		const seen = await mountProbe();
		expect(seen.unreadable).toBe(false);
		expect(seen.share?.files.map((file) => [file.name, file.type])).toEqual([["one.jpg", "image/jpeg"], ["two.jpg", "image/jpeg"]]);
		expect([...new Uint8Array(await seen.share!.files[0]!.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
		expect([...new Uint8Array(await seen.share!.files[1]!.arrayBuffer())]).toEqual([6, 7]);
		expect(reads).toEqual(["one@0", "one@2", "one@4", "two@0"]);
	});

	test("a file that ends before its size is an unreadable share, not an endless read", async () => {
		install({
			async take() {
				return { share: { files: [{ name: "gone.jpg", mediaType: "image/jpeg", id: "gone", size: 4 }] } };
			},
			async readChunk() {
				return { base64: "" };
			},
		});
		const seen = await mountProbe();
		expect(seen.share).toBeNull();
		expect(seen.unreadable).toBe(true);
	});

	test("a newer share is not replaced by an older one that finishes reading later", async () => {
		const released = Promise.withResolvers<void>();
		let announce = () => {};
		let takes = 0;
		install({
			addListener(_event, listener) {
				announce = listener;
				return { async remove() {} };
			},
			async take() {
				takes++;
				return takes === 1
					? { share: { files: [{ name: "old.jpg", mediaType: "image/jpeg", id: "old", size: 1 }] } }
					: { share: { text: "newer", files: [] } };
			},
			async readChunk() {
				await released.promise;
				return { base64: "AQ==" };
			},
		});
		const seen = await mountProbe();
		await act(async () => {
			announce();
			for (let i = 0; i < 20; i++) await Promise.resolve();
			released.resolve();
			for (let i = 0; i < 20; i++) await Promise.resolve();
		});
		expect(seen.share?.text).toBe("newer");
		expect(seen.share?.files).toEqual([]);
	});

	function install(plugin: Partial<GoblinSharePlugin>) {
		Reflect.set(win, "Capacitor", {
			Plugins: { GoblinShare: { addListener: () => ({ async remove() {} }), ...plugin } },
		});
	}

	async function mountProbe() {
		const seen: { share: PendingShare | null; unreadable: boolean } = { share: null, unreadable: false };
		function Probe() {
			const pending = usePendingShare();
			useEffect(() => {
				seen.share = pending.share;
				seen.unreadable = pending.unreadable;
			}, [pending.share, pending.unreadable]);
			return null;
		}
		root = createRoot(container);
		await act(async () => {
			root?.render(<Probe />);
			for (let i = 0; i < 40; i++) await Promise.resolve();
		});
		return seen;
	}

	test("an older share that fails to read does not take away the newer one", async () => {
		const released = Promise.withResolvers<void>();
		let announce = () => {};
		let takes = 0;
		install({
			addListener(_event, listener) {
				announce = listener;
				return { async remove() {} };
			},
			async take() {
				takes++;
				return takes === 1
					? { share: { files: [{ name: "old.jpg", mediaType: "image/jpeg", id: "old", size: 1 }] } }
					: { share: { text: "newer", files: [] } };
			},
			async readChunk() {
				await released.promise;
				throw new Error("the old file is gone");
			},
		});
		const seen = await mountProbe();
		await act(async () => {
			announce();
			for (let i = 0; i < 20; i++) await Promise.resolve();
			released.resolve();
			for (let i = 0; i < 20; i++) await Promise.resolve();
		});
		expect(seen.share?.text).toBe("newer");
		expect(seen.unreadable).toBe(false);
	});

	test("missing native plugin leaves the hook empty", async () => {
		const observed: { current: PendingShare | null } = { current: null };
		function Probe() {
			const pending = usePendingShare();
			useEffect(() => {
				observed.current = pending.share;
			}, [pending.share]);
			return null;
		}
		root = createRoot(container);
		await act(async () => root?.render(<Probe />));
		expect(observed.current).toBeNull();
	});

	test("an empty take result means no pending share, not an unreadable share", async () => {
		let unreadable = true;
		const observed: { current: PendingShare | null } = { current: null };
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener() {
						return { async remove() {} };
					},
					async take() {
						return {};
					},
				},
			},
		});
		function Probe() {
			const pending = usePendingShare();
			useEffect(() => {
				observed.current = pending.share;
				unreadable = pending.unreadable;
			}, [pending.share, pending.unreadable]);
			return null;
		}
		root = createRoot(container);
		await act(async () => {
			root?.render(<Probe />);
			for (let i = 0; i < 4; i++) await Promise.resolve();
		});
		expect(observed.current).toBeNull();
		expect(unreadable).toBe(false);
	});

	test("takes a native share once after registering its event listener", async () => {
		let calls = 0;
		const sharePayload = {
			share: {
				text: "hello",
				subject: null,
				files: [{ name: "a.txt", mediaType: "text/plain", base64: "YQ==" }],
			},
		};
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					async addListener() {
						return { async remove() {} };
					},
					async take() {
						calls++;
						return sharePayload;
					},
				},
			},
		});
		const observed: { current: PendingShare | null } = { current: null };
		function Probe() {
			const pending = usePendingShare();
			useEffect(() => {
				observed.current = pending.share;
			}, [pending.share]);
			return null;
		}
		root = createRoot(container);
		await act(async () => {
			root?.render(<Probe />);
			await Promise.resolve();
			await Promise.resolve();
		});
		expect(calls).toBe(1);
		expect(observed.current?.text).toBe("hello");
		expect(observed.current?.files[0]?.name).toBe("a.txt");
	});

	test("the native bridge's plain listener handle works: each share event takes, unmount removes it", async () => {
		let calls = 0;
		let removed = 0;
		let onShare: (() => void) | null = null;
		Reflect.set(win, "Capacitor", {
			Plugins: {
				GoblinShare: {
					addListener(_event: string, callback: () => void) {
						onShare = callback;
						return {
							remove: async () => {
								removed++;
							},
						};
					},
					async take() {
						calls++;
						return {
							share: { text: `share ${calls}`, subject: null, files: [] },
						};
					},
				},
			},
		});
		const observed: { current: PendingShare | null } = { current: null };
		function Probe() {
			const pending = usePendingShare();
			useEffect(() => {
				observed.current = pending.share;
			}, [pending.share]);
			return null;
		}
		root = createRoot(container);
		await act(async () => {
			root?.render(<Probe />);
			for (let i = 0; i < 4; i++) await Promise.resolve();
		});
		expect(calls).toBe(1);
		expect(observed.current?.text).toBe("share 1");

		await act(async () => {
			(onShare as (() => void) | null)?.();
			for (let i = 0; i < 4; i++) await Promise.resolve();
		});
		expect(calls).toBe(2);
		expect(observed.current?.text).toBe("share 2");

		await act(async () => root?.unmount());
		root = null;
		expect(removed).toBe(1);
	});
});
