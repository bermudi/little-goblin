// Document edits go through the real editor via handle.editor() —
// Milkdown's listener plugin debounces doc updates ~200ms, so tests
// wait LISTENER_MS after each edit before expecting the debounce
// (saveDelayMs) to have started.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";
import { Editor, editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import { getMarkdown, replaceAll } from "@milkdown/kit/utils";
import type { AppNote } from "../../src/http/app-wire.ts";
import NoteEditor, { type NoteEditorHandle } from "./NoteEditor.tsx";

const DELAY = 20; // ms — the component's save debounce, shortened
const LISTENER_MS = 260; // Milkdown's own 200ms update debounce + margin

const note: AppNote = {
	id: "n-1",
	projectId: null,
	title: "t",
	body: "- a\n- b",
	rev: 1,
	stateRev: 1,
	lastSource: "app",
	pinnedAt: null,
	archivedAt: null,
	createdAt: "x",
	updatedAt: "x",
};

interface PatchCall {
	body: { body?: string; title?: string; source?: string; reason?: string };
	init: RequestInit;
}
const patches: PatchCall[] = [];
interface RewriteCall {
	body: { selection: string; instruction: string };
	signal: AbortSignal | null;
}
const rewrites: RewriteCall[] = [];
const realMake = Editor.make;
const ops: string[] = []; // request order: "patch" | "rewrite"
let rewriteText = "**rewritten**";
let holdRewriteFlag = false;
let pendingRewriteRelease: (() => void) | null = null;
let failRewriteOnce: { status: number; body: unknown } | null = null;

const jsonResponse = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

let win: Window;
let container: HTMLElement;
let root: Root | null = null;
let installed: string[] = [];
let holdPatchFlag = false;
let pendingRelease: (() => void) | null = null;
// A one-shot 409: the next PATCH answers {error, note} like the real
// conflict path, once.
let conflictOnce: AppNote | null = null;
// One-shot failures: a response-level refusal (4xx/5xx) or a thrown
// TypeError mimicking a dropped network.
let failPatchOnce: { status: number; body: unknown } | null = null;
let rejectPatchOnce = false;
let loseAnswers = 0;
let checkRev = false;
// The fake's note row — a PATCH mutates it, so an ack always carries
// the server's real rev/token for the write it just accepted.
let stored: AppNote = { ...note };
let pendingCreateRelease: (() => void) | null = null;
const realFetch = globalThis.fetch;

// Hold the next PATCH's response open so a test can edit mid-flight.
const holdPatch = () => {
	holdPatchFlag = true;
};
const releasePatch = () => {
	pendingRelease?.();
	pendingRelease = null;
};
const holdRewrite = () => {
	holdRewriteFlag = true;
};
const releaseRewrite = () => {
	pendingRewriteRelease?.();
	pendingRewriteRelease = null;
};

// Park Editor.create() behind a gate so a test can race a remote
// answer (reload/conflict) into the window before the editor exists.
const holdCreate = () => {
	const gate = Promise.withResolvers<void>();
	Editor.make = (() => {
		const ed = realMake();
		const create = ed.create.bind(ed);
		// readonly on the type — instance-level swap, restored by
		// afterEach assigning Editor.make back.
		Reflect.set(ed, "create", () => gate.promise.then(create));
		return ed;
	}) as typeof Editor.make;
	pendingCreateRelease = () => {
		gate.resolve();
		pendingCreateRelease = null;
	};
};
const theirs = (over: Partial<AppNote> = {}): AppNote => ({
	...note,
	rev: 5,
	// Orders ahead of anything the mounted editor has seen — the
	// token, not the rev, is what stale guards compare.
	stateRev: 4,
	body: "theirs body",
	title: "theirs title",
	updatedAt: "y",
	...over,
});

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
	holdPatchFlag = false;
	pendingRelease = null;
	conflictOnce = null;
	failPatchOnce = null;
	rejectPatchOnce = false;
	loseAnswers = 0;
	checkRev = false;
	stored = { ...note };
	pendingCreateRelease = null;
	rewrites.length = 0;
	ops.length = 0;
	rewriteText = "**rewritten**";
	holdRewriteFlag = false;
	pendingRewriteRelease = null;
	failRewriteOnce = null;
	savedNotes.length = 0;
	conflicts.length = 0;
	busies.length = 0;
	applyings.length = 0;
	dirtyReports.length = 0;
	// happy-dom's realm, same seam as the other mounted tests plus the
	// ProseMirror-facing globals noteMarkdown.test.ts installs.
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
		"NodeFilter",
		"HTMLElement",
		"HTMLFieldSetElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"KeyboardEvent",
		"HTMLUnknownElement",
		"getComputedStyle",
		"requestAnimationFrame",
		"cancelAnimationFrame",
	] as const) {
		const value = Reflect.get(win as unknown as Record<string, unknown>, name);
		if (value !== undefined) installGlobal(name, value);
	}
	installGlobal("dispatchEvent", win.dispatchEvent.bind(win));
	installGlobal("addEventListener", win.addEventListener.bind(win));
	installGlobal("removeEventListener", win.removeEventListener.bind(win));
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		if (url.endsWith("/rewrite") && method === "POST") {
			const body = JSON.parse(init?.body as string) as RewriteCall["body"];
			rewrites.push({ body, signal: init?.signal ?? null });
			ops.push("rewrite");
			if (failRewriteOnce !== null) {
				const f = failRewriteOnce;
				failRewriteOnce = null;
				return Promise.resolve(jsonResponse(f.body, f.status));
			}
			if (holdRewriteFlag) {
				holdRewriteFlag = false;
				return new Promise<Response>((res) => {
					pendingRewriteRelease = () => res(jsonResponse({ replacement: rewriteText }));
				});
			}
			return Promise.resolve(jsonResponse({ replacement: rewriteText }));
		}
		if (url.startsWith("/api/app/notes/") && method === "PATCH") {
			const body = JSON.parse(init?.body as string) as PatchCall["body"];
			patches.push({ body, init: init ?? {} });
			ops.push("patch");
			if (conflictOnce !== null) {
				const c = conflictOnce;
				conflictOnce = null;
				// The winning write landed server-side — the row's
				// token is at least what the conflict answer reports.
				stored.stateRev = Math.max(stored.stateRev, c.stateRev);
				return Promise.resolve(jsonResponse({ error: "conflict", note: c }, 409));
			}
			if (failPatchOnce !== null) {
				const f = failPatchOnce;
				failPatchOnce = null;
				return Promise.resolve(jsonResponse(f.body, f.status));
			}
			if (rejectPatchOnce) {
				rejectPatchOnce = false;
				return Promise.reject(new TypeError("fetch failed"));
			}
			// Applied at answer time: a held PATCH that comes back 409
			// never touched the row; a landed one bumps both counters.
			const apply = (): AppNote => {
				if (body.title !== undefined) stored.title = body.title;
				if (body.body !== undefined) stored.body = body.body;
				stored.rev += 1;
				stored.stateRev += 1;
				return { ...stored };
			};
			if (checkRev) {
				const match = (init?.headers as Record<string, string>)["if-match"];
				if (match !== `"${stored.rev}"`)
					return Promise.resolve(jsonResponse({ error: "conflict", note: { ...stored } }, 409));
				if (body.body === stored.body && (body.title === undefined || body.title === stored.title))
					return Promise.resolve(jsonResponse({ ...stored }));
			}
			if (loseAnswers > 0) {
				loseAnswers -= 1;
				apply();
				return Promise.reject(new TypeError("fetch failed"));
			}
			if (holdPatchFlag) {
				holdPatchFlag = false;
				return new Promise<Response>((res) => {
					// The server's answer is decided when the response
					// lands, not when the request left — a held PATCH can
					// still come back 409.
					pendingRelease = () => {
						if (conflictOnce !== null) {
							const c = conflictOnce;
							conflictOnce = null;
							stored.stateRev = Math.max(stored.stateRev, c.stateRev);
							res(jsonResponse({ error: "conflict", note: c }, 409));
						} else {
							res(jsonResponse(apply()));
						}
					};
				});
			}
			return Promise.resolve(jsonResponse(apply()));
		}
		return Promise.resolve(jsonResponse({ error: `unfaked ${method} ${url}` }, 500));
	}) as typeof fetch;
});

afterEach(async () => {
	releasePatch();
	releaseRewrite();
	pendingCreateRelease?.();
	pendingCreateRelease = null;
	Editor.make = realMake;
	if (root !== null) {
		await act(async () => root!.unmount());
		root = null;
	}
	patches.length = 0;
	await win.happyDOM.close();
	for (const name of installed) Reflect.deleteProperty(globalThis, name);
	installed = [];
	globalThis.fetch = realFetch;
});

const tick = (ms: number) => act(async () => await new Promise((r) => setTimeout(r, ms)));
const settle = () => tick(DELAY * 4); // mount/create + component debounce
const notice = () => tick(LISTENER_MS); // Milkdown's update debounce
const until = async (done: () => boolean, what: string) => {
	const deadline = Date.now() + 5_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await tick(10);
	}
};

const savedNotes: AppNote[] = [];
const conflicts: AppNote[] = [];
const busies: boolean[] = [];
const applyings: boolean[] = [];
const dirtyReports: boolean[] = [];

async function mount(
	body = note.body,
	saveDelayMs = DELAY,
	noteOver: Partial<AppNote> = {},
): Promise<{ current: NoteEditorHandle | null }> {
	const ref = createRef<NoteEditorHandle>();
	await act(async () =>
		root!.render(
			<NoteEditor
				ref={ref}
				token={null}
				noteId={note.id}
				initialNote={{ ...note, ...noteOver, body }}
				onSaved={(n) => savedNotes.push(n)}
				onConflict={(n) => conflicts.push(n)}
				onDirty={(dirty) => dirtyReports.push(dirty)}
				onRewriteBusy={(b) => busies.push(b)}
				onRewriteApplying={(a) => applyings.push(a)}
				saveDelayMs={saveDelayMs}
			/>,
		),
	);
	return ref;
}

