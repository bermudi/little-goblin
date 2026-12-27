import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createRef, type ReactNode, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { Editor } from "@milkdown/kit/core";
import { replaceAll } from "@milkdown/kit/utils";
import { NoteView } from "./NoteView.tsx";
import { ts } from "./opsShared.tsx";
import { LiveStore } from "./live.ts";
import { NotesIndex } from "./NotesIndex.tsx";
import { rawNoteDraft, writeNoteDraft } from "./noteDraft.ts";
import { sdkDomGlobals } from "./sdkDom.ts";
import type { AppNote, AppNoteSummary } from "../../src/http/app-wire.ts";
import { emitLiveVersions, goblinFeedResponse, goblinLive, withLive } from "./testkit.ts";

describe("main branch regressions", () => {
	const note: AppNote = {
		id: "n-shopping",
		projectId: null,
		title: "Shopping",
		body: "milk",
		rev: 1,
		stateRev: 1,
		lastSource: "app",
		pinnedAt: null,
		archivedAt: null,
		createdAt: "2026-10-08T00:00:00.000Z",
		updatedAt: "2026-10-09T00:00:00.000Z",
	};

	interface PatchCall {
		body: { body?: string; title?: string };
		init: RequestInit;
	}

	let win: Window;
	let container: HTMLElement;
	let root: Root | null = null;
	let installed: string[] = [];
	let stored: AppNote;
	const patches: PatchCall[] = [];
	const milkdowns: Editor[] = [];
	const pendingChats: PromiseWithResolvers<void>[] = [];
	const realFetch = globalThis.fetch;
	const realMake = Editor.make;

	const installGlobal = (name: string, value: unknown) => {
		Reflect.set(globalThis, name, value);
		installed.push(name);
	};

	const jsonResponse = (body: unknown, status = 200): Response =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});

	const settle = async () => {
		await act(async () => {
			await new Promise((r) => setTimeout(r, 30));
		});
	};

	beforeEach(() => {
		win = new Window({ url: "http://localhost/app/n/n-shopping" });
		const div = win.document.createElement("div");
		win.document.body.appendChild(div);
		container = div as unknown as HTMLElement;
		installed = [];
		stored = { ...note };
		patches.length = 0;
		milkdowns.length = 0;
		for (const name of [
			"window",
			"document",
			"navigator",
			"localStorage",
			"Event",
			"ErrorEvent",
			"CustomEvent",
			"MutationObserver",
			"Range",
			"Node",
			"HTMLElement",
			"HTMLFieldSetElement",
			"HTMLUnknownElement",
			"getComputedStyle",
			"requestAnimationFrame",
			"cancelAnimationFrame",
		] as const) {
			const value = Reflect.get(win as unknown as Record<string, unknown>, name);
			if (value !== undefined) installGlobal(name, value);
		}
		for (const [name, value] of sdkDomGlobals(win)) {
			if (!(name in globalThis)) installGlobal(name, value);
		}
		installGlobal("dispatchEvent", win.dispatchEvent.bind(win));
		installGlobal("addEventListener", win.addEventListener.bind(win));
		installGlobal("removeEventListener", win.removeEventListener.bind(win));
		Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
		(Editor as { make: unknown }).make = () => {
			const e = realMake();
			milkdowns.push(e);
			return e;
		};
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			if (url === "/api/app/notes/n-shopping") {
				if (method === "PATCH") {
					const body = JSON.parse(String(init?.body)) as PatchCall["body"];
					patches.push({ body, init: init ?? {} });
					if (body.body !== undefined) stored.body = body.body;
					if (body.title !== undefined) stored.title = body.title;
					// Every accepted mutation moves the token — rev orders
					// content only.
					stored.rev += 1;
					stored.stateRev += 1;
					return Promise.resolve(jsonResponse(stored));
				}
				return Promise.resolve(jsonResponse(stored));
			}
			return Promise.resolve(jsonResponse({ error: `unfaked ${method} ${url}` }, 500));
		}) as typeof fetch;
	});

	afterEach(async () => {
		await act(async () => {
			for (const gate of pendingChats) gate.resolve();
			pendingChats.length = 0;
		});
		if (root !== null) {
			await act(async () => root!.unmount());
			root = null;
		}
		patches.length = 0;
		await win.happyDOM.close();
		(Editor as { make: unknown }).make = realMake;
		for (const name of installed) Reflect.deleteProperty(globalThis, name);
		installed = [];
		globalThis.fetch = realFetch;
	});

	const mount = async (
		onChat: (n: AppNote) => Promise<void>,
		discardRef?: RefObject<(() => void) | null>,
	) => {
		root = createRoot(container);
		await act(async () => {
			root!.render(
				withLive(
					<NoteView
						token={null}
						noteId={note.id}
						onChat={onChat}
						onDeleted={() => {}}
						discardRef={discardRef}
					/>,
				),
			);
		});
		for (let i = 0; i < 30 && container.querySelector(".ProseMirror") === null; i++) {
			await settle();
		}
		expect(container.querySelector(".ProseMirror")).not.toBeNull();
		expect(milkdowns).toHaveLength(1);
	};

	const editBody = async (md: string) => {
		await act(async () => {
			milkdowns[0]!.action(replaceAll(md));
		});
	};

	const chatButton = (): HTMLButtonElement =>
		[...container.querySelectorAll<HTMLButtonElement>("button")].find(
			(b) => b.textContent === "Chat with this note",
		)!;

	const click = async (el: HTMLButtonElement) => {
		await act(async () => {
			el.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await settle();
	};

	const alertText = (): string | null =>
		container.querySelector('p.error[role="alert"]')?.textContent ?? null;

	test("a note that failed to load offers Try again", async () => {
		const pageFetch = globalThis.fetch;
		let down = true;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (down && String(input).includes(`/api/app/notes/${note.id}`)) {
					down = false;
					return Promise.resolve(new Response(JSON.stringify({ error: "database busy" }), { status: 500 }));
				}
				return pageFetch(input, init);
			},
			{ preconnect: realFetch.preconnect },
		);
		root = createRoot(container);
		await act(async () => {
			root!.render(withLive(<NoteView token={null} noteId={note.id} onChat={async () => {}} onDeleted={() => {}} />));
		});
		await settle();
		expect(container.textContent).toContain("Couldn't load the note. Database busy");
		await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!);
		for (let i = 0; i < 30 && container.querySelector(".ProseMirror") === null; i++) await settle();
		expect(container.querySelector(".ProseMirror")).not.toBeNull();
	});

	const typeTitle = async (value: string) => {
		const title = container.querySelector<HTMLInputElement>("input.note-title")!;
		await act(async () => {
			title.focus();
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(title, value);
			title.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
			title.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event);
		});
		return title;
	};
	const commitTitle = async (title: HTMLInputElement) => {
		await act(async () => {
			title.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: "Enter" }) as unknown as Event);
		});
		await settle();
	};
	test("Enter that only finishes an input method word does not save the title", async () => {
		await mount(async () => {});
		let saves = 0;
		const pageFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method === "PATCH") saves++;
				return pageFetch(input, init);
			},
			{ preconnect: realFetch.preconnect },
		) as typeof fetch;
		const title = await typeTitle("half typ");
		await act(async () => {
			title.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, key: "Enter", isComposing: true }) as unknown as Event);
		});
		await settle();
		expect(saves).toBe(0);
		await commitTitle(title);
		expect(saves).toBe(1);
	});

	const holdPatches = () => {
		const pageFetch = globalThis.fetch;
		const held: (() => void)[] = [];
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method !== "PATCH") return pageFetch(input, init);
				const gate = Promise.withResolvers<void>();
				held.push(gate.resolve);
				return gate.promise.then(() => pageFetch(input, init));
			},
			{ preconnect: realFetch.preconnect },
		);
		return held;
	};
	const refocus = async () => {
		await act(async () => win.dispatchEvent(new win.Event("focus")));
		await settle();
	};

	test("an emptied title goes back to the old one and sends nothing", async () => {
		await mount(async () => {});
		const title = await typeTitle("   ");
		await commitTitle(title);
		expect(title.value).toBe("Shopping");
		expect(patches).toHaveLength(0);
	});

	test("a second rename typed while the first is saving is saved too", async () => {
		const held = holdPatches();
		await mount(async () => {});
		await commitTitle(await typeTitle("First"));
		await commitTitle(await typeTitle("Second"));
		for (let i = 0; i < 2; i++) {
			await act(async () => held[i]?.());
			await settle();
		}
		expect(patches.map((p) => p.body.title)).toEqual(["First", "Second"]);
	});

	test("a chat started during a rename waits for the new name", async () => {
		const held = holdPatches();
		const started: string[] = [];
		await mount(async (n) => void started.push(n.title));
		await commitTitle(await typeTitle("Renamed"));
		await click(chatButton());
		expect(started).toEqual([]);
		await act(async () => held[0]?.());
		await settle();
		expect(started).toEqual(["Renamed"]);
	});

	test("a rename made elsewhere keeps the title being typed, and leaving the field sends nothing", async () => {
		await mount(async () => {});
		const title = await typeTitle("My own name");
		remoteRename();
		await refocus();
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		expect(title.value).toBe("My own name");
		await commitTitle(title);
		expect(patches).toHaveLength(0);
	});

	test("a failed rename says so and keeps what was typed", async () => {
		const pageFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) =>
				init?.method === "PATCH" ? Promise.resolve(jsonResponse({ error: "title refused" }, 422)) : pageFetch(input, init),
			{ preconnect: realFetch.preconnect },
		);
		await mount(async () => {});
		const title = await typeTitle("Refused");
		await commitTitle(title);
		expect(alertText()).toContain("Couldn't save the title");
		expect(title.value).toBe("Refused");
	});

	test("a note title cannot be typed past the length the server takes", async () => {
		await mount(async () => {});
		expect(container.querySelector<HTMLInputElement>('input[aria-label="Note title"]')!.maxLength).toBe(200);
	});

	test("unsaved words that cannot be saved stop both the chat and the archive", async () => {
		const pageFetch = globalThis.fetch;
		const sent: unknown[] = [];
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method !== "PATCH") return pageFetch(input, init);
				sent.push(JSON.parse(String(init.body)));
				return Promise.resolve(jsonResponse({ error: "body refused" }, 422));
			},
			{ preconnect: realFetch.preconnect },
		);
		let chats = 0;
		await mount(async () => void chats++);
		await editBody("cannot be saved");
		await click(chatButton());
		expect(chats).toBe(0);
		await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Archive")!);
		expect(sent.some((body) => (body as { archived?: boolean }).archived === true)).toBe(false);
		expect(container.textContent).toContain("before archiving");
	});

	const press = async (label: string, within: ParentNode = container) => {
		await click([...within.querySelectorAll("button")].find((b) => b.textContent === label)!);
	};

	const open = async (props: { onDeleted?: () => void; onChanged?: () => void } = {}) => {
		root = createRoot(container);
		await act(async () => {
			root!.render(
				withLive(
					<NoteView token={null} noteId={note.id} onChat={async () => {}} onDeleted={() => {}} {...props} />,
				),
			);
		});
		await settle();
		await settle();
	};

	test("Delete can be cancelled, says why when refused, and then leaves the page", async () => {
		stored = { ...stored, archivedAt: "2026-10-10T00:00:00.000Z" };
		const pageFetch = globalThis.fetch;
		let deletes = 0;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method !== "DELETE") return pageFetch(input, init);
				deletes += 1;
				return Promise.resolve(
					deletes === 1 ? jsonResponse({ error: "database busy" }, 500) : jsonResponse({ ok: true }),
				);
			},
			{ preconnect: realFetch.preconnect },
		);
		let left = 0;
		await open({ onDeleted: () => void left++ });
		await press("Delete");
		await press("Cancel");
		expect(deletes).toBe(0);
		await press("Delete");
		await press("Delete", container.querySelector('[role="alertdialog"]')!);
		expect(alertText()).toContain("Couldn't delete");
		expect(left).toBe(0);
		await press("Delete");
		await press("Delete", container.querySelector('[role="alertdialog"]')!);
		expect(left).toBe(1);
	});

	test("a slow refresh from before your rename does not put the old name back", async () => {
		await mount(async () => {});
		const before = { ...stored };
		const pageFetch = globalThis.fetch;
		const gate = Promise.withResolvers<void>();
		let holding = true;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (!holding || init?.method === "PATCH" || !String(input).includes(note.id)) return pageFetch(input, init);
				holding = false;
				return gate.promise.then(() => jsonResponse(before));
			},
			{ preconnect: realFetch.preconnect },
		);
		await refocus();
		const title = await typeTitle("Renamed");
		await commitTitle(title);
		await act(async () => gate.resolve());
		await settle();
		expect(title.value).toBe("Renamed");
		expect(container.querySelector(".note-conflict")).toBeNull();
	});

	test.each([
		["your own lost save", "typed here", false],
		["another device's text", "typed elsewhere", true],
	])("a refresh that finds %s while you type", async (_label, found, conflicted) => {
		await mount(async () => {});
		const pageFetch = globalThis.fetch;
		let lost = 0;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method !== "PATCH") return pageFetch(input, init);
				lost += 1;
				return Promise.reject(new TypeError("fetch failed"));
			},
			{ preconnect: realFetch.preconnect },
		);
		await editBody("typed here");
		for (let i = 0; i < 100 && lost === 0; i++) await settle();
		expect(lost).toBe(1);
		await editBody("typed here and more");
		stored = { ...stored, rev: stored.rev + 1, stateRev: stored.stateRev + 1, body: `${found}\n` };
		await refocus();
		expect(container.querySelector(".note-conflict") !== null).toBe(conflicted);
		expect(container.querySelector(".ProseMirror")?.textContent).toContain("typed here and more");
	});

	test("an archive made elsewhere while you type raises the conflict bar", async () => {
		await mount(async () => {});
		await editBody("still typing");
		stored = { ...stored, archivedAt: "2026-10-10T00:00:00.000Z", stateRev: 2 };
		await refocus();
		expect(container.querySelector(".note-conflict")).not.toBeNull();
		expect(container.querySelector(".ProseMirror")?.textContent).toContain("still typing");
	});

	test("closing a note with a typed title releases the leave guard", async () => {
		const reports: boolean[] = [];
		root = createRoot(container);
		await act(async () => {
			root!.render(
				withLive(
					<NoteView
						token={null}
						noteId={note.id}
						onChat={async () => {}}
						onDeleted={() => {}}
						onDirtyChange={(dirty) => void reports.push(dirty)}
					/>,
				),
			);
		});
		for (let i = 0; i < 30 && container.querySelector(".ProseMirror") === null; i++) await settle();
		await typeTitle("half typed");
		expect(reports.at(-1)).toBe(true);
		await act(async () => root!.unmount());
		root = null;
		expect(reports.at(-1)).toBe(false);
	});

	test("pinning tells the list it changed", async () => {
		let changes = 0;
		await open({ onChanged: () => void changes++ });
		await press("Pin");
		expect(changes).toBe(1);
	});

	test("an archived note says when its stored draft cannot be read", async () => {
		stored = { ...stored, archivedAt: "2026-10-10T00:00:00.000Z" };
		win.localStorage.setItem("goblin.note-draft.v1:n-shopping", "{");
		await open();
		expect(container.querySelector(".note-draft-error")?.textContent).toContain("couldn't be read");
	});

	test("Archive right after typing saves the words first and raises no conflict", async () => {
		const pageFetch = globalThis.fetch;
		const order: string[] = [];
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				const sent = init?.method === "PATCH" ? (JSON.parse(String(init.body)) as { body?: string; archived?: boolean }) : null;
				if (sent?.body !== undefined) order.push(sent.body.trim());
				if (sent?.archived !== true) return pageFetch(input, init);
				order.push("archive");
				stored = { ...stored, archivedAt: "2026-10-10T00:00:00.000Z", stateRev: stored.stateRev + 1 };
				return Promise.resolve(jsonResponse(stored));
			},
			{ preconnect: realFetch.preconnect },
		);
		await mount(async () => {});
		await editBody("milk and eggs");
		await click([...container.querySelectorAll("button")].find((b) => b.textContent === "Archive")!);
		await settle();
		expect(order).toEqual(["milk and eggs", "archive"]);
		expect(container.querySelector(".note-conflict")).toBeNull();
		expect(container.textContent).toContain("Unarchive");
	});

	test("discard retires the owned durable draft and a late ack or unload cannot revive it", async () => {
		const discard = createRef<(() => void) | null>();
		const gate = Promise.withResolvers<void>();
		pendingChats.push(gate);
		const pageFetch = globalThis.fetch;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				const reply = pageFetch(input, init);
				return init?.method === "PATCH" ? gate.promise.then(() => reply) : reply;
			},
			{ preconnect: realFetch.preconnect },
		);
		await mount(async () => {}, discard);
		await editBody("already sent");
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		expect(patches).toHaveLength(1);
		await editBody("discard me");
		expect(rawNoteDraft(note.id)).toContain("discard me");
		await act(async () => discard.current?.());
		expect(rawNoteDraft(note.id)).toBeNull();
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		expect(rawNoteDraft(note.id)).toBeNull();
		gate.resolve();
		await settle();
		expect(rawNoteDraft(note.id)).toBeNull();
		await act(async () => root!.unmount());
		root = null;
		await settle();
		expect(patches).toHaveLength(1);
		expect(rawNoteDraft(note.id)).toBeNull();
	});

	const remoteRename = () => {
		stored = { ...stored, title: "Groceries", body: "bread", rev: 2, stateRev: 2 };
	};

	const keepMine = async () => {
		const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
			(b) => b.textContent === "Keep mine",
		)!;
		await click(button);
	};

	const titleField = () => container.querySelector<HTMLInputElement>(".note-title")!;

	test("Keep mine keeps a rename made elsewhere when only the body was edited", async () => {
		await mount(async () => {});
		await editBody("milk and eggs");
		remoteRename();
		await act(async () => {
			win.dispatchEvent(new win.Event("focus"));
		});
		await settle();
		expect(titleField().value).toBe("Groceries");
		await keepMine();
		expect(stored.title).toBe("Groceries");
		expect(stored.body.trim()).toBe("milk and eggs");
	});

	test("Keep mine keeps a rename made elsewhere after a save was refused", async () => {
		await mount(async () => {});
		const pageFetch = globalThis.fetch;
		let refused = false;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (!refused && init?.method === "PATCH") {
					refused = true;
					remoteRename();
					return Promise.resolve(jsonResponse({ error: "conflict", note: stored }, 409));
				}
				return pageFetch(input, init);
			},
			{ preconnect: realFetch.preconnect },
		);
		await editBody("milk and eggs");
		await act(async () => {
			win.document.dispatchEvent(new win.Event("pagehide"));
			win.dispatchEvent(new win.Event("pagehide"));
		});
		await settle();
		expect(titleField().value).toBe("Groceries");
		await keepMine();
		expect(stored.title).toBe("Groceries");
		expect(stored.body.trim()).toBe("milk and eggs");
	});

	test("Keep mine after your own restore keeps the title you saw", async () => {
		const restoring = Promise.withResolvers<void>();
		const served = globalThis.fetch;
		const seen = stored.title;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/versions/2/restore")) {
					stored = { ...stored, title: "Old", body: "old body", rev: stored.rev + 1, stateRev: stored.stateRev + 1 };
					const reply = jsonResponse(stored);
					return restoring.promise.then(() => reply);
				}
				if (url.endsWith("/versions/2"))
					return Promise.resolve(jsonResponse({ rev: 2, source: "app", title: "Old", body: "old body", conversation: null, at: "2026-11-07T16:04:34.783Z", bytes: 12 }));
				if (url.endsWith("/versions"))
					return Promise.resolve(jsonResponse({ versions: [{ rev: 2, source: "app", conversation: null, at: "2026-11-07T16:04:34.783Z", bytes: 12 }] }));
				return served(input, init);
			},
			{ preconnect: realFetch.preconnect },
		);
		await mount(async () => {});
		const press = async (name: string) => {
			await click([...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith(name))!);
			await settle();
		};
		await press("Versions");
		await press("rev 2");
		await press("Restore");
		await editBody("milk and eggs");
		restoring.resolve();
		await settle();
		expect(titleField().value).toBe(seen);
		await keepMine();
		expect(stored.title).toBe(seen);
		expect(stored.body.trim()).toBe("milk and eggs");
	});

	const button = (label: string): HTMLButtonElement =>
		[...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;

	const failOnce = (matches: (init: RequestInit | undefined) => boolean) => {
		const pageFetch = globalThis.fetch;
		let failed = false;
		globalThis.fetch = Object.assign(
			(input: RequestInfo | URL, init?: RequestInit) => {
				if (!failed && matches(init)) {
					failed = true;
					return Promise.resolve(jsonResponse({ error: "database busy" }, 500));
				}
				return pageFetch(input, init);
			},
			{ preconnect: realFetch.preconnect },
		);
	};

	test("a failed refresh stops saying so once a later refresh works", async () => {
		await mount(async () => {});
		failOnce((init) => init?.method === undefined);
		const focus = async () => {
			await act(async () => {
				win.dispatchEvent(new win.Event("focus"));
			});
			await settle();
		};
		await focus();
		expect(alertText()).toContain("Couldn't refresh");
		await focus();
		expect(alertText()).toBeNull();
	});

	test("a failed pin stops saying so once the retry works", async () => {
		await mount(async () => {});
		failOnce((init) => init?.method === "PATCH");
		await click(button("Pin"));
		expect(alertText()).toContain("Couldn't pin the note");
		await click(button("Pin"));
		expect(alertText()).toBeNull();
	});

	test("an edit and immediate retype of discarded text re-arms durable capture and save", async () => {
		const discard = createRef<(() => void) | null>();
		await mount(async () => {}, discard);
		await editBody("unsent text");
		await act(async () => discard.current?.());
		expect(rawNoteDraft(note.id)).toBeNull();
		await act(async () => {
			milkdowns[0]!.action(replaceAll("different text"));
			milkdowns[0]!.action(replaceAll("unsent text"));
		});
		expect(rawNoteDraft(note.id)).toContain("unsent text");
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("unsent text");
	});

	test("discard cannot clear a durable draft subsequently owned by another editor", async () => {
		const discard = createRef<(() => void) | null>();
		await mount(async () => {}, discard);
		await editBody("this editor's unsent text");
		const other = writeNoteDraft({
			version: 1,
			noteId: note.id,
			baseRev: note.rev,
			baseBody: note.body,
			body: "another tab",
		});
		await act(async () => discard.current?.());
		expect(rawNoteDraft(note.id)).toBe(other);
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		expect(rawNoteDraft(note.id)).toBe(other);
	});

	describe("NoteView chat preparation", () => {
		test("a flushAndWait rejection surfaces inline — no mint, buffer stays, button frees", async () => {
			const chats: AppNote[] = [];
			await mount(async (n) => {
				chats.push(n);
			});
			await editBody("milkx");
			const ed = milkdowns[0]!;
			const origAction = ed.action.bind(ed);
			let armed = true;
			(ed as { action: unknown }).action = (ctx: (c: unknown) => unknown) => {
				if (armed) {
					armed = false;
					throw new Error("injected serializer failure");
				}
				return origAction(ctx);
			};
			const btn = chatButton();
			await click(btn);
			expect(chats).toHaveLength(0);
			expect(patches).toHaveLength(0);
			expect(alertText()).toContain(
				"Couldn't prepare this note for chat: injected serializer failure",
			);
			expect(container.querySelector(".ProseMirror")!.textContent).toContain("milkx");
			expect(btn.disabled).toBe(false);
		});

		test("a throwing onChat surfaces inline — the flush save landed, buffer untouched", async () => {
			let calls = 0;
			await mount(async () => {
				calls += 1;
				throw new Error("injected mint failure");
			});
			await editBody("milkx");
			const btn = chatButton();
			await click(btn);
			expect(calls).toBe(1);
			expect(patches).toHaveLength(1);
			expect(patches[0]!.body.body).toContain("milkx");
			expect(alertText()).toContain("Couldn't prepare this note for chat: injected mint failure");
			expect(container.querySelector(".ProseMirror")!.textContent).toContain("milkx");
			expect(btn.disabled).toBe(false);
		});

		test("chat stays busy through asynchronous minting and ignores duplicate clicks", async () => {
			const gate = Promise.withResolvers<void>();
			pendingChats.push(gate);
			let calls = 0;
			await mount(async () => {
				calls += 1;
				await gate.promise;
			});
			const btn = chatButton();
			await click(btn);
			expect(calls).toBe(1);
			expect(btn.disabled).toBe(true);
			await click(btn);
			expect(calls).toBe(1);
			expect(btn.disabled).toBe(true);

			await act(async () => gate.resolve());
			await settle();
			expect(btn.disabled).toBe(false);
		});

		test("an asynchronous mint failure surfaces inline and releases the busy guard", async () => {
			const gate = Promise.withResolvers<void>();
			pendingChats.push(gate);
			let calls = 0;
			await mount(async () => {
				calls += 1;
				if (calls === 1) await gate.promise;
			});
			const btn = chatButton();
			await click(btn);
			expect(btn.disabled).toBe(true);
			await act(async () => gate.reject(new Error("mint acknowledgement failed")));
			await settle();
			expect(alertText()).toContain(
				"Couldn't prepare this note for chat: mint acknowledgement failed",
			);
			expect(btn.disabled).toBe(false);
			await click(btn);
			expect(calls).toBe(2);
		});
	});
});

