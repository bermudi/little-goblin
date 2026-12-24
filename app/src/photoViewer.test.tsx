import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { MessageParts } from "./chat/MessageParts.tsx";
import { ChipDetails } from "./chat/MessageBox.tsx";
import { NoticeRegion } from "./notice.tsx";
import { PhotoViewer, dismissPhoto, openPhoto, photoTookPop } from "./photoViewer.tsx";
import type { Photo } from "./photoViewer.tsx";
import { sdkDomGlobals } from "./sdkDom.ts";

describe("Photos open inside the app", () => {
	let win: Window;
	let root: Root | null = null;
	const globals = new Map<string, PropertyDescriptor | undefined>();
	let status = 200;
	let backs = 0;
	let tabs = 0;

	beforeEach(() => {
		win = new Window({ url: "https://goblin.test/app/" });
		for (const [name, value] of [
			["window", win],
			["document", win.document],
			["navigator", win.navigator],
			...sdkDomGlobals(win),
			["IS_REACT_ACT_ENVIRONMENT", true],
			["fetch", async () => new Response(new Blob(["jpeg"], { type: "image/jpeg" }), { status })],
		] as const) {
			globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
			Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
		}
		status = 200;
		backs = 0;
		tabs = 0;
		win.history.back = () => {
			backs += 1;
		};
	});

	afterEach(async () => {
		await act(async () => root?.unmount());
		root = null;
		await win.happyDOM.close();
		for (const [name, descriptor] of globals) {
			if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
			else Object.defineProperty(globalThis, name, descriptor);
		}
		globals.clear();
	});

	const settle = async () => {
		for (let i = 0; i < 20; i++) await act(async () => void (await new Promise((r) => setTimeout(r, 1))));
	};
	const mount = async (node: ReactNode) => {
		const div = document.createElement("div");
		document.body.append(div);
		root = createRoot(div);
		await act(async () =>
			root?.render(
				<>
					{node}
					<PhotoViewer />
					<NoticeRegion />
				</>,
			),
		);
		await settle();
	};
	const find = <T extends HTMLElement>(selector: string): T => {
		const el = document.querySelector<T>(selector);
		if (el === null) throw new Error(`no ${selector}`);
		return el;
	};
	const click = async (el: HTMLElement) => {
		await act(async () => el.click());
		await settle();
	};
	const viewer = () => document.querySelector<HTMLElement>(".photo-viewer");
	const transcript = (
		<>
			<textarea defaultValue="half a sentence" />
			<MessageParts
				parts={[
					{ type: "data-attachment", data: { path: "/a/uuid-cat.jpg", filename: "cat.jpg", mediaType: "image/jpeg", size: 4 } },
				]}
				onAction={() => {}}
				busy={false}
				token="t"
			/>
		</>
	);
	const openFromTranscript = async () => {
		const link = find<HTMLAnchorElement>("a.attachment.image");
		document.addEventListener("click", (event) => {
			if (event.target === link && !event.defaultPrevented) tabs += 1;
		});
		link.focus();
		await click(link);
		return link;
	};

	test("a tap on a chat photo opens it on top, and Close gives focus back", async () => {
		await mount(transcript);
		const link = await openFromTranscript();
		expect(viewer()?.querySelector("img")?.getAttribute("src")).toBe(link.getAttribute("href"));
		expect(viewer()?.textContent).toContain("cat.jpg");
		expect(find("textarea")).toHaveProperty("value", "half a sentence");
		await click(find('.photo-viewer button[aria-label="Close"]'));
		expect(viewer()).toBeNull();
		expect(document.activeElement).toBe(link);
		expect(backs).toBe(1);
		expect(photoTookPop()).toBe(true);
		expect(photoTookPop()).toBe(false);
	});

	test("Download still works after the chat drops the message under the open photo", async () => {
		const revoked = new Set<string>();
		const revoke = URL.revokeObjectURL;
		URL.revokeObjectURL = (url) => {
			revoked.add(url);
			revoke(url);
		};
		try {
			await mount(transcript);
			await openFromTranscript();
			await act(async () =>
				root?.render(
					<>
						{null}
						<PhotoViewer />
						<NoticeRegion />
					</>,
				),
			);
			await settle();
			const href = find(".photo-download").getAttribute("href");
			expect(href).not.toBeNull();
			expect(revoked.has(href ?? "")).toBe(false);
			await act(async () => root?.unmount());
			root = null;
			expect(revoked.has(href ?? "")).toBe(true);
		} finally {
			URL.revokeObjectURL = revoke;
		}
	});

	test("Escape closes it", async () => {
		await mount(transcript);
		await openFromTranscript();
		await act(async () => {
			find(".photo-zoom").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		await settle();
		expect(viewer()).toBeNull();
		expect(backs).toBe(1);
	});

	test("Back closes it and is used up", async () => {
		await mount(transcript);
		const before = win.history.length;
		await openFromTranscript();
		expect(win.history.length).toBe(before + 1);
		let took = false;
		await act(async () => {
			took = photoTookPop();
		});
		await settle();
		expect(took).toBe(true);
		expect(viewer()).toBeNull();
		expect(backs).toBe(0);
	});

	test("closing does not go back when something else has taken the photo's history entry", async () => {
		await mount(transcript);
		await openFromTranscript();
		win.history.replaceState({}, "");
		await click(find('.photo-viewer button[aria-label="Close"]'));
		expect(viewer()).toBeNull();
		expect(backs).toBe(0);
	});

	test("a navigation that closes the photo waits for the viewer's own history step", async () => {
		await mount(transcript);
		await openFromTranscript();
		let gone = false;
		await act(async () => void dismissPhoto().then(() => void (gone = true)));
		await settle();
		expect(viewer()).toBeNull();
		expect(gone).toBe(false);
		await act(async () => void photoTookPop());
		await settle();
		expect(gone).toBe(true);
	});

	const finger = async (type: string, pointerId: number, clientX: number) => {
		const zoom = find(".photo-zoom");
		await act(async () => {
			zoom.dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY: 100, bubbles: true }));
		});
	};

	test("a finger the system took away does not turn the next drag into a pinch", async () => {
		await mount(transcript);
		await openFromTranscript();
		await finger("pointerdown", 1, 100);
		await finger("pointercancel", 1, 100);
		await finger("pointerdown", 2, 200);
		await finger("pointermove", 2, 400);
		await finger("pointerup", 2, 400);
		expect(find(".photo-zoom img").style.transform).toContain("scale(1)");
	});

	test("a zoomed photo cannot be dragged past its own edge", async () => {
		await mount(transcript);
		await openFromTranscript();
		const image = find(".photo-zoom img");
		Object.defineProperty(image, "offsetWidth", { value: 400 });
		Object.defineProperty(image, "offsetHeight", { value: 200 });
		Object.defineProperty(find(".photo-zoom"), "clientWidth", { value: 400 });
		Object.defineProperty(find(".photo-zoom"), "clientHeight", { value: 800 });
		await click(find(".photo-zoom"));
		await finger("pointerdown", 1, 100);
		await finger("pointermove", 1, 2000);
		await finger("pointerup", 1, 2000);
		expect(image.style.transform).toContain("translate(300px, 0px) scale(2.5)");
	});

	test("a tap zooms in and a second tap zooms out", async () => {
		await mount(transcript);
		await openFromTranscript();
		const zoom = find(".photo-zoom");
		expect(zoom.getAttribute("aria-label")).toBe("Zoom in");
		await click(zoom);
		expect(zoom.getAttribute("aria-label")).toBe("Zoom out");
		expect(find(".photo-zoom img").style.transform).toContain("scale(2.5)");
		await click(zoom);
		expect(find(".photo-zoom img").style.transform).toContain("scale(1)");
	});

	test("two fingers moving apart zoom, and the lift is not a tap", async () => {
		await mount(transcript);
		await openFromTranscript();
		const zoom = find(".photo-zoom");
		const pointer = async (type: string, pointerId: number, clientX: number) => {
			await act(async () => {
				zoom.dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY: 100, bubbles: true }));
			});
		};
		await pointer("pointerdown", 1, 100);
		await pointer("pointerdown", 2, 200);
		await pointer("pointermove", 2, 400);
		await pointer("pointerup", 2, 400);
		await pointer("pointerup", 1, 100);
		await act(async () => {
			zoom.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
		});
		expect(find(".photo-zoom img").style.transform).toContain("scale(3)");
	});

	test("its download button saves to the phone in the Android app", async () => {
		const saved: string[] = [];
		Object.assign(win, {
			Capacitor: {
				Plugins: {
					GoblinFiles: {
						begin: async ({ name }: { name: string }) => {
							saved.push(name);
							return { id: "d" };
						},
						write: async () => {},
						finish: async () => ({ name: "cat.jpg" }),
						cancel: async () => {},
					},
				},
			},
		});
		await mount(transcript);
		await openFromTranscript();
		let followed = false;
		document.addEventListener("click", (event) => {
			if (!event.defaultPrevented) followed = true;
		});
		await click(find(".photo-viewer a.photo-download"));
		expect(followed).toBe(false);
		expect(saved).toEqual(["cat.jpg"]);
		expect(document.body.textContent).toContain("Saved cat.jpg to Downloads");
		expect(viewer()).not.toBeNull();
	});

	test("in a browser the download button is a plain named download", async () => {
		await mount(transcript);
		await openFromTranscript();
		expect(find<HTMLAnchorElement>(".photo-viewer a.photo-download").getAttribute("download")).toBe("cat.jpg");
		expect(tabs).toBe(0);
	});

	test("a photo that fails to load says why and can be tried again", async () => {
		let fail = true;
		const photo: Photo = {
			name: "dog.jpg",
			src: async () => {
				if (fail) throw new Error("offline or connection dropped");
				return new Blob(["jpeg"], { type: "image/jpeg" });
			},
		};
		await mount(null);
		await act(async () => openPhoto(photo));
		await settle();
		expect(viewer()?.querySelector('[role="alert"]')?.textContent).toContain(
			"Couldn't open dog.jpg: offline or connection dropped",
		);
		fail = false;
		await click(find(".photo-retry"));
		expect(viewer()?.querySelector("img")?.getAttribute("src")).toStartWith("blob:");
	});

	test("Open on a photo chip hands the photo to the viewer, not a new tab", async () => {
		const opened: string[] = [];
		await mount(
			<ChipDetails
				chip={{ kind: "file", state: "ready", ref: { path: "/a/uuid-cat.jpg", filename: "cat.jpg", mediaType: "image/jpeg", size: 4 } }}
				token="t"
				onOpenNote={() => {}}
				onViewPhoto={(photo) => opened.push(photo.name)}
				onRemove={() => {}}
			/>,
		);
		const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Open");
		if (button === undefined) throw new Error("no Open button");
		await click(button);
		expect(opened).toEqual(["cat.jpg"]);
		expect(document.querySelector("a[target]")).toBeNull();
	});
});