async function edit(ref: { current: NoteEditorHandle | null }, md: string): Promise<void> {
	await act(async () => ref.current?.editor()?.action(replaceAll(md)));
}

async function typeReason(field: HTMLInputElement, value: string): Promise<void> {
	await act(async () => {
		field.focus();
		Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(field, value);
		field.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		field.dispatchEvent(new win.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event);
	});
}

// A real PM TextSelection dispatched through the view — the same
// shape keyboard and mouse selections produce through selectionUpdated.
async function select(
	ref: { current: NoteEditorHandle | null },
	from: number,
	to: number,
): Promise<void> {
	await act(async () => {
		ref.current?.editor()?.action((ctx) => {
			const view = ctx.get(editorViewCtx);
			view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
		});
	});
	await tick(0);
}

const toolbarBtn = (): HTMLButtonElement | null =>
	container.querySelector<HTMLButtonElement>(".note-editor-foot button");

// The durable draft record for this note — the happy-dom localStorage
// installed as the global is the module's store.
const DRAFT_KEY = `goblin.note-draft.v1:${encodeURIComponent(note.id)}`;
interface StoredDraft {
	version: 1;
	noteId: string;
	baseRev: number;
	baseBody: string;
	body: string;
}
const storedDraft = (): StoredDraft | null => {
	const raw = (globalThis.localStorage as Storage | undefined)?.getItem(DRAFT_KEY) ?? null;
	return raw === null ? null : (JSON.parse(raw) as StoredDraft);
};
const seedDraft = (over: Partial<StoredDraft> = {}): string => {
	const rec: StoredDraft = {
		version: 1,
		noteId: note.id,
		baseRev: note.rev,
		baseBody: note.body,
		body: "seeded work",
		...over,
	};
	const raw = JSON.stringify(rec);
	(globalThis.localStorage as Storage).setItem(DRAFT_KEY, raw);
	return raw;
};
const panelText = (sel: string): string | null => container.querySelector(sel)?.textContent ?? null;
const clickBtn = async (text: string): Promise<void> => {
	const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
		(b) => b.textContent === text,
	);
	expect(btn).toBeDefined();
	await act(async () => btn!.click());
};
async function typeInstruction(text: string): Promise<void> {
	const ta = container.querySelector<HTMLTextAreaElement>(".note-rewrite-field textarea")!;
	await act(async () => {
		// Focus + keyup too — React's text-input fallback needs it in
		// this environment.
		ta.focus();
		Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(
			ta,
			text,
		);
		ta.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
		ta.dispatchEvent(
			new win.KeyboardEvent("keyup", { bubbles: true, key: "e" }) as unknown as Event,
		);
	});
}

// Open the flow: select in the doc, toolbar click, wait out the
// pre-flush into the instruction phase.
async function openFlow(
	ref: { current: NoteEditorHandle | null },
	from: number,
	to: number,
	instruction = "tighten it",
): Promise<void> {
	await select(ref, from, to);
	await clickBtn("Rewrite selection");
	await settle();
	await typeInstruction(instruction);
}