describe("quiet harbor regressions", () => {
	// The note page's own contracts: an archived note is read-only and
	// cannot start a note-bound chat (intake would 422 the empty
	// conversation's first message), and the leave guard's dirty report
	// reaches the App — an unsaved title/body or a standing conflict must
	// never die silently on navigation.

	const NOTE: AppNote = {
		id: "n1",
		projectId: null,
		title: "scratch",
		body: "draft body",
		rev: 3,
		stateRev: 3,
		lastSource: "app",
		pinnedAt: null,
		archivedAt: null,
		createdAt: "2026-10-10T00:00:00Z",
		updatedAt: "2026-10-10T00:00:00Z",
	};

	function jsonResponse(body: unknown, status = 200): Response {
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}

	describe("NoteView", () => {
		let win: Window;
		let container: HTMLElement;
		let root: Root | null = null;
		let installed: string[] = [];
		let note: AppNote;
		const realFetch = globalThis.fetch;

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
			note = NOTE;
			for (const [name, value] of [
				["window", win],
				["document", win.document],
				["navigator", win.navigator],
				["localStorage", win.localStorage],
				["Event", win.Event],
				["CustomEvent", win.CustomEvent],
				["getComputedStyle", win.getComputedStyle],
				["MutationObserver", win.MutationObserver],
				["Range", win.Range],
				["Node", win.Node],
				["HTMLElement", win.HTMLElement],
				["HTMLFieldSetElement", win.HTMLFieldSetElement],
				["HTMLUnknownElement", win.HTMLUnknownElement],
				["requestAnimationFrame", win.requestAnimationFrame],
				["cancelAnimationFrame", win.cancelAnimationFrame],
			] as const) {
				installGlobal(name, value);
			}
			for (const [name, value] of sdkDomGlobals(win)) {
				if (!(name in globalThis)) installGlobal(name, value);
			}
			installGlobal("dispatchEvent", win.dispatchEvent.bind(win));
			installGlobal("addEventListener", win.addEventListener.bind(win));
			installGlobal("removeEventListener", win.removeEventListener.bind(win));
			Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
			globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
				const url =
					typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url === `/api/app/notes/${note.id}` && init?.method === undefined) {
					return Promise.resolve(
						new Response(JSON.stringify(note), {
							headers: { "content-type": "application/json", etag: '"3"' },
						}),
					);
				}
				if (url === `/api/app/notes/${note.id}/edits`)
					return Promise.resolve(jsonResponse({ edits: [], before: null }));
				if (url === `/api/app/notes/${note.id}/versions`)
					return Promise.resolve(
						jsonResponse({
							versions: [
								{
									rev: 2,
									source: "app",
									conversation: null,
									at: "2026-11-07T16:04:34.783Z",
									bytes: 12,
								},
							],
						}),
					);
				return Promise.resolve(jsonResponse({ error: "unstubbed fetch" }, 404));
			}) as typeof fetch;
		});

		afterEach(async () => {
			if (root !== null) {
				await act(async () => {
					root?.unmount();
				});
				root = null;
			}
			await win.happyDOM.close();
			globalThis.fetch = realFetch;
			Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
			for (const name of installed) Reflect.deleteProperty(globalThis, name);
			installed = [];
		});

		const settle = async () => {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});
		};
		const waitFor = async (pred: () => boolean, label: string) => {
			for (let i = 0; i < 100; i++) {
				if (pred()) return;
				await settle();
			}
			throw new Error(`timed out waiting for ${label}`);
		};
		const mount = async (el: ReactNode) => {
			root = createRoot(container);
			await act(async () => {
				root?.render(withLive(el));
			});
			await waitFor(() => container.querySelector(".note-title") !== null, "the loaded note page");
			if (note.archivedAt === null)
				await waitFor(() => container.querySelector(".ProseMirror") !== null, "the loaded editor");
		};

		test("an archived note renders read-only and cannot start a chat", async () => {
			note = { ...NOTE, archivedAt: "2026-10-11T00:00:00Z" };
			let chatted = false;
			await mount(
				<NoteView
					token={null}
					noteId="n1"
					onChat={() => {
						chatted = true;
					}}
					onDeleted={() => {}}
				/>,
			);
			// No editor, no title edit — the archived body is a document,
			// not a draft.
			expect(container.querySelector(".note-readonly")?.textContent).toBe("draft body");
			expect(container.querySelector<HTMLInputElement>(".note-title")?.disabled).toBe(true);
			const chat = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
				b.textContent?.includes("Chat with this note"),
			);
			expect(chat?.disabled).toBe(true);
			await act(async () => {
				chat?.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
			});
			expect(chatted).toBe(false);
		});

		test("an opened note takes the keyboard when the row that opened it is gone", async () => {
			await mount(
				<NoteView token={null} noteId="n1" onChat={() => {}} onDeleted={() => {}} />,
			);
			expect(win.document.activeElement?.classList.contains("notepage")).toBe(true);
		});

		test("the versions list shows a readable time, not the stored ISO stamp", async () => {
			await mount(
				<NoteView token={null} noteId="n1" onChat={() => {}} onDeleted={() => {}} />,
			);
			const toggle = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
				(b) => b.textContent === "Versions",
			);
			await act(async () => {
				toggle?.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
			});
			await waitFor(() => container.querySelector(".note-versions li") !== null, "the versions");
			const row = container.querySelector(".note-versions li small")?.textContent ?? "";
			const iso = container.querySelector(".note-versions time")?.getAttribute("datetime") ?? "";
			expect(row).toBe(`${ts(iso)} · 12 B`);
			expect(row).not.toContain(iso);
			const panel = container.querySelector(".note-versions");
			expect(panel?.getAttribute("role")).toBe("dialog");
			expect(panel?.getAttribute("aria-label")).toBe("Versions");
		});

		test("focus stays in the versions panel after Close and after Restore", async () => {
			const served = globalThis.fetch;
			globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url === `/api/app/notes/${note.id}/versions/2`)
					return Promise.resolve(jsonResponse({ rev: 2, source: "app", title: "Old", body: "old body", conversation: null, at: "2026-11-07T16:04:34.783Z", bytes: 12 }));
				if (url.startsWith(`/api/app/notes/${note.id}/restore`) || url.startsWith(`/api/app/notes/${note.id}/versions/2/restore`))
					return Promise.resolve(jsonResponse({ ...note, rev: 4, body: "old body" }));
				return served(input, init);
			}) as typeof fetch;
			await mount(<NoteView token={null} noteId="n1" onChat={() => {}} onDeleted={() => {}} />);
			const button = (name: string) =>
				[...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.startsWith(name));
			const press = async (name: string) => {
				const target = button(name);
				target?.focus();
				await act(async () => target?.click());
				await settle();
			};
			await press("Versions");
			await waitFor(() => container.querySelector(".note-versions li") !== null, "the versions");
			const panel = () => container.querySelector(".note-versions");
			for (const leave of ["Close", "Restore"]) {
				await press("rev 2");
				await waitFor(() => container.querySelector(".note-version-preview") !== null, "the preview");
				await press(leave);
				await waitFor(() => container.querySelector(".note-version-preview") === null, "the preview to close");
				expect(panel()?.contains(win.document.activeElement as unknown as Node)).toBe(true);
			}
		});

	test("Close diff gives keyboard focus back to the edit that opened it", async () => {
		const edits = `/api/app/notes/${note.id}/edits`;
		const stubbed = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url === edits)
				return Promise.resolve(jsonResponse({ edits: [{ rev: 3, author: "operator", at: note.updatedAt, what: null, reason: null }], before: null }));
			if (url === `${edits}/3`)
				return Promise.resolve(jsonResponse({ rev: 3, author: "operator", at: note.updatedAt, what: null, reason: null, title: null, body: { before: "a", after: "b" } }));
			return stubbed(input, init);
		}) as typeof fetch;
		const button = (label: string) => [...container.querySelectorAll("button")].find(
			(el) => el.textContent === label,
		);
		await mount(<NoteView token={null} noteId="n1" onChat={() => {}} onDeleted={() => {}} />);
		await act(async () => button("Versions")!.click());
		await waitFor(() => button("View diff · rev 3") !== undefined, "revision 3");
		const opener = button("View diff · rev 3")!;
		opener.focus();
		await act(async () => opener.click());
		await waitFor(() => button("Close diff") !== undefined, "the diff");
		const close = button("Close diff")!;
		close.focus();
		await act(async () => close.click());
		expect((win.document.activeElement as unknown as Element) === opener).toBe(true);
	});

	test("earlier edits arriving late do not replace refreshed history", async () => {
		const refresh = Promise.withResolvers<Response>();
		const earlier = Promise.withResolvers<Response>();
		const listEdits = `/api/app/notes/${note.id}/edits`;
		const requests: string[] = [];
		const editPage = (rev: number, before: number | null) => jsonResponse({
			edits: [{ rev, author: "operator", at: note.updatedAt, what: null, reason: null }], before,
		});
		const stubbed = globalThis.fetch;
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (!url.startsWith(listEdits)) return stubbed(input, init);
			requests.push(url);
			if (url === `${listEdits}?before=3`) return earlier.promise;
			if (url === `${listEdits}?before=4`) return Promise.resolve(editPage(3, 3));
			return requests.length === 1 ? Promise.resolve(editPage(3, 3)) : refresh.promise;
		}) as typeof fetch;
		const button = (label: string) => [...container.querySelectorAll("button")].find(
			(el) => el.textContent === label,
		);
		await mount(
			<NoteView token={null} noteId="n1" onChat={() => {}} onDeleted={() => {}} />,
		);
		await act(async () => button("Versions")!.click());
		await waitFor(() => button("View diff · rev 3") !== undefined, "revision 3");
		note = { ...note, rev: 4, stateRev: note.stateRev + 1 };
		await act(async () => win.dispatchEvent(new win.Event("focus")));
		await waitFor(() => requests.length === 2, "the history refresh request");
		await act(async () => button("Earlier edits")!.click());
		expect(requests[2]).toBe(`${listEdits}?before=3`);
		await act(async () => refresh.resolve(editPage(4, 4)));
		await waitFor(() => button("View diff · rev 4") !== undefined, "revision 4");
		await act(async () => earlier.resolve(editPage(2, null)));
		expect(button("View diff · rev 4")).toBeDefined();
		expect(button("View diff · rev 2")).toBeUndefined();
		await act(async () => button("Earlier edits")!.click());
		expect(requests[3]).toBe(`${listEdits}?before=4`);
		await waitFor(() => button("View diff · rev 3") !== undefined, "the earlier revision");
		expect(button("View diff · rev 4")).toBeDefined();
	});

		test("the versions popover sits in the Versions button's wrapper and closes on outside press or Escape", async () => {
			await mount(
				<NoteView token={null} noteId="n1" onChat={() => {}} onDeleted={() => {}} />,
			);
			const toggle = () =>
				[...container.querySelectorAll<HTMLButtonElement>("button")].find(
					(b) => b.textContent === "Versions",
				);
			const open = async () => {
				await act(async () => {
					toggle()?.dispatchEvent(new win.Event("click", { bubbles: true }) as unknown as Event);
				});
				await waitFor(() => container.querySelector(".note-versions li") !== null, "the versions");
			};
			await open();
			// Anchored: the list lives inside the same wrapper as its button.
			expect(toggle()?.parentElement?.querySelector(".note-versions")).not.toBeNull();
			expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
			// A press inside the popover keeps it open.
			await act(async () => {
				container
					.querySelector(".note-versions")
					?.dispatchEvent(new win.Event("pointerdown", { bubbles: true }) as unknown as Event);
			});
			expect(container.querySelector(".note-versions")).not.toBeNull();
			// A press elsewhere closes it.
			await act(async () => {
				container
					.querySelector(".note-title")
					?.dispatchEvent(new win.Event("pointerdown", { bubbles: true }) as unknown as Event);
			});
			expect(container.querySelector(".note-versions")).toBeNull();
			// Escape closes it too.
			await open();
			await act(async () => {
				win.document.dispatchEvent(
					new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
				);
			});
			expect(container.querySelector(".note-versions")).toBeNull();
			expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
		});

		test("a title edit reports dirty to the App and a clean page reports clean — unmount resets", async () => {
			const reports: boolean[] = [];
			await mount(
				<NoteView
					token={null}
					noteId="n1"
					onChat={() => {}}
					onDeleted={() => {}}
					onDirtyChange={(d) => reports.push(d)}
				/>,
			);
			expect(reports).toEqual([false]);
			const title = container.querySelector<HTMLInputElement>(".note-title")!;
			const typeTitle = async (value: string) => {
				await act(async () => {
					// The native setter + focus/keyup — React's tracked-value
					// input skips a plain .value assignment (App.test's ruling).
					title.focus();
					Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(
						title,
						value,
					);
					title.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
					title.dispatchEvent(
						new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
					);
				});
				await settle();
			};
			await typeTitle("scratch — edited");
			expect(reports.at(-1)).toBe(true);
			await typeTitle("scratch");
			expect(reports.at(-1)).toBe(false);
			await act(async () => {
				root?.unmount();
			});
			root = null;
			expect(reports.at(-1)).toBe(false);
		});

		test("confirmed discard clears a title draft before a trailing blur can save it", async () => {
			const discard = createRef<(() => void) | null>();
			let patches = 0;
			const fetchPage = globalThis.fetch;
			globalThis.fetch = Object.assign(
				async (input: RequestInfo | URL, init?: RequestInit) => {
					if (init?.method === "PATCH") patches++;
					return fetchPage(input, init);
				},
				{ preconnect: realFetch.preconnect },
			);
			await mount(
				<NoteView
					token={null}
					noteId="n1"
					onChat={() => {}}
					onDeleted={() => {}}
					discardRef={discard}
				/>,
			);
			const title = container.querySelector<HTMLInputElement>(".note-title")!;
			await act(async () => {
				title.focus();
				Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(
					title,
					"discarded title",
				);
				title.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
				title.dispatchEvent(
					new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
				);
			});
			expect(title.value).toBe("discarded title");
			expect(discard.current).not.toBeNull();
			await act(async () => {
				discard.current?.();
				title.dispatchEvent(new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event);
			});
			expect(patches).toBe(0);
			expect(title.value).toBe(note.title);
			await act(async () => root?.unmount());
			root = null;
			expect(discard.current).toBeNull();
		});
	});

	// The index's truncation contract: each list's own `truncated` bit
	// decides the notice — the client never re-derives it from row counts.
	describe("NotesIndex", () => {
		const SUMMARY: AppNoteSummary = {
			id: "n1",
			projectId: null,
			title: "scratch",
			rev: 1,
			stateRev: 1,
			pinnedAt: null,
			archivedAt: null,
			updatedAt: "2026-10-10T00:00:00Z",
			preview: "",
		};

		let win: Window;
		let container: HTMLElement;
		let root: Root | null = null;
		let installed: string[] = [];
		let listBodies: { active: unknown; archived: unknown };
		const realFetch = globalThis.fetch;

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
			listBodies = {
				active: { notes: [SUMMARY], truncated: false },
				archived: { notes: [], truncated: false },
			};
			for (const [name, value] of [
				["window", win],
				["document", win.document],
				["navigator", win.navigator],
				["localStorage", win.localStorage],
				["Event", win.Event],
				["CustomEvent", win.CustomEvent],
				["getComputedStyle", win.getComputedStyle],
				["MutationObserver", win.MutationObserver],
				["Range", win.Range],
				["Node", win.Node],
				["HTMLElement", win.HTMLElement],
				["HTMLFieldSetElement", win.HTMLFieldSetElement],
				["HTMLTextAreaElement", win.HTMLTextAreaElement],
				["HTMLSelectElement", win.HTMLSelectElement],
				["HTMLInputElement", win.HTMLInputElement],
				["HTMLButtonElement", win.HTMLButtonElement],
				["HTMLUnknownElement", win.HTMLUnknownElement],
				["requestAnimationFrame", win.requestAnimationFrame],
				["cancelAnimationFrame", win.cancelAnimationFrame],
			] as const) {
				installGlobal(name, value);
			}
			for (const [name, value] of sdkDomGlobals(win)) {
				if (!(name in globalThis)) installGlobal(name, value);
			}
			installGlobal("dispatchEvent", win.dispatchEvent.bind(win));
			installGlobal("addEventListener", win.addEventListener.bind(win));
			installGlobal("removeEventListener", win.removeEventListener.bind(win));
			Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
			globalThis.fetch = ((input: RequestInfo | URL) => {
				const url =
					typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url === "/api/app/notes" || url.startsWith("/api/app/notes?")) {
					const u = new URL(url, "http://localhost");
					return Promise.resolve(
						jsonResponse(
							u.searchParams.get("archived") === "1" ? listBodies.archived : listBodies.active,
						),
					);
				}
				return Promise.resolve(jsonResponse({ error: "unstubbed fetch" }, 404));
			}) as typeof fetch;
		});

		afterEach(async () => {
			if (root !== null) {
				await act(async () => {
					root?.unmount();
				});
				root = null;
			}
			await win.happyDOM.close();
			globalThis.fetch = realFetch;
			Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
			for (const name of installed) Reflect.deleteProperty(globalThis, name);
			installed = [];
		});

		const settle = async () => {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 30));
			});
		};
		const waitFor = async (pred: () => boolean, label: string) => {
			for (let i = 0; i < 100; i++) {
				if (pred()) return;
				await settle();
			}
			throw new Error(`timed out waiting for ${label}`);
		};
		const mount = async (el: ReactNode) => {
			root = createRoot(container);
			await act(async () => {
				root?.render(withLive(el));
			});
			// The list's own fetch is debounced — a rendered row is the
			// loaded marker, not the filters that paint immediately.
			await waitFor(() => container.querySelector(".note-list-title") !== null, "a rendered note row");
		};

		test("a bot's note names its bot, and bots appear in the owner filter", async () => {
			listBodies.active = { notes: [{ ...SUMMARY, title: "Lisbon itinerary", botId: "b1" }], truncated: false };
			const urls: string[] = [];
			const listFetch = globalThis.fetch;
			globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
				urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
				return listFetch(input, init);
			}) as typeof fetch;
					const bot = { id: "b1", name: "Trip Planner", instructions: "", folder: null, model: null, thinking: null, mainConversationId: "app/trip", sideConversationIds: [], canMoveBack: false };
					await mount(<NotesIndex token={null} bots={[bot]} onOpen={() => {}} />);
			expect([...container.querySelectorAll("td")].map((cell) => cell.textContent)).toContain("Trip Planner");
			const filter = container.querySelector<HTMLSelectElement>('select[aria-label="Filter notes by owner"]')!;
			expect([...filter.children].map((child) =>
				child.tagName === "OPTGROUP"
					? `${child.getAttribute("label")}: ${[...child.children].map((option) => option.textContent).join(", ")}`
					: child.textContent,
			)).toEqual(["All owners", "Global", "Little Goblin", "Bots: Trip Planner"]);
			await act(async () => {
				filter.value = "b1";
				filter.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			await waitFor(() => urls.some((url) => url.includes("owner=b1")), "a bot owner list request");
			expect(urls.some((url) => url.includes("project=b1"))).toBe(false);
		});

		test("a capped list says so — active and archived carry their own notice", async () => {
			listBodies = {
				active: { notes: [SUMMARY], truncated: true },
				archived: {
					notes: [{ ...SUMMARY, id: "n2", title: "gone", archivedAt: "2026-10-11T00:00:00Z" }],
					truncated: true,
				},
			};
			await mount(<NotesIndex token={null} onOpen={() => {}} />);
			expect(container.textContent).toContain("Showing the first 1 matching notes");
			expect(container.textContent).not.toContain("gone");
			const status = container.querySelector<HTMLSelectElement>('select[aria-label="Filter notes by status"]')!;
			await act(async () => {
				status.value = "archived";
				status.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			await waitFor(() => container.querySelector(".note-list-title")?.textContent === "gone", "an archived note row");
			expect(container.textContent).toContain("Showing the first 1 matching notes");
		});

		test("a successful reload clears an earlier list error", async () => {
			let failList = true;
			const stubbed = globalThis.fetch;
			globalThis.fetch = ((input: RequestInfo | URL) => {
				const url =
					typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				const feed = goblinFeedResponse(url);
				if (feed !== null) return Promise.resolve(feed);
				if (failList && url.startsWith("/api/app/notes")) {
					return Promise.resolve(jsonResponse({ error: "list down" }, 500));
				}
				return stubbed(input);
			}) as typeof fetch;
			const store = new LiveStore(null);
			root = createRoot(container);
			await act(async () => {
				root?.render(withLive(<NotesIndex token={null} onOpen={() => {}} />, store));
			});
			await waitFor(() => container.querySelector('[role="alert"]') !== null, "the list error");
			expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn't load notes");

			failList = false;
			goblinLive.feed = null;
			const stop = store.start();
			try {
				await waitFor(() => goblinLive.feed !== null, "the live feed");
				await act(async () => emitLiveVersions({ notes: "n-reload" }));
				await waitFor(() => container.querySelector(".note-list-title") !== null, "a reloaded note row");
				expect(container.querySelector('[role="alert"]')).toBeNull();
			} finally {
				stop();
			}
		});

		test("opening the list asks for it at once; only typing waits", async () => {
			const urls: string[] = [];
			const listFetch = globalThis.fetch;
			globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.startsWith("/api/app/notes")) urls.push(url);
				return listFetch(input, init);
			}) as typeof fetch;
			root = createRoot(container);
			await act(async () => {
				root?.render(withLive(<NotesIndex token={null} onOpen={() => {}} />));
			});
			await settle();
			expect(urls).toHaveLength(1);
			const search = container.querySelector<HTMLInputElement>('input[aria-label="Search notes"]')!;
			await act(async () => {
				search.focus();
				Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(search, "milk");
				search.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
				search.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true, key: "k" }) as unknown as Event);
			});
			await settle();
			expect(urls).toHaveLength(1);
			await waitFor(() => urls.some((url) => url.includes("q=milk")), "the search request");
		});

		test.each([
			[1, "This deletes the note and all its versions."],
			[2, "This deletes the notes and all their versions."],
		])("deleting %d archived notes forever names them correctly", async (count, sentence) => {
			const gone = { ...SUMMARY, archivedAt: "2026-10-11T00:00:00Z" };
			listBodies = {
				active: { notes: [SUMMARY], truncated: false },
				archived: {
					notes: [
						{ ...gone, id: "n2", title: "gone" },
						{ ...gone, id: "n3", title: "also gone" },
					].slice(0, count),
					truncated: false,
				},
			};
			await mount(<NotesIndex token={null} onOpen={() => {}} />);
			const status = container.querySelector<HTMLSelectElement>('select[aria-label="Filter notes by status"]')!;
			await act(async () => {
				status.value = "archived";
				status.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
			});
			await waitFor(() => container.querySelector(".note-list-title")?.textContent === "gone", "an archived note row");
			await act(async () => {
				container.querySelector<HTMLElement>('[aria-label="Select all shown notes"]')!.click();
			});
			await act(async () => {
				[...container.querySelectorAll<HTMLButtonElement>("button")]
					.find((button) => button.textContent === "Delete…")!
					.click();
			});
			expect(document.querySelector(".note-batch-dialog")?.textContent).toContain(sentence);
		});

		test("a complete list carries no truncation notice", async () => {
			listBodies = {
				active: { notes: [SUMMARY], truncated: false },
				archived: {
					notes: [{ ...SUMMARY, id: "n2", title: "gone", archivedAt: "2026-10-11T00:00:00Z" }],
					truncated: false,
				},
			};
			await mount(<NotesIndex token={null} onOpen={() => {}} />);
			expect(container.textContent).not.toContain("Showing the first");
			expect(container.textContent).not.toContain("gone");
		});
	});
});