describe("NoteEditor save loop", () => {
	test("autosave waits for a reason to be finished and preserves a newer reason during the ack", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		const field = container.querySelector<HTMLInputElement>(".note-edit-reason")!;
		holdPatch();
		const reports = dirtyReports.length;
		await edit(ref, "corrected text");
		await typeReason(field, "Fix ty");
		await until(() => dirtyReports.length > reports, "the edit to register");
		await notice();
		expect(patches).toHaveLength(0);
		await typeReason(field, "Fix typo");
		await act(async () => field.blur());
		await until(() => patches.length === 1, "the first save");
		expect(patches.map(({ body }) => body.reason)).toEqual(["Fix typo"]);

		await typeReason(field, "Add a detail");
		await act(async () => field.blur());
		await act(async () => releasePatch());
		expect(field.value).toBe("Add a detail");
		await edit(ref, "corrected text with detail");
		await until(() => patches.length === 2, "the second save");
		expect(patches.map(({ body }) => body.reason)).toEqual(["Fix typo", "Add a detail"]);
		expect(field.value).toBe("");
		await edit(ref, "another edit");
		await until(() => patches.length === 3, "the third save");
		expect(patches.map(({ body }) => body.reason)).toEqual(["Fix typo", "Add a detail", undefined]);
	});

	test("tab hide saves the text and keeps the unfinished reason for the next edit", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		const field = container.querySelector<HTMLInputElement>(".note-edit-reason")!;
		holdPatch();
		await edit(ref, "corrected text");
		await typeReason(field, "Fix ty");
		await act(async () => {
			Object.defineProperty(win.document, "hasFocus", { value: () => false, configurable: true });
			field.dispatchEvent(new win.FocusEvent("focusout", { bubbles: true }) as unknown as Event);
			Object.defineProperty(win.document, "visibilityState", { value: "hidden", configurable: true });
			win.document.dispatchEvent(new win.Event("visibilitychange"));
		});
		await until(() => patches.length === 1, "the tab-hide flush");
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("corrected text");
		expect(patches[0]!.body.reason).toBeUndefined();
		await act(async () => releasePatch());
		expect(field.value).toBe("Fix ty");

		Reflect.deleteProperty(win.document, "hasFocus");
		Object.defineProperty(win.document, "visibilityState", { value: "visible", configurable: true });
		await act(async () => field.blur());
		await edit(ref, "corrected text with detail");
		await until(() => patches.length === 2, "the second save");
		expect(patches.map(({ body }) => body.reason)).toEqual([undefined, "Fix ty"]);
		expect(field.value).toBe("");
	});

	test("tab hide flushes the latest text even with a save in flight and a reason unfinished", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "first edit");
		await until(() => patches.length === 1, "the first save");
		expect(patches).toHaveLength(1);
		await edit(ref, "latest edit");
		const field = container.querySelector<HTMLInputElement>(".note-edit-reason")!;
		await typeReason(field, "Unfinished");
		await act(async () => {
			Object.defineProperty(win.document, "visibilityState", { value: "hidden" });
			win.document.dispatchEvent(new win.Event("visibilitychange"));
		});
		await act(async () => releasePatch());
		await until(() => patches.length === 2, "the queued save");
		expect(patches).toHaveLength(2);
		expect(stored.body).toContain("latest edit");
		expect(patches[1]!.body.reason).toBeUndefined();
		expect(field.value).toBe("Unfinished");
	});

	test("mounting a body Milkdown normalizes autosaves nothing", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await notice();
		await settle();
		expect(patches).toHaveLength(0);
	});

	test("the note body is a named text field, also while a rewrite locks it", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		const body = () => container.querySelector(".ProseMirror");
		expect(body()?.getAttribute("aria-label")).toBe("Note body");
		expect(body()?.getAttribute("role")).toBe("textbox");
		expect(body()?.getAttribute("aria-multiline")).toBe("true");
		await openFlow(ref, 1, 3);
		expect(body()?.getAttribute("aria-label")).toBe("Note body");
	});

	test("a rewrite moves the keyboard to the instruction, then to the result, then back to the note", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await select(ref, 1, 3);
		await clickBtn("Rewrite selection");
		await settle();
		const field = container.querySelector(".note-rewrite-field textarea");
		expect(document.activeElement === field).toBe(true);
		await typeInstruction("tighten it");
		await clickBtn("Generate rewrite");
		await until(() => container.querySelector(".note-rewrite-preview") !== null, "the preview");
		await tick(0);
		expect(document.activeElement === container.querySelector(".note-rewrite-preview")).toBe(true);
		await clickBtn("Discard");
		await tick(0);
		expect(document.activeElement?.classList.contains("ProseMirror")).toBe(true);
	});

	test("reload() rebases on the serialized form — still nothing to save", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await act(async () => ref.current?.reload({ ...note, body: "- x\n- y", rev: 7 }));
		await notice();
		await settle();
		expect(patches).toHaveLength(0);
		expect(ref.current?.dirty()).toBe(false);
	});

	test("a save requested mid-flight runs once the in-flight one settles", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1);
		await edit(ref, "v3"); // dirty again while #1 is in flight
		releasePatch();
		await until(() => patches.length >= 2, "the queued save");
		await settle();
		expect(patches.length).toBeGreaterThanOrEqual(2);
		expect(patches[1]!.body.body).toContain("v3");
	});

	test("pagehide flushes the pending save through fetch keepalive", async () => {
		root = createRoot(container);
		// A long save debounce keeps the edit pending until the flush.
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "leaving now");
		await until(() => dirtyReports.includes(true), "the edit to register");
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		await until(() => patches.length === 1, "the pagehide flush");
		await tick(0);
		expect(patches).toHaveLength(1);
		expect(patches[0]!.init.keepalive).toBe(true);
	});

	test("pagehide on a body past the keepalive cap flushes a plain PATCH", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "x".repeat(70_000));
		await until(() => dirtyReports.includes(true), "the edit to register");
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		await until(() => patches.length === 1, "the pagehide flush");
		await tick(0);
		// keepalive would reject a body this size with a TypeError the
		// unload can't surface — the flush sends it plain instead.
		expect(patches).toHaveLength(1);
		expect(patches[0]!.init.keepalive).toBeUndefined();
	});

	test("the cap counts serialized JSON, not markdown — escapes can still push it over", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		// 12k control chars are ~12 KB of markdown but serialize as
		// \uXXXX escapes — ~72 KB over the wire, past the ~64 KiB limit.
		await edit(ref, "\u0001".repeat(12_000));
		await until(() => dirtyReports.includes(true), "the edit to register");
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		await until(() => patches.length === 1, "the pagehide flush");
		await tick(0);
		expect(patches).toHaveLength(1);
		expect(patches[0]!.init.keepalive).toBeUndefined();
	});

	test("an edit flushed by unmount PATCHes without waiting for the listener", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "typed then left");
		// No notice() — the listener hasn't seen the edit yet; the
		// cleanup drain serializes synchronously.
		await act(async () => root!.unmount());
		await tick(DELAY * 5);
		await until(() => patches.length === 1, "the unmount drain save");
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("typed then left");
	});

	test("an edit mid-flight still lands at the new rev after unmount", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1);
		await edit(ref, "v3");
		await act(async () => root!.unmount());
		releasePatch();
		await tick(DELAY * 10);
		await until(() => patches.length === 2, "the drain save");
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.body).toContain("v3");
		// The drain re-saved at the rev PATCH #1 returned (1 + 1).
		const headers = patches[1]!.init.headers as Record<string, string>;
		expect(headers["if-match"]).toBe('"2"');
	});

	test("flushAndWait on a clean buffer resolves true without a PATCH", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await settle();
		const verdict = { ok: null as boolean | null };
		await act(async () => {
			verdict.ok = await ref.current!.flushAndWait();
		});
		expect(verdict.ok).toBe(true);
		expect(patches).toHaveLength(0);
	});

	test("flushAndWait rides the held PATCH, then writes the mid-flight edit at the landed rev", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1);
		const verdict = { ok: null as boolean | null };
		const flush = ref.current!.flushAndWait().then((ok) => {
			verdict.ok = ok;
		});
		await edit(ref, "v3");
		await tick(0);
		expect(verdict.ok).toBeNull();
		releasePatch();
		await act(async () => {
			await flush;
		});
		await settle();
		expect(verdict.ok).toBe(true);
		await until(() => patches.length === 2, "the mid-flight save");
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.body).toContain("v3");
		const headers = patches[1]!.init.headers as Record<string, string>;
		expect(headers["if-match"]).toBe('"2"');
	});

	test("flushAndWait resolves false on a dropped network instead of retry-looping", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		rejectPatchOnce = true;
		await edit(ref, "v2");
		await until(() => dirtyReports.includes(true), "the edit to register");
		const verdict = { ok: null as boolean | null };
		await act(async () => {
			verdict.ok = await ref.current!.flushAndWait();
		});
		expect(verdict.ok).toBe(false);
		await until(() => patches.length === 1, "the failed flush");
		expect(patches).toHaveLength(1);
		expect(ref.current?.dirty()).toBe(true);
	});

	test("flushAndWait rejects on a serializer fault — nothing swallowed, buffer intact", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "v2");
		await until(() => dirtyReports.includes(true), "the edit to register");
		const ed = ref.current!.editor()!;
		const origAction = ed.action.bind(ed);
		let armed = true;
		(ed as { action: unknown }).action = (ctx: (c: unknown) => unknown) => {
			if (armed) {
				armed = false;
				throw new Error("injected serializer failure");
			}
			return origAction(ctx);
		};
		await act(async () => {
			await expect(ref.current!.flushAndWait()).rejects.toThrow("injected serializer failure");
		});
		expect(patches).toHaveLength(0);
		expect(ed.action(getMarkdown())).toContain("v2");
		const verdict = { ok: null as boolean | null };
		await act(async () => {
			verdict.ok = await ref.current!.flushAndWait();
		});
		expect(verdict.ok).toBe(true);
		await until(() => patches.length === 1, "the second flush");
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("v2");
	});

	test("flushAndWait resolves false under a conflict and never PATCHes past the bar", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		conflictOnce = theirs();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the conflicting save");
		await until(() => conflicts.length === 1, "the conflict");
		await settle();
		expect(patches).toHaveLength(1);
		const verdict = { ok: null as boolean | null };
		await act(async () => {
			verdict.ok = await ref.current!.flushAndWait();
		});
		expect(verdict.ok).toBe(false);
		expect(patches).toHaveLength(1);
	});

	test("flushAndWait outlives unmount only as a false verdict — no post-unmount writes", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1);
		const verdict = { ok: null as boolean | null };
		const flush = ref.current!.flushAndWait().then((ok) => {
			verdict.ok = ok;
		});
		await act(async () => root!.unmount());
		root = null;
		releasePatch();
		await act(async () => {
			await flush;
		});
		expect(verdict.ok).toBe(false);
	});

	test("a conflict blocks automatic saves and flush until resolve", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		conflictOnce = theirs();
		await edit(ref, "mine one");
		await until(() => patches.length === 1, "the conflicting save");
		await until(() => conflicts.length === 1, "the conflict");
		await settle();
		expect(patches).toHaveLength(1);
		expect(conflicts).toHaveLength(1);
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		await edit(ref, "mine two");
		await notice();
		await act(async () => ref.current?.flush());
		await settle();
		expect(patches).toHaveLength(1);
		expect(ref.current?.dirty()).toBe(true);
		await act(async () => ref.current?.resolve("mine", conflicts[0]!));
		await settle();
		await until(() => patches.length === 2, "the forced save");
		expect(patches).toHaveLength(2);
		const forced = patches[1]!;
		expect(forced.body.body).toContain("mine two");
		expect((forced.init.headers as Record<string, string>)["if-match"]).toBe('"5"');
		await until(() => container.querySelector(".note-save-status")?.textContent === "Saved", "the saved status");
		expect(savedNotes).toHaveLength(1);
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Saved");
	});

	test("resolve 'mine' writes title and body at the conflicting rev", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		// A title conflict with an untouched body — the forced write
		// must not short-circuit as "already saved".
		const other = theirs();
		await act(async () => ref.current?.conflict(other));
		expect(conflicts).toHaveLength(1);
		await act(async () => ref.current?.resolve("mine", other, "My Title"));
		await settle();
		await until(() => patches.length === 1, "the forced save");
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.title).toBe("My Title");
		// The body went out too — serialized (`-` normalizes to `*`),
		// even though it equals the baseline.
		expect(patches[0]!.body.body).toBe("* a\n* b\n");
	});

	test("a Keep mine save that fails is retried with your title, not the body alone", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "mine body");
		const other = theirs();
		await act(async () => ref.current?.conflict(other));
		failPatchOnce = { status: 503, body: { error: "down" } };
		await act(async () => ref.current?.resolve("mine", other, "My Title"));
		await until(() => patches.length === 2, "the retried save");
		await settle();
		expect(patches[1]!.body.title).toBe("My Title");
		expect(patches[1]!.body.body).toBe("mine body\n");
	});

	test("a Keep mine save that fails on an unedited body is still retried, and your body stays", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		const other = theirs();
		await act(async () => ref.current?.conflict(other));
		rejectPatchOnce = true;
		await act(async () => ref.current?.resolve("mine", other, "My Title"));
		expect(ref.current?.dirty()).toBe(true);
		await until(() => patches.length === 2, "the retried save");
		await settle();
		expect(patches[1]!.body.title).toBe("My Title");
		expect(patches[1]!.body.body).toBe("* a\n* b\n");
		expect(ref.current?.dirty()).toBe(false);
		await tick(DELAY * 6);
		expect(patches).toHaveLength(2);
	});

	test("Load theirs after a failed Keep mine drops the pending forced save", async () => {
		root = createRoot(container);
		const ref = await mount("- a\n- b", 200);
		await until(() => ref.current?.editor() !== null, "the editor");
		const other = theirs();
		await act(async () => ref.current?.conflict(other));
		rejectPatchOnce = true;
		await act(async () => ref.current?.resolve("mine", other, "My Title"));
		await act(async () => ref.current?.resolve("theirs", other));
		expect(ref.current?.dirty()).toBe(false);
		await tick(500);
		expect(patches).toHaveLength(1);
	});

	test("Load theirs unblocks saving: the next edit goes out", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		const other = theirs();
		await act(async () => ref.current?.conflict(other));
		await act(async () => ref.current?.resolve("theirs", other));
		await edit(ref, "after theirs");
		await until(() => patches.length === 1, "the save after loading theirs");
		expect(patches[0]!.body.body).toBe("after theirs\n");
	});

	test("discarding drops the recovery draft, so the text does not come back on the next visit", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 5_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "thrown away");
		await notice();
		expect(storedDraft()?.body).toBe("thrown away\n");
		await act(async () => ref.current?.discard());
		expect(storedDraft()).toBeNull();
	});

	test("a closed editor whose last save cannot get through stops after one try", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 5_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "last words");
		rejectPatchOnce = true;
		await act(async () => root!.unmount());
		root = null;
		await settle();
		expect(patches).toHaveLength(1);
		expect(storedDraft()?.body).toBe("last words\n");
	});

	test("adoptRev refuses a moved server body while dirty, adopts while clean", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		// Dirty: an agent write between our ack and this response must
		// conflict, not silently rev-match an overwrite.
		await edit(ref, "local edits");
		await act(async () => ref.current?.adoptRev(theirs({ body: "agent wrote", rev: 4 })));
		expect(conflicts).toHaveLength(1);
		expect(ref.current?.dirty()).toBe(true);
		conflicts.length = 0;
		await act(async () => ref.current?.reload(note));
		await act(async () => ref.current?.adoptRev(theirs({ body: "agent wrote", rev: 4 })));
		expect(conflicts).toHaveLength(0);
		expect(ref.current?.dirty()).toBe(false);
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("agent wrote");
	});

	test("adoptRev never moves the rev or the token backwards", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		// Same body, higher rev — advances.
		await act(async () => ref.current?.adoptRev({ ...note, rev: 9, stateRev: 9 }));
		// Same body, older rev and token — dropped at the gate.
		await act(async () => ref.current?.adoptRev({ ...note, rev: 2, stateRev: 2 }));
		await edit(ref, "x");
		await act(async () => ref.current?.flush());
		await settle();
		await until(() => patches.length === 1, "the flushed save");
		expect(patches).toHaveLength(1);
		expect((patches[0]!.init.headers as Record<string, string>)["if-match"]).toBe('"9"');
	});

	test("a stale different-body response leaves doc and rev untouched", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "local v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // saved → rev 2, body "local v2"
		// A delayed flag response from before the save carries the old
		// rev AND the old body — neither may move.
		await act(async () =>
			ref.current?.adoptRev({ ...note, rev: 1, body: "stale", updatedAt: "z" }),
		);
		expect(ref.current?.dirty()).toBe(false);
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("local v2");
		await edit(ref, "v3");
		await until(() => patches.length === 2, "the second save");
		await settle();
		expect(patches).toHaveLength(2);
		// The write rev never rolled back — If-Match is still the ack'd 2.
		const headers = patches[1]!.init.headers as Record<string, string>;
		expect(headers["if-match"]).toBe('"2"');
		expect(patches[1]!.body.body).toContain("v3");
	});

	test("a debounce armed mid-flight dies with the in-flight 409", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // PATCH #1 held
		await edit(ref, "v3"); // arms the debounce timer
		await notice();
		conflictOnce = theirs();
		releasePatch();
		await until(() => container.querySelector(".note-save-status")?.textContent === "Conflict", "the conflict");
		await tick(DELAY * 4); // the armed timer fires into the 409 block
		expect(patches).toHaveLength(1);
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		// Undo back to the baseline — still Conflict, not Saved.
		const reports = dirtyReports.length;
		await edit(ref, note.body);
		await until(() => dirtyReports.length > reports, "the revert to register");
		await notice();
		expect(ref.current?.dirty()).toBe(false);
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
	});

	test("a delayed success can't clear a newer observed conflict", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // PATCH #1 held — will return rev 2
		// Focus refresh observed an agent's rev 3 before the ack landed.
		await act(async () => ref.current?.conflict(theirs({ rev: 3 })));
		releasePatch();
		await until(() => savedNotes.length === 1, "the delayed ack");
		await tick(DELAY * 4);
		// The write landed (ack delivered) but the block stands.
		expect(savedNotes).toHaveLength(1);
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		const reports = dirtyReports.length;
		await edit(ref, "v3");
		await until(() => dirtyReports.length > reports, "the edit to register");
		await notice();
		await settle();
		expect(patches).toHaveLength(1); // no followup overwrite
	});

	test("a delayed ack can't clear a same-rev flag conflict — only the token sees it", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // held — answers rev/stateRev 2
		// A remote ARCHIVE observed mid-flight: same content rev, so a
		// rev-guard would call the ack newer; the token knows better.
		await act(async () => ref.current?.conflict({ ...note, archivedAt: "z", stateRev: 5 }));
		releasePatch();
		await until(() => savedNotes.length === 1, "the delayed ack");
		await tick(DELAY * 4);
		expect(savedNotes).toHaveLength(1); // the write landed — ack still reported
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		const reports = dirtyReports.length;
		await edit(ref, "v3");
		await until(() => dirtyReports.length > reports, "the edit to register");
		await notice();
		await settle();
		expect(patches).toHaveLength(1); // nothing automatic under the bar
	});

	test("an ack older than an observed remote keeps the remote's title ack", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		let verdict!: Promise<boolean>;
		await act(async () => {
			verdict = ref.current!.saveTitle("Mine");
		});
		await settle();
		await until(() => patches.length === 1, "the title save");
		expect(patches).toHaveLength(1);
		// A newer remote observed mid-flight — its title is the last
		// acknowledged one, not the delayed echo the write carries.
		await act(async () => ref.current?.adoptRev({ ...note, title: "Remote", stateRev: 7 }));
		releasePatch();
		await act(async () => expect(await verdict).toBe(false));
		expect(conflicts).toHaveLength(0); // same body — no bar, just stale
	});

	test("a title save queues behind an in-flight body PATCH and lands on its rev", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the body save");
		await settle();
		expect(patches).toHaveLength(1); // body PATCH held — answers rev 2
		const verdict = ref.current!.saveTitle("New Title");
		await tick(0);
		expect(patches).toHaveLength(1); // queued — not sent on the stale rev
		releasePatch();
		await act(async () => expect(await verdict).toBe(true));
		await settle();
		await until(() => patches.length === 2, "the queued title");
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.title).toBe("New Title");
		expect(patches[1]!.body.body).toContain("v2");
		// The queued write guards the landed rev, not the captured one.
		expect((patches[1]!.init.headers as Record<string, string>)["if-match"]).toBe('"2"');
	});

	test("a body re-arm behind a queued title merges — the drain sends both", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the body save");
		await settle();
		expect(patches).toHaveLength(1); // body PATCH held
		const verdict = ref.current!.saveTitle("New Title"); // queues {title}
		await tick(0);
		await edit(ref, "v3"); // body intent re-arms while the write hangs
		releasePatch();
		await act(async () => expect(await verdict).toBe(true));
		await settle();
		// One drain, not two writes — a re-arm can't drop the queued title.
		await until(() => patches.length === 2, "the merged save");
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.title).toBe("New Title");
		expect(patches[1]!.body.body).toContain("v3");
	});

	test("a title queued behind a held body PATCH drains on unmount instead of dying", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the body save");
		await settle();
		expect(patches).toHaveLength(1); // body PATCH held
		const verdict = ref.current!.saveTitle("New Title"); // queues {title}
		await tick(0);
		await act(async () => root!.unmount());
		root = null;
		releasePatch();
		await tick(DELAY * 10);
		// The cleanup drain consumed the queued write: the title lands
		// on the rev the held PATCH returned, even though the body it
		// rides with was already clean.
		await until(() => patches.length === 2, "the unmount drain");
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.title).toBe("New Title");
		expect((patches[1]!.init.headers as Record<string, string>)["if-match"]).toBe('"2"');
		expect(stored.title).toBe("New Title");
		// The awaiting verdict can't be claimed past unmount — false,
		// though the write landed.
		await act(async () => expect(await verdict).toBe(false));
	});

	test("a permanent refusal stops the loop with a visible error", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		failPatchOnce = { status: 422, body: { error: "note is archived" } };
		await edit(ref, "v2");
		await until(() => container.querySelector(".note-save-status")?.textContent === "Save failed: note is archived", "the save error");
		await settle();
		expect(patches).toHaveLength(1);
		expect(container.querySelector(".note-save-status")!.textContent).toBe(
			"Save failed: note is archived",
		);
		await tick(DELAY * 6); // exactly one attempt — no retry storm
		expect(patches).toHaveLength(1);
	});

	test("a save whose answer was lost settles as saved, and later edits save", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		checkRev = true;
		loseAnswers = 1;
		await edit(ref, "v2");
		await until(() => container.querySelector(".note-save-status")?.textContent === "Saved" && patches.length > 1, "the saved status");
		expect(conflicts).toEqual([]);
		expect(stored).toMatchObject({ rev: 2, body: "v2\n" });
		expect(savedNotes.at(-1)?.rev).toBe(2);
		expect(storedDraft()).toBeNull();
		await edit(ref, "v3");
		await until(() => stored.body === "v3\n", "the later save");
		await settle();
		expect(conflicts).toEqual([]);
		expect(stored.rev).toBe(3);
	});

	test("words typed after a lost answer are saved over it", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 600);
		await until(() => ref.current?.editor() !== null, "the editor");
		checkRev = true;
		loseAnswers = 1;
		await edit(ref, "v2");
		await until(() => container.querySelector(".note-save-status")?.textContent === "Offline — retrying", "the offline status");
		await edit(ref, "v2 and more");
		await until(() => stored.body === "v2 and more\n", "the retried save");
		await settle();
		expect(conflicts).toEqual([]);
		expect(stored.rev).toBe(3);
		expect(container.querySelector(".note-save-status")?.textContent).toBe("Saved");
	});

	test("a title sent with a lost answer is acknowledged", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		checkRev = true;
		loseAnswers = 1;
		await act(async () => void (await ref.current?.saveTitle("new name")));
		await act(async () => expect(await ref.current?.saveTitle("new name")).toBe(true));
		expect(conflicts).toEqual([]);
		expect(stored).toMatchObject({ rev: 2, title: "new name" });
	});

	test("a rename after a lost body save reaches the server without a conflict", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 600);
		await until(() => ref.current?.editor() !== null, "the editor");
		checkRev = true;
		loseAnswers = 1;
		await edit(ref, "v2");
		await until(() => container.querySelector(".note-save-status")?.textContent === "Offline — retrying", "the offline status");
		await act(async () => expect(await ref.current?.saveTitle("new name")).toBe(true));
		expect(conflicts).toEqual([]);
		expect(stored).toMatchObject({ rev: 3, title: "new name", body: "v2\n" });
	});

	test("another device's text after a lost answer still raises the conflict", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 600);
		await until(() => ref.current?.editor() !== null, "the editor");
		checkRev = true;
		loseAnswers = 1;
		await edit(ref, "v2");
		await until(() => container.querySelector(".note-save-status")?.textContent === "Offline — retrying", "the offline status");
		stored = { ...stored, rev: 3, stateRev: 3, body: "theirs" };
		await until(() => conflicts.length > 0, "the conflict");
		await settle();
		expect(conflicts.at(-1)?.body).toBe("theirs");
		expect(stored.body).toBe("theirs");
	});

	test("a network failure retries on the debounce", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		rejectPatchOnce = true;
		await edit(ref, "v2");
		await until(() => patches.length === 2, "the retried save");
		await settle();
		// The TypeError took the offline path — settle rescheduled and
		// the retry landed inside the debounce window.
		expect(patches).toHaveLength(2);
		await until(() => container.querySelector(".note-save-status")?.textContent === "Saved", "the saved status");
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Saved");
	});
});

// The leave guard's confirmed "Discard": the disclaimed serialization
// must not reach the wire — not via the armed debounce, not a queued
// trailing save, not the unmount drain. A PATCH already in flight
// still lands; an edit after a discard whose navigation never
// committed is an ordinary dirty buffer again.
describe("NoteEditor discard", () => {
	test("a disclaimed buffer never reaches the wire — debounce, flush, drain", async () => {
		root = createRoot(container);
		// A long debounce keeps the edit pending until the drain.
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "typed then discarded");
		await act(async () => ref.current?.discard());
		expect(ref.current?.dirty()).toBe(false);
		// An explicit flush passes the disclaimed text by too.
		await act(async () => ref.current?.flush());
		await act(async () => root!.unmount());
		await tick(DELAY * 5);
		expect(patches).toHaveLength(0);
	});

	test("a queued trailing save is dropped; the in-flight PATCH still lands", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // PATCH #1 held
		// A second edit while #1 is held queues a trailing save.
		await edit(ref, "v3");
		await notice();
		await tick(DELAY * 2);
		await act(async () => ref.current?.discard());
		await act(async () => root!.unmount());
		releasePatch();
		await tick(DELAY * 10);
		// Only the write already on the wire persists — neither the
		// queued trailing save nor a drain re-write of v3 follows it.
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("v2");
	});

	test("edits after a discard whose navigation never committed save normally", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // PATCH #1 held — lands anyway
		// The guard's answer didn't unmount the editor (a chat mint can
		// fail after confirm) — the next edit must not find a muted
		// save loop.
		await act(async () => ref.current?.discard());
		await edit(ref, "v3");
		releasePatch();
		await until(() => patches.length === 2, "the save after discard");
		await settle();
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.body).toContain("v3");
	});

	test("a discard on a clean buffer doesn't mute the drain for later edits", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await act(async () => ref.current?.discard());
		await edit(ref, "typed after a clean discard");
		await act(async () => root!.unmount());
		await tick(DELAY * 5);
		await until(() => patches.length === 1, "the unmount drain");
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("typed after a clean discard");
	});

	test("a later edit revokes the discard exemption even if the discarded text returns", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "discarded");
		await act(async () => ref.current?.discard());
		await edit(ref, "new edit");
		await act(async () => ref.current?.flush());
		await until(() => patches.length === 1, "the save of the new edit");
		await settle();
		expect(patches).toHaveLength(1);
		await edit(ref, "discarded");
		await act(async () => ref.current?.flush());
		await until(() => patches.length === 2, "the save of the returned text");
		await settle();
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.body).toContain("discarded");
	});

	test("canceling a blocked rewrite does not re-dirty a discarded buffer", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta", 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "alpha beta gamma");
		await until(() => dirtyReports.includes(true), "the edit to register");
		failPatchOnce = { status: 503, body: { error: "offline" } };
		await select(ref, 1, 6);
		await clickBtn("Rewrite selection");
		await settle();
		await until(() => patches.length === 1, "the preflush save");
		expect(patches).toHaveLength(1);
		expect(container.querySelector(".note-rewrite")).not.toBeNull();
		await act(async () => ref.current?.discard());
		dirtyReports.length = 0;
		await clickBtn("Discard");
		expect(container.querySelector(".note-rewrite")).toBeNull();
		expect(dirtyReports).not.toContain(true);
		expect(ref.current?.dirty()).toBe(false);
		await act(async () => root!.unmount());
		await tick(DELAY * 5);
		expect(patches).toHaveLength(1);
	});
});

// Generation is preview-only until Apply, whose PATCH rides the same
// If-Match guard with source "rewrite". Positions below are doc
// positions — paragraph text starts at 1.
describe("NoteEditor selection rewrite", () => {
	test("a real TextSelection enables the toolbar and captures the range", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		expect(toolbarBtn()!.disabled).toBe(true);
		await select(ref, 7, 11); // "beta"
		expect(toolbarBtn()!.disabled).toBe(false);
		await clickBtn("Rewrite selection");
		await settle();
		expect(panelText(".note-rewrite-sel")).toBe("beta\n");
		expect(busies).toEqual([true]);
		let editable: boolean | undefined;
		await act(async () => {
			ref.current?.editor()?.action((ctx) => {
				const view = ctx.get(editorViewCtx);
				editable = view.props.editable?.(view.state);
			});
		});
		expect(editable).toBe(false);
		await clickBtn("Cancel");
		await settle();
		expect(busies).toEqual([true, false]);
		await act(async () => {
			ref.current?.editor()?.action((ctx) => {
				const view = ctx.get(editorViewCtx);
				editable = view.props.editable?.(view.state);
			});
		});
		expect(editable).toBe(true);
	});

	test("the captured markdown keeps emphasis and inline code", async () => {
		root = createRoot(container);
		const ref = await mount("pre *em* and `cd` post");
		await until(() => ref.current?.editor() !== null, "the editor");
		// Parsed text: "pre em and cd post" — em at 5..7, cd at 12..14.
		await openFlow(ref, 5, 7);
		expect(panelText(".note-rewrite-sel")).toBe("*em*\n");
		await clickBtn("Cancel");
		await settle();
		await openFlow(ref, 12, 14);
		expect(panelText(".note-rewrite-sel")).toBe("`cd`\n");
	});

	test("a pending edit lands before the generation leaves", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		// Dirty, pre-listener — the flow flushes synchronously.
		await edit(ref, "alpha beta gamma — draft");
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		expect(ops).toEqual(["patch", "rewrite"]);
		expect(patches[0]!.body.body).toContain("draft");
		expect((patches[0]!.init.headers as Record<string, string>)["if-match"]).toBe('"1"');
		expect(rewrites[0]!.body).toEqual({ selection: "beta\n", instruction: "tighten it" });
	});

	test("preview then discard writes nothing and leaves the doc alone", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		rewriteText = "delta";
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		expect(panelText(".note-rewrite-preview")).toBe("delta");
		await clickBtn("Discard");
		await settle();
		expect(container.querySelector(".note-rewrite")).toBeNull();
		expect(patches).toHaveLength(0); // clean doc — no preflush either
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("beta");
		expect(busies).toEqual([true, false]);
	});

	test("apply rewrites only the selected span as source 'rewrite'", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		rewriteText = "delta";
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		await clickBtn("Apply rewrite");
		await settle();
		await until(() => patches.length === 1, "the apply save");
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.source).toBe("rewrite");
		expect((patches[0]!.init.headers as Record<string, string>)["if-match"]).toBe('"1"');
		expect(patches[0]!.body.body).toBe("alpha delta gamma\n");
		await until(() => savedNotes.length === 1, "the apply ack");
		await notice();
		await settle();
		expect(ref.current?.editor()?.action(getMarkdown())).toBe("alpha delta gamma\n");
		expect(savedNotes).toHaveLength(1);
		expect(savedNotes[0]!.body).toBe("alpha delta gamma\n");
		// The reload after apply normalized nothing new — no followup
		// 'app' PATCH.
		expect(patches).toHaveLength(1);
		expect(busies).toEqual([true, false]);
	});

	test("the live doc stays put until the held apply PATCH lands", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		rewriteText = "delta";
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		holdPatch();
		await clickBtn("Apply rewrite");
		await settle();
		expect(patches).toHaveLength(1); // sent, held — not applied yet
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("beta");
		releasePatch();
		await settle();
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("delta");
	});

	test("a generation refusal surfaces inline and the flow can retry", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		failRewriteOnce = { status: 429, body: { error: "rate limited" } };
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		expect(panelText(".note-rewrite-error")).toContain("Couldn't generate");
		expect(container.querySelector(".note-rewrite")).not.toBeNull();
		expect(patches).toHaveLength(0);
		await clickBtn("Generate rewrite");
		await settle();
		expect(rewrites).toHaveLength(2);
		expect(panelText(".note-rewrite-preview")).toBe("**rewritten**");
	});

	test("an apply conflict keeps the preview and the local doc", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		conflictOnce = theirs();
		await clickBtn("Apply rewrite");
		await settle();
		expect(conflicts).toHaveLength(1);
		expect(panelText(".note-rewrite-error")).toContain("newer version");
		expect(panelText(".note-rewrite-preview")).toBe("**rewritten**");
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("beta");
	});

	test("a rewrite whose answer was lost can be applied again without a conflict", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		checkRev = true;
		loseAnswers = 1;
		await clickBtn("Apply rewrite");
		await settle();
		expect(panelText(".note-rewrite-error")).toContain("Couldn't save");
		await clickBtn("Apply rewrite");
		await settle();
		expect(conflicts).toEqual([]);
		expect(stored.rev).toBe(2);
		expect(container.querySelector(".note-rewrite")).toBeNull();
		expect(ref.current?.editor()?.action(getMarkdown())).toBe(stored.body);
	});

	test("cancel aborts the request and ignores the late output", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await openFlow(ref, 7, 11);
		holdRewrite();
		await clickBtn("Generate rewrite");
		await settle();
		expect(rewrites).toHaveLength(1);
		await clickBtn("Cancel");
		expect(rewrites[0]!.signal?.aborted).toBe(true);
		expect(container.querySelector(".note-rewrite")).toBeNull();
		// The response lands after the cancel — dropped, nothing applies.
		releaseRewrite();
		await settle();
		expect(patches).toHaveLength(0);
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("beta");
	});

	test("a doc change after capture refuses the apply", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		// A programmatic edit (the lock gates input, not dispatch) —
		// the recorded offsets no longer describe this doc.
		await edit(ref, "something else entirely");
		await clickBtn("Apply rewrite");
		await settle();
		expect(panelText(".note-rewrite-error")).toContain("changed since this rewrite");
		expect(patches).toHaveLength(0);
	});

	test("a canceled preflush's late continuation can't touch a newer flow", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "alpha beta gamma — draft"); // dirty, pre-listener
		holdPatch();
		await select(ref, 7, 11); // "beta"
		await clickBtn("Rewrite selection");
		await settle();
		expect(patches).toHaveLength(1); // the flow-1 preflush PATCH, held
		// Cancel flow #1, open flow #2 on a different span — its
		// preflush waits on the same held write.
		await clickBtn("Cancel");
		await select(ref, 12, 17); // "gamma"
		await clickBtn("Rewrite selection");
		await tick(DELAY);
		releasePatch();
		await settle();
		// Flow #1's continuation was superseded — only flow #2's panel
		// survived, and it reached the instruction phase.
		expect(panelText(".note-rewrite-sel")).toBe("gamma\n");
		expect(
			container.querySelector<HTMLTextAreaElement>(".note-rewrite-field textarea")!.disabled,
		).toBe(false);
		expect(busies).toEqual([true, false, true]);
		expect(patches).toHaveLength(1); // the landed preflush — no extra writes
	});

	test("unmount during a held preflush fires no stale callbacks", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await edit(ref, "alpha beta gamma — draft");
		holdPatch();
		await select(ref, 7, 11);
		await clickBtn("Rewrite selection");
		await settle();
		expect(patches).toHaveLength(1); // preflush PATCH held
		await act(async () => root!.unmount());
		releasePatch();
		await tick(DELAY * 10);
		// The busy release at unmount was the last page callback — the
		// late preflush continuation touched nothing.
		expect(busies).toEqual([true, false]);
		expect(applyings).toHaveLength(0);
		expect(savedNotes).toHaveLength(0);
		expect(conflicts).toHaveLength(0);
		expect(patches).toHaveLength(1);
	});

	test("a held apply can't adopt over a newer observed conflict", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		rewriteText = "delta";
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		holdPatch();
		await clickBtn("Apply rewrite");
		await settle();
		expect(patches).toHaveLength(1); // apply PATCH held — will return rev 2
		// Focus refresh observed an agent's rev 3 before the ack landed.
		await act(async () => ref.current?.conflict(theirs({ rev: 3 })));
		releasePatch();
		await settle();
		// The ack is reported (the page's forward guard drops the
		// stale rev) but the doc and the standing conflict stay.
		expect(savedNotes).toHaveLength(1);
		expect(conflicts).toHaveLength(1);
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("beta");
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		expect(container.querySelector(".note-rewrite")).toBeNull();
		expect(applyings).toEqual([true, false]);
		await edit(ref, "v3");
		await notice();
		await settle();
		expect(patches).toHaveLength(1); // no app followup PATCH
	});

	test("a held apply keeps a moved doc behind the conflict bar", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		rewriteText = "delta";
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		holdPatch();
		await clickBtn("Apply rewrite");
		await settle();
		// A programmatic dispatch while the apply was held — the
		// buffer is unsaved work, not something to reload over.
		await edit(ref, "operator typed over");
		releasePatch();
		await settle();
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("operator typed over");
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]!.body).toContain("delta"); // the landed write is the truth
		expect(savedNotes).toHaveLength(1);
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		expect(container.querySelector(".note-rewrite")).toBeNull();
		await settle();
		expect(patches).toHaveLength(1); // blocked — no app write racing it
	});

	test("Load theirs during a preview ends the flow and unlocks", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		conflictOnce = theirs();
		await clickBtn("Apply rewrite");
		await settle();
		expect(conflicts).toHaveLength(1);
		expect(panelText(".note-rewrite-preview")).toBe("**rewritten**");
		// The explicit resolution ends the flow BEFORE the reload.
		await act(async () => ref.current?.resolve("theirs", conflicts[0]!));
		await settle();
		expect(container.querySelector(".note-rewrite")).toBeNull();
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("theirs body");
		expect(busies[busies.length - 1]).toBe(false);
		let editable: boolean | undefined;
		await act(async () => {
			ref.current?.editor()?.action((ctx) => {
				const view = ctx.get(editorViewCtx);
				editable = view.props.editable?.(view.state);
			});
		});
		expect(editable).toBe(true);
	});

	test("Keep mine after an apply 409 writes the buffer, not the preview", async () => {
		root = createRoot(container);
		const ref = await mount("alpha beta gamma");
		await until(() => ref.current?.editor() !== null, "the editor");
		await openFlow(ref, 7, 11);
		await clickBtn("Generate rewrite");
		await settle();
		conflictOnce = theirs();
		await clickBtn("Apply rewrite");
		await settle();
		expect(conflicts).toHaveLength(1);
		// Keep mine ends the flow, then force-writes the LOCAL doc at
		// theirs.rev — the proposal never entered the live doc.
		await act(async () => ref.current?.resolve("mine", conflicts[0]!));
		await settle();
		expect(container.querySelector(".note-rewrite")).toBeNull();
		expect(patches).toHaveLength(2);
		const forced = patches[1]!;
		expect((forced.init.headers as Record<string, string>)["if-match"]).toBe('"5"');
		expect(forced.body.body).toContain("beta");
		expect(forced.body.body).not.toContain("rewritten");
		expect(savedNotes).toHaveLength(1);
	});
});

// A synchronous plugin capture persists every doc change to
// same-origin storage, so a typed-then-gone body survives the
// listener window. The record's base decides the revisit: same base →
// guarded autosave, stale base → restore behind the conflict bar;
// while a conflict stands captures keep the ORIGINAL base — a revisit
// can never silently rebase stale local text over the newer remote.
describe("NoteEditor durable draft", () => {
	test("pristine mount writes no draft and no autosave — normalization is not an edit", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await notice();
		await settle();
		expect(patches).toHaveLength(0);
		expect(storedDraft()).toBeNull();
	});

	test("a >80KiB edit pagehidden before the listener fires is stored whole — keepalive omitted, recover and land", async () => {
		root = createRoot(container);
		const ref = await mount(note.body, 60_000);
		await until(() => ref.current?.editor() !== null, "the editor");
		const big = "x".repeat(90 * 1024);
		holdPatch(); // the pagehide PATCH is held — the draft is the net
		await edit(ref, big);
		// No notice() — the listener hasn't seen the edit; the plugin
		// captured it synchronously.
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		await tick(0);
		const d = storedDraft();
		expect(d?.body).toContain(big);
		expect(d?.baseRev).toBe(note.rev);
		expect(d?.baseBody).toBe(note.body);
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain(big);
		expect(patches[0]!.init.keepalive).not.toBe(true);
		// Unmount with the flight still held — the draft stands.
		await act(async () => root!.unmount());
		expect(storedDraft()?.body).toContain(big);
		// Remount on the same storage: the draft restores and the
		// guarded autosave lands, retiring the record.
		root = createRoot(container);
		const ref2 = await mount(note.body, DELAY);
		await until(() => patches.length >= 2, "the restored draft save");
		await until(() => storedDraft() === null, "the restored draft to retire");
		await settle();
		expect(patches.length).toBeGreaterThanOrEqual(2);
		expect(patches[patches.length - 1]!.body.body).toContain(big);
		expect(ref2.current?.editor()?.action(getMarkdown())).toContain(big);
		expect(storedDraft()).toBeNull();
	});

	test("a draft whose body already landed retires without autosaving", async () => {
		seedDraft({ body: note.body });
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await settle();
		expect(patches).toHaveLength(0);
		expect(storedDraft()).toBeNull();
		expect(ref.current?.dirty()).toBe(false);
	});

	test("a stale-base draft restores behind the conflict bar; keep-mine writes at the current rev", async () => {
		seedDraft({ body: "mine local" });
		root = createRoot(container);
		const ref = await mount("server moved", DELAY, { rev: 2, stateRev: 2, body: "server moved" });
		await until(() => ref.current?.editor() !== null, "the editor");
		await settle();
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]!.rev).toBe(2);
		expect(conflicts[0]!.body).toBe("server moved");
		expect(patches).toHaveLength(0); // no silent rebase, no write
		expect(container.querySelector(".note-save-status")!.textContent).toBe("Conflict");
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("mine local");
		await act(async () => ref.current?.resolve("mine", conflicts[0]!));
		await settle();
		expect(patches).toHaveLength(1);
		expect((patches[0]!.init.headers as Record<string, string>)["if-match"]).toBe('"2"');
		expect(patches[0]!.body.body).toContain("mine local");
		expect(storedDraft()).toBeNull();
	});

	test("a stale-base draft resolving theirs clears only the local record", async () => {
		seedDraft({ body: "mine local" });
		root = createRoot(container);
		const ref = await mount("server moved", DELAY, { rev: 2, stateRev: 2, body: "server moved" });
		await until(() => ref.current?.editor() !== null, "the editor");
		expect(conflicts).toHaveLength(1);
		await act(async () => ref.current?.resolve("theirs", conflicts[0]!));
		await settle();
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("server moved");
		expect(storedDraft()).toBeNull();
	});

	test("an edit mid-flight leaves the newer snapshot after the old ack; the next ack clears exactly it", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // held — ack pending
		await edit(ref, "v3");
		releasePatch();
		// Flush the old ack — but not the +DELAY save it re-arms — so
		// the draft still shows the newer body rebased onto the ack's rev.
		await tick(0);
		const d = storedDraft();
		expect(d?.body).toContain("v3");
		expect(d?.baseRev).toBe(2);
		await until(() => patches.length === 2, "the second save");
		await until(() => storedDraft() === null, "the draft to clear");
		await settle();
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.body).toContain("v3");
		expect((patches[1]!.init.headers as Record<string, string>)["if-match"]).toBe('"2"');
		expect(storedDraft()).toBeNull();
	});

	test("a storage denial shows a persistent alert and emits a diagnostic — the network save still lands", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		const errors: string[] = [];
		win.addEventListener("error", (e) => errors.push((e as unknown as ErrorEvent).message));
		const original = globalThis.localStorage as Storage;
		Reflect.set(globalThis, "localStorage", {
			getItem: original.getItem.bind(original),
			setItem: () => {
				throw new DOMException("quota exceeded", "QuotaExceededError");
			},
			removeItem: original.removeItem.bind(original),
		});
		try {
			await edit(ref, "v2");
			await tick(0);
			expect(container.querySelector('[role="alert"]')?.textContent).toContain(
				"Local draft could not be preserved",
			);
			expect(errors.some((m) => m.includes("draft"))).toBe(true);
			await until(() => patches.length === 1, "the save");
			await until(() => container.querySelector(".note-save-status")?.textContent === "Saved", "the saved status");
			await settle();
			expect(patches).toHaveLength(1); // the save itself still landed
			expect(container.querySelector(".note-save-status")!.textContent).toBe("Saved");
		} finally {
			Reflect.set(globalThis, "localStorage", original);
		}
		// Storage healthy again — the next successful capture retires
		// the alert.
		await edit(ref, "v3");
		await tick(0);
		expect(container.querySelector('[role="alert"]')).toBeNull();
	});

	test("a conflicted draft keeps its ORIGINAL base across edits and remounts — never a silent rebase", async () => {
		seedDraft({ baseRev: 1, baseBody: note.body, body: "local WIP" });
		root = createRoot(container);
		const ref = await mount("server moved", DELAY, { rev: 2, stateRev: 2, body: "server moved" });
		await until(() => ref.current?.editor() !== null, "the editor");
		await settle();
		expect(conflicts).toHaveLength(1);
		expect(patches).toHaveLength(0);
		// A further local edit while the conflict stands must keep the
		// draft's ORIGINAL base — rebasing onto rev 2 would make a
		// revisit think the server never moved.
		await edit(ref, "more local work");
		await tick(0);
		expect(storedDraft()?.body).toContain("more local work");
		expect(storedDraft()?.baseRev).toBe(1);
		expect(storedDraft()?.baseBody).toBe(note.body);
		await act(async () => root!.unmount());
		expect(storedDraft()?.baseRev).toBe(1);
		// Remount against the same moved server: still conflicted,
		// still no write — only explicit resolution unlocks.
		root = createRoot(container);
		const ref2 = await mount("server moved", DELAY, { rev: 2, stateRev: 2, body: "server moved" });
		await until(() => conflicts.length === 2, "the remount conflict");
		await settle();
		expect(conflicts).toHaveLength(2);
		expect(patches).toHaveLength(0);
		expect(storedDraft()?.baseRev).toBe(1);
		expect(storedDraft()?.baseBody).toBe(note.body);
		expect(ref2.current?.editor()?.action(getMarkdown())).toContain("more local work");
	});

	test("an old ack under a newer conflict keeps the local side recoverable — revisit restores it", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // v2 PATCH held
		// The remote moved to rev3 while the PATCH hung — the bar stands.
		await act(async () => ref.current?.conflict(theirs({ rev: 3, body: "remote three" })));
		releasePatch(); // the old ack (rev2/body v2) lands UNDER it
		await tick(DELAY * 2);
		// The local body must stay a draft at its ORIGINAL base — a
		// baseline-equal clear would lose the conflict's local side.
		const d = storedDraft();
		expect(d?.body).toContain("v2");
		expect(d?.baseRev).toBe(1);
		expect(d?.baseBody).toBe(note.body);
		expect(patches).toHaveLength(1); // nothing automatic under the bar
		await act(async () => root!.unmount());
		expect(storedDraft()?.body).toContain("v2"); // unmount didn't strip it
		// Remount on the same moved server: local v2 restores behind
		// the bar, still with no write.
		root = createRoot(container);
		const ref2 = await mount("remote three", DELAY, { rev: 3, stateRev: 3, body: "remote three" });
		await until(() => conflicts.length === 2, "the remount conflict");
		await settle();
		expect(conflicts[conflicts.length - 1]!.rev).toBe(3);
		expect(patches).toHaveLength(1);
		expect(ref2.current?.editor()?.action(getMarkdown())).toContain("v2");
	});

	test("a landed draft retires by its verbatim stored bytes — indented JSON still clears", async () => {
		// Pretty-printed and reordered: parse-equal to a written record
		// but not the compact bytes a re-serialization would produce.
		const raw = `{
  "body": ${JSON.stringify(note.body)},
  "version": 1,
  "noteId": "${note.id}",
  "baseBody": ${JSON.stringify(note.body)},
  "baseRev": ${note.rev}
}`;
		(globalThis.localStorage as Storage).setItem(DRAFT_KEY, raw);
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		await settle();
		expect(patches).toHaveLength(0); // already landed — no autosave
		expect(storedDraft()).toBeNull(); // retired against the verbatim snapshot
		expect(ref.current?.dirty()).toBe(false);
	});

	test("a corrupt record warns with a fixed message — no stored payload reaches the alert or the diagnostic", async () => {
		const SENTINEL = "PRIVATE-BODY-zzz";
		const raw = `{"version":1,"noteId":"${note.id}","body":"${SENTINEL}`;
		(globalThis.localStorage as Storage).setItem(DRAFT_KEY, raw);
		const errors: string[] = [];
		win.addEventListener("error", (e) => errors.push((e as unknown as ErrorEvent).message));
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		const alert = container.querySelector('[role="alert"]')?.textContent ?? "";
		expect(alert).toContain("Local draft could not be loaded");
		expect(alert).not.toContain(SENTINEL);
		expect(errors.length).toBeGreaterThan(0);
		expect(errors.every((m) => !m.includes(SENTINEL))).toBe(true);
		// The record stays put and the normal server doc still mounts.
		expect((globalThis.localStorage as Storage).getItem(DRAFT_KEY)).toBe(raw);
		expect(ref.current?.editor()?.action(getMarkdown())).toBe("* a\n* b\n");
	});

	test("an unreadable record is held until the operator discards it — edits and unload can't overwrite it", async () => {
		const raw = `{"version":1,"noteId":"${note.id}","body":"unreadable`;
		(globalThis.localStorage as Storage).setItem(DRAFT_KEY, raw);
		root = createRoot(container);
		const ref = await mount(note.body, 60_000); // autosave parked
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="alert"]') !== null, "the editor and draft warning");
		const alert = () => container.querySelector('[role="alert"]');
		expect(alert()?.textContent).toContain("Local draft could not be loaded");
		// The first edit's capture is refused — the bytes stay verbatim
		// instead of being replaced by the new buffer.
		await edit(ref, "typed over");
		await tick(0);
		expect((globalThis.localStorage as Storage).getItem(DRAFT_KEY)).toBe(raw);
		// The unload path can't clobber it either — the keepalive save
		// landed fine, but the preserved record still stands.
		await act(async () => win.dispatchEvent(new win.Event("pagehide")));
		await settle();
		expect(patches).toHaveLength(1);
		expect((globalThis.localStorage as Storage).getItem(DRAFT_KEY)).toBe(raw);
		expect(alert()).not.toBeNull();
		// The explicit discard frees the key; captures resume normally.
		await clickBtn("Discard draft");
		await tick(0);
		expect(alert()).toBeNull();
		expect(storedDraft()).toBeNull(); // clean doc post-save — nothing owed
		await edit(ref, "fresh work");
		await tick(0);
		expect(storedDraft()?.body).toContain("fresh work");
	});

	test("a detached ack never overwrites a newer component's draft", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1); // v2 PATCH held
		await edit(ref, "v3");
		await act(async () => root!.unmount());
		expect(storedDraft()?.body).toContain("v3"); // unmount captured v3
		// A NEW component on the same storage recovers v3, then edits
		// v4 — the record is now owned by the newer editor.
		root = createRoot(container);
		const ref2 = await mount(note.body, 60_000);
		await until(() => ref2.current?.editor()?.action(getMarkdown()).includes("v3") === true, "the recovered draft");
		expect(ref2.current?.editor()?.action(getMarkdown())).toContain("v3");
		await edit(ref2, "v4");
		expect(storedDraft()?.body).toContain("v4");
		// Release the OLD v2 ack: its detached persist must not roll
		// the record back to v3. Its drain then fires a last write —
		// failed once so the loop ends.
		failPatchOnce = { status: 410, body: "gone" };
		releasePatch();
		await tick(DELAY * 4);
		expect(storedDraft()?.body).toContain("v4");
		expect(storedDraft()?.baseRev).toBe(1);
		expect(ref2.current?.editor()?.action(getMarkdown())).toContain("v4");
	});

	test("a mounted ack can't overwrite another owner's draft — every ack-side write compares", async () => {
		root = createRoot(container);
		const ref = await mount();
		await until(() => ref.current?.editor() !== null, "the editor");
		holdPatch();
		await edit(ref, "v2");
		await until(() => patches.length === 1, "the first save");
		await settle();
		expect(patches).toHaveLength(1);
		await edit(ref, "v3");
		const bRaw = seedDraft({ body: "B newer work", baseRev: 9 });
		releasePatch();
		await tick(0);
		expect((globalThis.localStorage as Storage).getItem(DRAFT_KEY)).toBe(bRaw);
		await until(() => patches.length === 2, "the second save");
		await settle();
		expect(patches).toHaveLength(2);
		expect(patches[1]!.body.body).toContain("v3");
		expect((patches[1]!.init.headers as Record<string, string>)["if-match"]).toBe('"2"');
		expect((globalThis.localStorage as Storage).getItem(DRAFT_KEY)).toBe(bRaw);
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("v3");
	});
});

// A remote answer that beats Editor.create queues on the startup
// token: the freshest wins, the mounted doc and the draft baseline
// are judged against it — never the prop the effect captured before
// the refresh landed.
describe("NoteEditor startup ordering", () => {
	async function mountWhileCreating(
		remote: AppNote | null,
		seed?: Partial<StoredDraft>,
	): Promise<{ current: NoteEditorHandle | null }> {
		if (seed !== undefined) seedDraft(seed);
		holdCreate();
		root = createRoot(container);
		const ref = createRef<NoteEditorHandle>();
		await act(async () =>
			root!.render(
				<NoteEditor
					ref={ref}
					token={null}
					noteId={note.id}
					initialNote={note}
					onSaved={(n) => savedNotes.push(n)}
					onConflict={(n) => conflicts.push(n)}
					saveDelayMs={DELAY}
				/>,
			),
		);
		// The refresh lands while create() is still parked — it must
		// queue, not drop.
		if (remote !== null) await act(async () => ref.current?.reload(remote));
		pendingCreateRelease?.();
		await until(() => ref.current?.editor() !== null, "the editor");
		await settle();
		return ref;
	}

	test("a refresh that beats Editor.create lands — doc, rev, and the next save all use it", async () => {
		const fresh: AppNote = { ...note, body: "fresher body", rev: 3, stateRev: 3 };
		const ref = await mountWhileCreating(fresh);
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("fresher body");
		await edit(ref, "typed on fresh");
		await until(() => patches.length === 1, "the save on the refreshed note");
		await settle();
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("typed on fresh");
		// The write guards the refresh's rev, not the mount prop's.
		expect((patches[0]!.init.headers as Record<string, string>)["if-match"]).toBe('"3"');
	});

	test("a queued refresh rebases draft judgment — a matching base resumes the autosave", async () => {
		const fresh: AppNote = { ...note, body: "server moved", rev: 2, stateRev: 2 };
		const ref = await mountWhileCreating(fresh, {
			baseRev: 2,
			baseBody: "server moved",
			body: "wip on moved",
		});
		// The seed's base IS the freshest state — the restored buffer
		// resumes as ordinary dirty work on it, no bar.
		expect(conflicts).toHaveLength(0);
		await settle();
		expect(patches).toHaveLength(1);
		expect(patches[0]!.body.body).toContain("wip on moved");
		expect((patches[0]!.init.headers as Record<string, string>)["if-match"]).toBe('"2"');
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("wip on moved");
	});

	test("a queued refresh keeps a stale-base draft local behind the bar — original base survives", async () => {
		const fresh: AppNote = { ...note, body: "server moved", rev: 2, stateRev: 2 };
		// The seed stands on rev 1 / the prop's body — stale under the
		// refresh, so it restores local-only and bars instead of
		// rebasing over the remote.
		const ref = await mountWhileCreating(fresh, { body: "old wip" });
		expect(conflicts).toHaveLength(1);
		expect(conflicts[0]!.rev).toBe(2);
		expect(patches).toHaveLength(0); // nothing writes under the bar
		expect(ref.current?.editor()?.action(getMarkdown())).toContain("old wip");
		const d = storedDraft();
		expect(d?.baseRev).toBe(1);
		expect(d?.baseBody).toBe(note.body);
	});

	test("a pre-ready conflict outranks both a queued refresh and a stale-base draft", async () => {
		const standing = theirs({ stateRev: 9, rev: 9 });
		holdCreate();
		root = createRoot(container);
		const ref = createRef<NoteEditorHandle>();
		seedDraft({ body: "old wip" });
		await act(async () =>
			root!.render(
				<NoteEditor
					ref={ref}
					token={null}
					noteId={note.id}
					initialNote={note}
					onSaved={(n) => savedNotes.push(n)}
					onConflict={(n) => conflicts.push(n)}
					saveDelayMs={DELAY}
				/>,
			),
		);
		// The explicit conflict lands first — the older refresh can't
		// queue above it, and the draft can't overwrite the bar.
		await act(async () => ref.current?.conflict(standing));
		await act(async () =>
			ref.current?.reload({ ...note, body: "server moved", rev: 2, stateRev: 2 }),
		);
		pendingCreateRelease?.();
		await until(() => ref.current?.editor() !== null && conflicts.length === 1, "the conflict after create");
		await settle();
		expect(conflicts[0]).toBe(standing);
		expect(conflicts).toHaveLength(1);
		expect(patches).toHaveLength(0);
	});
});

describe("formatting toolbar", () => {
	const tool = (id: string): HTMLButtonElement =>
		container.querySelector<HTMLButtonElement>(`[data-tool="${id}"]`)!;

	test("a control formats the selection, shows active, and saves plain markdown", async () => {
		root = createRoot(container);
		const ref = await mount("hello world", DELAY);
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="toolbar"][aria-label="Formatting"]') !== null, "the formatting toolbar");
		await select(ref, 1, 6);
		expect(container.querySelector('[role="toolbar"][aria-label="Formatting"]')).not.toBeNull();
		expect(tool("strong").getAttribute("aria-pressed")).toBe("false");
		await act(async () => tool("strong").click());
		expect(tool("strong").getAttribute("aria-pressed")).toBe("true");
		await until(() => patches.length >= 1, "the format save");
		await settle();
		expect(patches.at(-1)!.body.body).toBe("**hello** world\n");
		expect(tool("undo").disabled).toBe(false);
	});

	test("text style and formatting controls share one tab stop and arrow navigation", async () => {
		root = createRoot(container);
		const ref = await mount("hello world", DELAY);
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="toolbar"][aria-label="Formatting"]') !== null, "the formatting toolbar");
		const textStyle = container.querySelector<HTMLButtonElement>('[aria-label="Text style"]')!;
		const strong = tool("strong");
		const emphasis = tool("emphasis");
		expect(container.querySelector('[role="toolbar"]')?.querySelectorAll('[tabindex="0"]')).toHaveLength(1);

		textStyle.focus();
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Text style");
		await act(async () => {
			textStyle.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }) as unknown as Event,
			);
		});
		await tick(0);
		expect(document.activeElement?.getAttribute("data-tool")).toBe("strong");
		expect(textStyle.textContent).toContain("Paragraph");

		await select(ref, 1, 6);
		await until(() => toolbarBtn()?.disabled === false, "the selection");
		strong.focus();
		await act(async () => {
			strong.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: " ", bubbles: true }) as unknown as Event,
			);
			strong.click();
		});
		await until(() => tool("strong").getAttribute("aria-pressed") === "true", "the bold state");
		expect(tool("strong").getAttribute("aria-pressed")).toBe("true");
		expect(document.activeElement?.getAttribute("data-tool")).toBe("strong");
		await until(() => patches.length >= 1, "the format save");
		await settle();
		expect(patches.at(-1)!.body.body).toBe("**hello** world\n");

		await act(async () => {
			strong.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }) as unknown as Event,
			);
		});

		expect(document.activeElement?.getAttribute("data-tool")).toBe("emphasis");
	});

	test("Text style → Paragraph turns a heading back into text", async () => {
		root = createRoot(container);
		const ref = await mount("# Title", DELAY);
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="toolbar"][aria-label="Formatting"]') !== null, "the formatting toolbar");
		await select(ref, 2, 2);
		const sel = container.querySelector<HTMLButtonElement>('[aria-label="Text style"]')!;
		expect(sel.textContent).toContain("Heading 1");
		await act(async () => sel.click());
		await tick(0);
		const paragraph = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find((item) =>
			item.textContent?.includes("Paragraph"),
		)!;
		await act(async () => paragraph.click());
		await until(() => patches.length >= 1, "the format save");
		await settle();
		expect(patches.at(-1)!.body.body).toBe("Title\n");
	});

	test("Text style names a deep heading and Paragraph turns it back into text", async () => {
		root = createRoot(container);
		const ref = await mount("#### Title", DELAY);
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="toolbar"][aria-label="Formatting"]') !== null, "the formatting toolbar");
		await select(ref, 2, 2);
		const sel = container.querySelector<HTMLButtonElement>('[aria-label="Text style"]')!;
		await until(() => sel.textContent?.includes("Heading 4") === true, "the deep heading name");
		await act(async () => sel.click());
		await tick(0);
		const paragraph = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find((item) =>
			item.textContent?.includes("Paragraph"),
		)!;
		await act(async () => paragraph.click());
		await until(() => patches.length >= 1, "the format save");
		await settle();
		expect(patches.at(-1)!.body.body).toBe("Title\n");
	});

	test("Text style names a code block and Paragraph turns it back into text", async () => {
		root = createRoot(container);
		const ref = await mount("```\nlet x\n```", DELAY);
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="toolbar"][aria-label="Formatting"]') !== null, "the formatting toolbar");
		await select(ref, 2, 2);
		const sel = container.querySelector<HTMLButtonElement>('[aria-label="Text style"]')!;
		await until(() => sel.textContent?.includes("Code block") === true, "the code block name");
		await act(async () => sel.click());
		await tick(0);
		const paragraph = Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find((item) =>
			item.textContent?.includes("Paragraph"),
		)!;
		await act(async () => paragraph.click());
		await until(() => patches.length >= 1, "the format save");
		await settle();
		expect(patches.at(-1)!.body.body).toBe("let x\n");
	});

	test("an input method Escape in the link field keeps the link row open", async () => {
		root = createRoot(container);
		const ref = await mount("hello world", DELAY);
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="toolbar"][aria-label="Formatting"]') !== null, "the formatting toolbar");
		await select(ref, 1, 6);
		await act(async () => tool("link").click());
		const input = container.querySelector<HTMLInputElement>('[aria-label="Link address"]')!;
		await act(async () => {
			input.dispatchEvent(
				new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, isComposing: true }) as unknown as Event,
			);
		});
		expect(container.querySelector(".note-fmt-link")).not.toBeNull();
	});

	test("applying a link returns focus to the note", async () => {
		root = createRoot(container);
		const ref = await mount("[hello](https://example.com) world", DELAY);
		await until(() => ref.current?.editor() !== null && container.querySelector('[role="toolbar"][aria-label="Formatting"]') !== null, "the formatting toolbar");
		await select(ref, 2, 2);
		await act(async () => tool("link").click());
		const input = container.querySelector<HTMLInputElement>('[aria-label="Link address"]')!;
		await until(() => document.activeElement === input, "the link field focus");
		expect(document.activeElement).toBe(input);
		expect(input.value).toBe("https://example.com");
		expect(container.querySelector<HTMLButtonElement>('.note-fmt-link button[type="submit"]')!.disabled).toBe(false);
		await act(async () => {
			input.form!.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
		});
		await until(() => document.activeElement?.classList.contains("ProseMirror") === true, "focus back in the note");
		expect(document.activeElement?.classList.contains("ProseMirror")).toBe(true);
		expect(container.querySelector('.note-fmt-link')).toBeNull();
	});
});
