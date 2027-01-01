import { seedLegacyProject, seedLegacyProjectNote } from "../testkit/legacy-project.ts";
import { describe, expect, test } from "bun:test";
import { ProviderError } from "../agent/provider-errors.ts";
import { appAddress } from "../conversation-address.ts";
import { setLogLevel } from "../log.ts";
import { LITTLE_GOBLIN_NOTE_OWNER } from "../note-owner.ts";
import { NOTE_BODY_MAX } from "../notes.ts";
import { deferred, waitUntil } from "../testkit.ts";
import type { NoteEdit, NoteEditPage } from "../note-edit.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";
import { APP_LIVE_VERSION_HEADER } from "./app-live-topics.ts";
import type { AppConversationList, AppNote, AppNoteBatch, AppNoteList, ChatNotePinCandidates, ChatNotePinsView } from "./app-wire.ts";

describe("app notes", () => {
	const postJson = (call: ReturnType<typeof setup>["call"], path: string, body: unknown) =>
		call(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const patchJson = (
		call: ReturnType<typeof setup>["call"],
		path: string,
		body: unknown,
		headers: Record<string, string> = {},
	) =>
		call(path, {
			method: "PATCH",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
	const create = (call: ReturnType<typeof setup>["call"], body: unknown) =>
		postJson(call, "/api/app/notes", body);

	test("the active note list carries a bounded checklist with exact checkbox positions", async () => {
		const { http, call, notes } = setup({ token: APP_TOKEN_NAME });
		try {
			const body = [
				"🎒 Trip", "~~~md", "- [ ] sample", "~~~~", "    - [ ] code", "> - [ ] quoted",
				"* [X] done", "- [ ] First", "  * [ ] Second", "1. [ ] First", "+ [ ] Fourth",
				"```", "- [ ] unfinished example",
			].join("\r\n");
			const note = notes.create({ title: "Packing", body });
			const list = async () => (await (await call("/api/app/notes")).json()) as AppNoteList;
			const first = (await list()).notes[0];
			expect(first?.checklist).toEqual({
				total: 5, open: 4,
				items: [
					{ text: "First", offset: body.indexOf("[ ] First") + 1 },
					{ text: "Second", offset: body.indexOf("[ ] Second") + 1 },
					{ text: "First", offset: body.lastIndexOf("[ ] First") + 1 },
				],
			});
			notes.setArchived(note.id, true);
			expect((await list()).notes).toEqual([]);
			notes.setArchived(note.id, false);
			expect((await list()).notes[0]?.checklist).toEqual(first?.checklist);
		} finally {
			http.stop();
		}
	});

	test("the full active feed returns overflow checklists in order, refreshes their version and omits them from filtered reads", async () => {
		const { http, call, store, appDeps } = setup({ token: APP_TOKEN_NAME });
		let liveSub: { unsubscribe(): void } | null = null;
		try {
			const insert = store.db.query(
				"INSERT INTO notes (id, title, body_md, archived_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			);
			const createdAt = "2026-11-22T00:00:00.000Z";
			store.db.transaction(() => {
				for (let i = 0; i < 1000; i++) {
					insert.run(`plain-${i}`, `Plain ${i}`, "ordinary note", null, createdAt, "2099-01-01T00:00:00.000Z");
				}
				insert.run("older-open", "Older open", "- [ ] Older open", null, createdAt, "2026-11-22T09:00:00.000Z");
				insert.run("older-plain", "Plain overflow", "ordinary note", null, createdAt, "2026-11-22T10:00:00.000Z");
				insert.run("older-done", "Older done", "- [x] Older done", null, createdAt, "2026-11-22T08:00:00.000Z");
				insert.run("older-tied-a", "Tied A", "- [ ] Tied A", null, createdAt, "2026-11-22T07:00:00.000Z");
				insert.run("older-tied-b", "Tied B", "- [X] Tied B", null, createdAt, "2026-11-22T07:00:00.000Z");
				insert.run("older-fenced", "Fenced", "```\n- [ ] code fence\n```", null, createdAt, "2026-11-22T06:00:00.000Z");
				insert.run("older-archived", "Archived", "- [ ] Archived", "2026-11-22T05:00:00.000Z", createdAt, "2026-11-22T05:00:00.000Z");
			})();

			const full = async () => {
				const res = await call("/api/app/notes");
				return {
					version: res.headers.get(APP_LIVE_VERSION_HEADER),
					body: (await res.json()) as AppNoteList,
				};
			};
			const first = await full();
			expect(first.body.truncated).toBe(true);
			expect(first.body.notes).toHaveLength(1000);
			expect(first.body.notes.every((note) => note.checklist === undefined)).toBe(true);
			expect(first.body.additionalChecklists?.map((note) => note.id)).toEqual([
				"older-open", "older-done", "older-tied-a", "older-tied-b",
			]);
			expect(first.body.additionalChecklists?.[0]?.checklist).toEqual({
				total: 1, open: 1, items: [{ text: "Older open", offset: 3 }],
			});
			expect(first.body.additionalChecklists?.[1]?.checklist).toEqual({ total: 1, open: 0, items: [] });
			expect(new Set([
				...first.body.notes.map((note) => note.id),
				...(first.body.additionalChecklists ?? []).map((note) => note.id),
			]).size).toBe(1004);
			expect(first.version).toBeTruthy();

			const owner = (await (await call("/api/app/notes?owner=little-goblin")).json()) as AppNoteList;
			expect(owner.truncated).toBe(true);
			expect(owner.notes).toHaveLength(1000);
			expect("additionalChecklists" in owner).toBe(false);
			const search = (await (await call("/api/app/notes?q=plain")).json()) as AppNoteList;
			expect(search.truncated).toBe(true);
			expect("additionalChecklists" in search).toBe(false);
			const archived = (await (await call("/api/app/notes?archived=1")).json()) as AppNoteList;
			expect(archived.notes.map((note) => note.id)).toEqual(["older-archived"]);
			expect("additionalChecklists" in archived).toBe(false);

			const seen = new Set<string>();
			liveSub = appDeps.live.subscribe((versions) => seen.add(versions.notes));
			const patch = await patchJson(
				call,
				"/api/app/notes/older-open",
				{ body: "- [x] Older open" },
				{ "if-match": '"1"' },
			);
			expect(patch.status).toBe(200);
			const second = await full();
			expect(second.version).not.toBe(first.version);
			expect(second.body.additionalChecklists?.find((note) => note.id === "older-open")?.checklist).toEqual({
				total: 1, open: 0, items: [],
			});
			await waitUntil(() => second.version !== null && seen.has(second.version), "updated checklist version");

			expect((await patchJson(call, "/api/app/notes/older-done", { archived: true })).status).toBe(200);
			const third = await full();
			expect(third.version).not.toBe(second.version);
			expect(third.body.additionalChecklists?.map((note) => note.id)).toEqual([
				"older-open", "older-tied-a", "older-tied-b",
			]);
		} finally {
			liveSub?.unsubscribe();
			http.stop();
		}
	});

	test("checklist chat link follows app conversations and hides Telegram, deleted, moved, and list sources", async () => {
		const { http, call, notes, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const chatA = store.resolve(appAddress("chat-a"), "/workshop");
			const chatB = store.resolve(appAddress("chat-b"), "/workshop");
			const created = await create(call, {
				title: "Frame show",
				body: "- [ ] one",
				conversation: chatA.id,
			});
			expect(created.status).toBe(201);
			const createdNote = (await created.json()) as AppNote;
			expect(createdNote).not.toHaveProperty("lastChat");
			const get = async (id = createdNote.id) =>
				(await (await call(`/api/app/notes/${id}`)).json()) as AppNote;
			expect((await get()).lastChat).toBe(chatA.id);
			expect(notes.get(createdNote.id)?.lastChat).toBe(chatA.id);

			notes.append(createdNote.id, "- [ ] two", "agent", chatB.id);
			expect((await get()).lastChat).toBe(chatB.id);

			const manual = await patchJson(
				call,
				`/api/app/notes/${createdNote.id}`,
				{ body: "- [x] two" },
				{ "if-match": '"2"' },
			);
			expect(manual.status).toBe(200);
			expect((await manual.json()) as AppNote).not.toHaveProperty("lastChat");
			expect((await get()).lastChat).toBe(chatB.id);

			notes.append(createdNote.id, "- [ ] three", "agent", "dm:42");
			expect(notes.get(createdNote.id)).not.toHaveProperty("lastChat");
			expect((await get()).lastChat).toBeUndefined();

			const telegram = notes.create(
				{ title: "Telegram note", body: "- [ ] t", conversation: "dm:42" },
				"agent",
			);
			expect(telegram).not.toHaveProperty("lastChat");
			expect((await get(telegram.id)).lastChat).toBeUndefined();

			notes.append(createdNote.id, "- [ ] four", "agent", chatA.id);
			expect((await get()).lastChat).toBe(chatA.id);
			store.deleteConversation(chatA.id);
			expect(notes.get(createdNote.id)?.lastChat).toBe(chatA.id);
			expect((await get()).lastChat).toBeUndefined();

			const chatC = store.resolve(appAddress("chat-c"), "/workshop");
			notes.append(createdNote.id, "- [ ] five", "agent", chatC.id);
			expect((await get()).lastChat).toBe(chatC.id);
			const beforeMove = notes.get(createdNote.id)!;
			const moved = await postJson(call, "/api/app/notes/batch", {
				selection: [{ id: createdNote.id, stateRev: beforeMove.stateRev }],
				change: { action: "move", owner: { botId: null } },
			});
			expect(moved.status).toBe(200);
			expect(notes.get(createdNote.id)).not.toHaveProperty("lastChat");
			expect((await get()).lastChat).toBeUndefined();

			const botChat = store.resolve(appAddress("bot-chat"), "/workshop");
			const conversion = store.bots.convertSideChat(botChat.id, "Winter", 0, () => false);
			if (conversion.kind !== "converted") throw new Error(`conversion ${conversion.kind}`);
			const botNote = notes.create(
				{ title: "Bot list", body: "- [ ] b", conversation: botChat.id },
				"agent",
			);
			store.db.run("UPDATE notes SET last_chat = ? WHERE id = ?", [chatC.id, botNote.id]);
			expect((await get(botNote.id)).lastChat).toBeUndefined();
			store.db.run("UPDATE notes SET last_chat = ? WHERE id = ?", [botChat.id, botNote.id]);
			expect((await get(botNote.id)).lastChat).toBe(botChat.id);

			const globalNote = notes.create({ title: "Shared", body: "- [ ] g" }, "agent");
			notes.batch([notes.get(globalNote.id)!], { action: "move", owner: { botId: null } });
			notes.append(globalNote.id, "- [ ] h", "agent", botChat.id);
			expect(notes.get(globalNote.id)?.lastChat).toBe(botChat.id);
			expect((await get(globalNote.id)).lastChat).toBe(botChat.id);

			const all = (await (await call("/api/app/notes")).json()) as AppNoteList;
			expect(all.notes.length).toBeGreaterThan(0);
			expect(all.notes.every((note) => !("lastChat" in note))).toBe(true);
		} finally {
			http.stop();
		}
	});

	test("single note GET marks an eligible nonarchived rolling chat beyond the chain", async () => {
		const { http, call, notes, store, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			const rolls = Array.from({ length: 51 }, () => store.rollApp(configRef.current));
			const old = rolls[0]!;
			const created = await create(call, {
				title: "Earlier chat",
				body: "- [ ] check the old roll",
				conversation: old.id,
			});
			expect(created.status).toBe(201);
			const note = (await created.json()) as AppNote;
			expect(note).not.toHaveProperty("lastChat");
			expect(note).not.toHaveProperty("lastChatRolling");
			const listed = (await (await call("/api/app/conversations")).json()) as AppConversationList;
			expect(listed.rolling.chain).toHaveLength(50);
			expect(listed.rolling.chain.some((chat) => chat.id === old.id)).toBe(false);
			const get = async (id = note.id) =>
				(await (await call(`/api/app/notes/${id}`)).json()) as AppNote;

			expect(await get()).toMatchObject({ lastChat: old.id, lastChatRolling: true });
			const patched = await patchJson(
				call,
				`/api/app/notes/${note.id}`,
				{ body: "- [x] check the old roll" },
				{ "if-match": '"1"' },
			);
			expect(patched.status).toBe(200);
			const patchedBody = (await patched.json()) as AppNote;
			expect(patchedBody).not.toHaveProperty("lastChat");
			expect(patchedBody).not.toHaveProperty("lastChatRolling");
			const append = await postJson(call, `/api/app/notes/${note.id}/append`, { text: "\nMore" });
			expect(append.status).toBe(200);
			expect(await append.json()).not.toHaveProperty("lastChatRolling");
			const list = (await (await call("/api/app/notes")).json()) as AppNoteList;
			const summary = list.notes.find((row) => row.id === note.id);
			expect(summary).toBeDefined();
			expect(summary).not.toHaveProperty("lastChat");
			expect(summary).not.toHaveProperty("lastChatRolling");

			store.setMeta(old.id, { archived: true });
			const archived = await get();
			expect(archived.lastChat).toBe(old.id);
			expect(archived).not.toHaveProperty("lastChatRolling");
			store.setMeta(old.id, { archived: false });
			expect(await get()).toMatchObject({ lastChat: old.id, lastChatRolling: true });

			const side = store.resolve(appAddress("side-chat"), "/workshop");
			const sideNote = notes.create({ title: "Side chat", body: "- [ ] side", conversation: side.id });
			const sideFull = await get(sideNote.id);
			expect(sideFull.lastChat).toBe(side.id);
			expect(sideFull).not.toHaveProperty("lastChatRolling");

			const botChat = store.resolve(appAddress("bot-chat"), "/workshop");
			const conversion = store.bots.convertSideChat(botChat.id, "Winter", 0, () => false);
			if (conversion.kind !== "converted") throw new Error(`conversion ${conversion.kind}`);
			const botNote = notes.create({ title: "Bot chat", body: "- [ ] bot", conversation: botChat.id });
			store.db.run("UPDATE notes SET last_chat = ? WHERE id = ?", [old.id, botNote.id]);
			const hidden = await get(botNote.id);
			expect(hidden.lastChat).toBeUndefined();
			expect(hidden).not.toHaveProperty("lastChatRolling");

			store.deleteConversation(old.id);
			const deleted = await get();
			expect(deleted.lastChat).toBeUndefined();
			expect(deleted).not.toHaveProperty("lastChatRolling");
		} finally {
			http.stop();
		}
	});

	test("checklist stateRev guard refuses a stale owner move and leaves the original body", async () => {
		const { http, call, notes } = setup({ token: APP_TOKEN_NAME });
		try {
			const body = "- [ ] one\n- [ ] two";
			const created = (await (await create(call, { title: "To-do", body })).json()) as AppNote;
			const path = `/api/app/notes/${created.id}`;
			const moved = await postJson(call, "/api/app/notes/batch", {
				selection: [{ id: created.id, stateRev: created.stateRev }],
				change: { action: "move", owner: { botId: null } },
			});
			expect(moved.status).toBe(200);
			const afterMove = (await (await call(path)).json()) as AppNote;
			expect(afterMove.rev).toBe(1);
			expect(afterMove.stateRev).toBe(2);
			const nextBody = "- [x] one\n- [ ] two";
			const stale = await patchJson(
				call,
				path,
				{ body: nextBody, expectedStateRev: created.stateRev },
				{ "if-match": `"${afterMove.rev}"` },
			);
			expect(stale.status).toBe(409);
			const conflict = (await stale.json()) as { note: AppNote };
			expect(conflict.note.body).toBe(body);
			expect(conflict.note.stateRev).toBe(2);
			expect(notes.get(created.id)?.body).toBe(body);
			expect(notes.get(created.id)?.rev).toBe(1);

			const ok = await patchJson(
				call,
				path,
				{ body: nextBody, expectedStateRev: 2 },
				{ "if-match": '"1"' },
			);
			expect(ok.status).toBe(200);
			const saved = (await ok.json()) as AppNote;
			expect(saved.body).toBe(nextBody);
			expect(saved.rev).toBe(2);
			expect(saved.stateRev).toBe(3);

			for (const expectedStateRev of [0, -1, 1.5]) {
				expect(
					(
						await patchJson(
							call,
							path,
							{ body: "x", expectedStateRev },
							{ "if-match": '"2"' },
						)
					).status,
				).toBe(422);
			}
			expect(
				(
					await patchJson(
						call,
						path,
						{ body: "x", pinned: true, expectedStateRev: 1 },
						{ "if-match": '"2"' },
					)
				).status,
			).toBe(409);
			expect(notes.get(created.id)?.pinnedAt).toBeNull();
			expect(notes.get(created.id)?.body).toBe(nextBody);

			const combined = await patchJson(
				call,
				path,
				{ body: "- [ ] back\n- [ ] two", pinned: true, expectedStateRev: 3 },
				{ "if-match": '"2"' },
			);
			expect(combined.status).toBe(200);
			const combinedNote = (await combined.json()) as AppNote;
			expect(combinedNote.body).toBe("- [ ] back\n- [ ] two");
			expect(combinedNote.pinnedAt).not.toBeNull();
			expect(combinedNote.rev).toBe(3);
			expect(combinedNote.stateRev).toBe(5);
			expect(
				(
					await patchJson(
						call,
						path,
						{ body: "stale", archived: true, expectedStateRev: 3 },
						{ "if-match": '"3"' },
					)
				).status,
			).toBe(409);
			const afterStale = (await (await call(path)).json()) as AppNote;
			expect(afterStale.body).toBe("- [ ] back\n- [ ] two");
			expect(afterStale.archivedAt).toBeNull();
			expect(afterStale.pinnedAt).not.toBeNull();
			expect(afterStale.rev).toBe(3);
			expect(afterStale.stateRev).toBe(5);
		} finally {
			http.stop();
		}
	});

	test("a refused note title or rewrite says why in plain words", async () => {
		const { http, call, notes } = setup({ token: APP_TOKEN_NAME, rewriteNote: async () => "x" });
		try {
			const note = notes.create({ title: "Shopping" });
			const said = async (res: Response) => {
				expect(res.status).toBe(422);
				return ((await res.json()) as { error: string }).error;
			};
			const long = "t".repeat(201);
			expect(await said(await patchJson(call, `/api/app/notes/${note.id}`, { title: long }, { "if-match": '"1"' })))
				.toBe("A note title can be at most 200 characters.");
			expect(await said(await create(call, { title: long }))).toBe("A note title can be at most 200 characters.");
			expect(await said(await postJson(call, `/api/app/notes/${note.id}/rewrite`, { selection: "s".repeat(50_001), instruction: "shorter" })))
				.toBe("Select at most 50,000 characters to rewrite.");
			expect(await said(await postJson(call, `/api/app/notes/${note.id}/rewrite`, { selection: "milk", instruction: "i".repeat(2_001) })))
				.toBe("The rewrite instruction can be at most 2,000 characters.");
		} finally {
			http.stop();
		}
	});

	test("a write to a note deleted elsewhere says the note was deleted", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME, rewriteNote: async () => "x" });
		try {
			for (const res of [
				await patchJson(call, "/api/app/notes/gone", { title: "x" }, { "if-match": '"1"' }),
				await postJson(call, "/api/app/notes/gone/append", { text: "x" }),
				await postJson(call, "/api/app/notes/gone/rewrite", { selection: "a", instruction: "b" }),
			]) {
				expect(await res.json()).toEqual({ error: "This note was deleted." });
			}
		} finally {
			http.stop();
		}
	});

	test("word-start pin searches keep their result cap", async () => {
		const { http, call, store, notes, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			for (let i = 0; i < 51; i++) notes.create({ title: `Groceries ${i}` });
			const roll = store.rollApp(configRef.current);
			for (const path of [
				"/api/app/note-pin-candidates?q=groc",
				`/api/app/conversations/${roll.id.slice(4)}/note-pins?q=groc`,
			]) {
				const result = await (await call(path)).json() as ChatNotePinCandidates;
				expect(result.matches).toHaveLength(50);
				expect(result.truncated).toBe(true);
			}
		} finally {
			http.stop();
		}
	});

	test("chat note pins stay in their chat and survive compaction, with a fresh roll empty", async () => {
		const { http, call, store, notes, configRef } = setup({ token: APP_TOKEN_NAME });
		try {
			const roll = store.rollApp(configRef.current);
			const pathFor = (id: string) => `/api/app/conversations/${id.slice(4)}/note-pins`;
			const path = pathFor(roll.id);
			const project = seedLegacyProject(store.db, { name: "Private project" });
			const privateNote = seedLegacyProjectNote(store.db, { projectId: project.id, title: "Reading private" });
			const note = (await (await create(call, { title: "Reading list" })).json()) as AppNote;
			const archived = (await (await create(call, { title: "Reading old" })).json()) as AppNote;
			expect((await patchJson(call, `/api/app/notes/${archived.id}`, { archived: true })).status).toBe(200);
			const list = async (url: string) => await (await call(url)).json() as ChatNotePinsView;
			expect((await list(`${path}?q=reading`)).matches.map(({ id }) => id)).toEqual([note.id]);
			expect((await list(`${path}?q=read`)).matches.map(({ id }) => id)).toEqual([note.id]);
			expect((await list(`${path}?q=readin`)).matches.map(({ id }) => id)).toEqual([note.id]);
			expect((await list(`${path}?q=ead`)).matches).toEqual([]);
			expect((await list(path)).matches).toEqual([]);
			expect((await list(`${path}?q=%22%22`)).matches).toEqual([]);
			expect((await patchJson(call, path, { noteId: privateNote.id, pinned: true })).status).toBe(404);
			expect((await patchJson(call, path, { noteId: note.id, pinned: true })).status).toBe(200);
			expect((await list(path)).pins).toMatchObject([{ id: note.id, rev: 1, owner: "Little Goblin" }]);

			const [seq] = store.append(roll.id, [{ id: "before-fold", role: "user", parts: [{ type: "text", text: "Hello" }] }]);
			store.setCompaction(roll.id, { boundarySeq: seq!, summary: "Summary", tokensBefore: 10, model: "test/fake", createdAt: new Date().toISOString() });
			expect((await list(path)).pins.map(({ id }) => id)).toEqual([note.id]);
			const next = store.rollApp(configRef.current);
			expect((await list(pathFor(next.id))).pins).toEqual([]);
			expect((await patchJson(call, path, { noteId: note.id, pinned: true })).status).toBe(404);
			expect((await patchJson(call, pathFor(next.id), { noteId: note.id, pinned: true })).status).toBe(200);
			expect((await patchJson(call, pathFor(next.id), { noteId: note.id, pinned: false })).status).toBe(200);
			expect((await list(pathFor(next.id))).pins).toEqual([]);
		} finally {
			http.stop();
		}
	});

	test("a new chat is created with its pinned notes, refused notes create nothing, and candidates follow the scope", async () => {
		const { http, call, store, notes } = setup({ token: APP_TOKEN_NAME });
		try {
			const project = seedLegacyProject(store.db, { name: "Private project" });
			const privateNote = seedLegacyProjectNote(store.db, { projectId: project.id, title: "Reading private" });
			const note = (await (await create(call, { title: "Reading list" })).json()) as AppNote;
			const archived = (await (await create(call, { title: "Reading old" })).json()) as AppNote;
			expect((await patchJson(call, `/api/app/notes/${archived.id}`, { archived: true })).status).toBe(200);
			const candidates = async (query: string) =>
				((await (await call(`/api/app/note-pin-candidates?${query}`)).json()) as ChatNotePinCandidates).matches.map(({ id }) => id);
			expect(await candidates("q=reading")).toEqual([note.id]);
			expect(await candidates("q=read")).toEqual([note.id]);
			expect(await candidates("q=readi")).toEqual([note.id]);
			expect(await candidates("q=read%20li")).toEqual([note.id]);
			expect(await candidates("q=%22read%22")).toEqual([note.id]);
			expect(await candidates("q=%2B%2B%2B")).toEqual([]);
			expect(await candidates("q=ead")).toEqual([]);
			expect(await candidates("q=")).toEqual([note.id]);

			const created = await postJson(call, "/api/app/conversations", { id: "pinned-chat", pinnedNoteIds: [note.id] });
			expect(created.status).toBe(201);
			const pins = (await (await call("/api/app/conversations/pinned-chat/note-pins")).json()) as ChatNotePinsView;
			expect(pins.pins.map(({ id }) => id)).toEqual([note.id]);

			const refused = await postJson(call, "/api/app/conversations", {
				id: "refused-chat",
				pinnedNoteIds: [note.id, privateNote.id, archived.id],
			});
			expect(refused.status).toBe(409);
			expect(await refused.json()).toMatchObject({ noteIds: [privateNote.id, archived.id] });
			expect(store.get("app/refused-chat")).toBeNull();
			expect(store.get("app/pinned-chat")).not.toBeNull();

			expect((await postJson(call, "/api/app/conversations", { pinnedNoteIds: [note.id, note.id] })).status).toBe(422);
		} finally {
			http.stop();
		}
	});

	test("edit history records every content autosave while restore versions stay grouped", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const note = (await (await create(call, { title: "Reading", body: "a😀z" })).json()) as AppNote;
			const path = `/api/app/notes/${note.id}`;
			const change = (rev: number, patch: unknown) => patchJson(call, path, patch, { "if-match": `"${rev}"` });
			expect((await change(1, { body: "a😁z", reason: " Corrected reaction " })).status).toBe(200);
			expect((await change(2, { title: "Reading list" })).status).toBe(200);
			expect((await change(2, { title: "Stale" })).status).toBe(409);
			expect((await change(3, { title: "Reading list", reason: "No change" })).status).toBe(200);
			expect((await patchJson(call, path, { pinned: true })).status).toBe(200);
			const edits = (await (await call(`${path}/edits`)).json()) as NoteEditPage;
			expect(edits.edits.map(({ rev, author, reason }) => [rev, author, reason])).toEqual([
				[3, "operator", null], [2, "operator", "Corrected reaction"], [1, "operator", null],
			]);
			expect(edits.edits[1]).not.toHaveProperty("body");
			const edit = (await (await call(`${path}/edits/2`)).json()) as NoteEdit;
			expect(edit.body).toEqual({ offset: 1, before: "😀", after: "😁" });
			expect(edit.title).toBeNull();
			expect(await (await call(`${path}/versions`)).json()).toMatchObject({ versions: [{ rev: 1 }] });
			const restore = await call(`${path}/versions/1/restore`, { method: "POST", headers: { "if-match": '"3"' } });
			expect(restore.status).toBe(200);
			expect(await (await call(`${path}/edits/4`)).json()).toMatchObject({
				author: "operator", what: "Restored revision 1", body: { before: "😁", after: "😀" },
			});
			expect((await patchJson(call, path, { archived: true })).status).toBe(200);
			expect((await call(path, { method: "DELETE" })).status).toBe(200);
			expect((await call(`${path}/edits/4`)).status).toBe(404);
		} finally {
			http.stop();
		}
	});

	test("older edits are reached with before, and a note for a missing chat is refused", async () => {
		const { http, call, notes } = setup({ token: APP_TOKEN_NAME });
		try {
			const note = (await (await create(call, { title: "Log", body: "a" })).json()) as AppNote;
			const path = `/api/app/notes/${note.id}`;
			expect((await patchJson(call, path, { body: "b" }, { "if-match": '"1"' })).status).toBe(200);
			expect((await patchJson(call, path, { body: "c" }, { "if-match": '"2"' })).status).toBe(200);
			const older = (await (await call(`${path}/edits?before=2`)).json()) as NoteEditPage;
			expect(older.edits.map(({ rev }) => rev)).toEqual([1]);
			const orphan = await create(call, { title: "Orphan", conversation: "app/nope" });
			expect(orphan.status).toBe(404);
			expect(notes.list({ q: "Orphan" })).toEqual([]);
		} finally {
			http.stop();
		}
	});

	test("batch management moves, archives, restores and deletes only the reviewed selection", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const seed = async (title: string) => (await (await create(call, { title })).json()) as AppNote;
			const first = await seed("reading list");
			const second = await seed("packing list");
			expect(first.botId).toBe(LITTLE_GOBLIN_NOTE_OWNER);
			const readList = async (query: string) =>
				((await (await call(`/api/app/notes?${query}`)).json()) as AppNoteList).notes;
			const batch = (selection: AppNoteBatch["selection"], change: AppNoteBatch["change"]) =>
				postJson(call, "/api/app/notes/batch", { selection, change });
			const active = await readList("owner=little-goblin");
			const selected = active.map(({ id, stateRev }) => ({ id, stateRev }));
			expect((await batch(selected, { action: "move", owner: { botId: null } })).status).toBe(200);
			expect((await readList("owner=global&q=reading")).map((note) => note.id)).toEqual([first.id]);
			expect(await readList("owner=little-goblin")).toEqual([]);

			expect((await batch(selected, { action: "archive" })).status).toBe(409);
			const shared = await readList("owner=global");
			expect(shared).toHaveLength(2);
			const sharedRevs = shared.map(({ id, stateRev }) => ({ id, stateRev }));
			expect((await batch(sharedRevs, { action: "delete" })).status).toBe(422);
			expect((await batch(sharedRevs, { action: "archive" })).status).toBe(200);
			expect(await readList("owner=global")).toEqual([]);

			const archived = await readList("owner=global&archived=1");
			const restored = archived.find((note) => note.id === second.id)!;
			expect((await batch([restored], { action: "restore" })).status).toBe(200);
			const staleDelete = [...archived].sort((a) => a.id === first.id ? -1 : 1);
			expect((await batch(staleDelete, { action: "delete" })).status).toBe(409);
			const stillArchived = await readList("owner=global&archived=1");
			expect(stillArchived.map((note) => note.id)).toEqual([first.id]);
			expect((await batch(stillArchived, { action: "delete" })).status).toBe(200);
			expect((await call(`/api/app/notes/${first.id}`)).status).toBe(404);
			expect((await readList("owner=global")).map((note) => note.id)).toEqual([second.id]);
		} finally {
			http.stop();
		}
	});

	test("a bot is a note owner filter and move target, and an unknown or retired bot is refused", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const chat = store.resolve(appAddress("trip"), "/workshop");
			const conversion = store.bots.convertSideChat(chat.id, "Trip Planner", 0, () => false);
			if (conversion.kind !== "converted") throw new Error(`conversion ${conversion.kind}`);
			const bot = conversion.bot;
			const note = (await (await create(call, { title: "Lisbon itinerary" })).json()) as AppNote;
			const readList = async (query: string) =>
				((await (await call(`/api/app/notes?${query}`)).json()) as AppNoteList).notes;
			const move = (target: AppNote | AppNoteList["notes"][number], botId: string) =>
				postJson(call, "/api/app/notes/batch", {
					selection: [{ id: target.id, stateRev: target.stateRev }],
					change: { action: "move", owner: { botId } },
				});
			expect(await readList(`owner=${bot.id}`)).toEqual([]);
			expect((await call("/api/app/notes?owner=no-such-bot")).status).toBe(422);
			expect((await move(note, "no-such-bot")).status).toBe(422);
			expect((await move(note, bot.id)).status).toBe(200);
			const owned = await readList(`owner=${bot.id}`);
			expect(owned.map(({ id, botId }) => ({ id, botId }))).toEqual([{ id: note.id, botId: bot.id }]);
			expect(store.bots.get(bot.id)?.canMoveBack).toBe(false);

			const back = await move(owned[0]!, LITTLE_GOBLIN_NOTE_OWNER);
			expect(back.status).toBe(200);
			expect(store.bots.moveBack(bot.id, () => false).kind).toBe("moved");
			const [loose] = await readList(`owner=${LITTLE_GOBLIN_NOTE_OWNER}`);
			expect((await move(loose!, bot.id)).status).toBe(422);
			expect((await call(`/api/app/notes?owner=${bot.id}`)).status).toBe(422);
			expect((await readList(`owner=${LITTLE_GOBLIN_NOTE_OWNER}`)).map(({ id }) => id)).toEqual([note.id]);
		} finally {
			http.stop();
		}
	});

	test("create, get with etag, list with owner/q filters", async () => {
		const { http, call, notes } = setup({ token: APP_TOKEN_NAME });
		try {
			const global = notes.create({ title: "global note", body: "pancakes" });
			notes.batch([{ id: global.id, stateRev: global.stateRev }], { action: "move", owner: { botId: null } });
			const loose = await create(call, { title: "loose note", body: "waffles" });
			expect(loose.status).toBe(201);
			const looseNote = (await loose.json()) as { id: string; rev: number; body: string };
			expect(looseNote.rev).toBe(1);
			expect(loose.headers.get("etag")).toBe('"1"');

			const got = await call(`/api/app/notes/${looseNote.id}`);
			expect(got.status).toBe(200);
			expect(got.headers.get("etag")).toBe('"1"');
			expect(((await got.json()) as { body: string }).body).toBe("waffles");
			expect((await call("/api/app/notes/ghost")).status).toBe(404);

			const all = (await (await call("/api/app/notes")).json()) as {
				notes: { title: string }[];
			};
			expect(all.notes).toHaveLength(2);
			const looseOnly = (await (await call("/api/app/notes?owner=little-goblin")).json()) as {
				notes: { title: string; projectId: string | null }[];
			};
			expect(looseOnly.notes.map((n) => n.title)).toEqual(["loose note"]);
			const projOnly = (await (await call("/api/app/notes?owner=global")).json()) as {
				notes: { title: string }[];
			};
			expect(projOnly.notes.map((n) => n.title)).toEqual(["global note"]);
			const found = (await (await call("/api/app/notes?q=pancake")).json()) as {
				notes: { title: string }[];
			};
			expect(found.notes.map((n) => n.title)).toEqual(["global note"]);
		} finally {
			http.stop();
		}
	});

	test(
		"the index serves past the store's 200 default and reports its own bound truthfully",
		async () => {
			const { http, call, notes } = setup({ token: APP_TOKEN_NAME });
			try {
				setLogLevel("error");
				const ids: string[] = [];
				for (let i = 0; i < 250; i++) ids.push(notes.create({ title: `bulk ${i}` }).id);
				setLogLevel("info");

				const read = async (path: string) =>
					(await (await call(path)).json()) as {
						notes: { id: string }[];
						truncated: boolean;
					};

				let page = await read("/api/app/notes");
				expect(page.notes).toHaveLength(250);
				expect(page.truncated).toBe(false);

				setLogLevel("error");
				for (let i = 250; i < 1000; i++) ids.push(notes.create({ title: `bulk ${i}` }).id);
				setLogLevel("info");

				page = await read("/api/app/notes");
				expect(page.notes).toHaveLength(1000);
				expect(page.truncated).toBe(false);

				setLogLevel("error");
				ids.push(notes.create({ title: "bulk 1000" }).id);
				setLogLevel("info");

				page = await read("/api/app/notes");
				expect(page.notes).toHaveLength(1000);
				expect(page.truncated).toBe(true);
				page = await read("/api/app/notes?q=bulk");
				expect(page.notes).toHaveLength(1000);
				expect(page.truncated).toBe(true);
				page = await read("/api/app/notes?q=zebra");
				expect(page.notes).toHaveLength(0);
				expect(page.truncated).toBe(false);

				setLogLevel("error");
				for (const id of ids) notes.setArchived(id, true);
				setLogLevel("info");
				page = await read("/api/app/notes");
				expect(page.notes).toHaveLength(0);
				expect(page.truncated).toBe(false);
				page = await read("/api/app/notes?archived=1");
				expect(page.notes).toHaveLength(1000);
				expect(page.truncated).toBe(true);
				page = await read("/api/app/notes?archived=1&q=bulk");
				expect(page.notes).toHaveLength(1000);
				expect(page.truncated).toBe(true);
			} finally {
				setLogLevel("info");
				http.stop();
			}
		},
		// The 1001 creates + 1000 archives are 2001 transactions against the
		// store's durability ruling (WAL + synchronous FULL, src/conversation.ts):
		// each one fsyncs. Measured alone at ~10s total (~5.3s + ~4.7s) —
		// legitimately longer than bun's 5s default, not a regression.
		30_000,
	);

	test("content writes are If-Match guarded — 428 missing, 409 stale; flags are not", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string; rev: number };

			const noMatch = await patchJson(call, `/api/app/notes/${note.id}`, { body: "v2" });
			expect(noMatch.status).toBe(428);
			const stale = await patchJson(
				call,
				`/api/app/notes/${note.id}`,
				{ body: "v2" },
				{ "if-match": '"99"' },
			);
			expect(stale.status).toBe(409);
			const conflict = (await stale.json()) as { note: { rev: number; body: string } };
			expect(conflict.note.rev).toBe(1);
			expect(conflict.note.body).toBe("v1");
			const ok = await patchJson(
				call,
				`/api/app/notes/${note.id}`,
				{ body: "v2" },
				{ "if-match": '"1"' },
			);
			expect(ok.status).toBe(200);
			expect(ok.headers.get("etag")).toBe('"2"');
			const weak = await patchJson(call, `/api/app/notes/${note.id}`, { body: "v2" }, { "if-match": 'W/"2"' });
			expect(weak.status).toBe(200);
			const flagged = await patchJson(call, `/api/app/notes/${note.id}`, {
				pinned: true,
				archived: true,
			});
			expect(flagged.status).toBe(200);
			const after = (await flagged.json()) as {
				pinnedAt: string | null;
				archivedAt: string | null;
				rev: number;
				stateRev: number;
			};
			expect(after.pinnedAt).not.toBeNull();
			expect(after.archivedAt).not.toBeNull();
			expect(after.rev).toBe(2);
			expect(after.stateRev).toBe(4);
			expect(
				(await patchJson(call, `/api/app/notes/${note.id}`, { frobnicate: true })).status,
			).toBe(422);
		} finally {
			http.stop();
		}
	});

	test("a failed content write rolls back a combined patch's flags", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string; rev: number };
			store.db.run(`CREATE TRIGGER fault_on_big_body BEFORE UPDATE OF body_md ON notes
				WHEN length(new.body_md) > 1000
				BEGIN SELECT RAISE(ABORT, 'injected fault'); END`);
			const res = await patchJson(
				call,
				`/api/app/notes/${note.id}`,
				{ archived: true, pinned: true, body: "x".repeat(2000) },
				{ "if-match": '"1"' },
			);
			expect(res.status).toBe(500);
			const after = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
				pinnedAt: string | null;
				archivedAt: string | null;
				rev: number;
				stateRev: number;
			};
			expect(after.body).toBe("v1");
			expect(after.rev).toBe(1);
			expect(after.stateRev).toBe(1);
			expect(after.pinnedAt).toBeNull();
			expect(after.archivedAt).toBeNull();
		} finally {
			http.stop();
		}
	});

	test("note body caps at NOTE_BODY_MAX on every content door", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const over = "x".repeat(1_000_001);
			const atCap = "x".repeat(1_000_000);

			const refusedCreate = await create(call, { title: "t", body: over });
			expect(refusedCreate.status).toBe(422);
			const created = await create(call, { title: "t", body: atCap });
			expect(created.status).toBe(201);
			const note = (await created.json()) as { id: string; rev: number; body: string };
			expect(note.body).toBe(atCap);

			const refusedPatch = await patchJson(
				call,
				`/api/app/notes/${note.id}`,
				{ body: over },
				{ "if-match": `"${note.rev}"` },
			);
			expect(refusedPatch.status).toBe(422);
			const patched = await patchJson(
				call,
				`/api/app/notes/${note.id}`,
				{ body: "small" },
				{ "if-match": `"${note.rev}"` },
			);
			expect(patched.status).toBe(200);

			const refusedAppend = await postJson(call, `/api/app/notes/${note.id}/append`, {
				text: over,
			});
			expect(refusedAppend.status).toBe(422);
			const refusedResult = await postJson(call, `/api/app/notes/${note.id}/append`, {
				text: atCap,
			});
			expect(refusedResult.status).toBe(422);
			const unchanged = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
			};
			expect(unchanged.body).toBe("small");
			const text = "x".repeat(1_000_000 - "small\n\n".length);
			const appended = await postJson(call, `/api/app/notes/${note.id}/append`, { text });
			expect(appended.status).toBe(200);
			const after = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
			};
			expect(after.body).toBe(`small\n\n${text}`);
			expect(after.body.length).toBe(1_000_000);
		} finally {
			http.stop();
		}
	});

	test("ordinary editor saves can rename and reduce existing oversized notes", async () => {
		const { http, call, notes, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const n = notes.create({ title: "legacy" });
			const body = "x".repeat(1_000_006);
			store.db.run("UPDATE notes SET body_md = ? WHERE id = ?", [body, n.id]);
			const path = `/api/app/notes/${n.id}`;
			const renamed = await patchJson(
				call,
				path,
				{ title: "renamed", body },
				{ "if-match": `"${n.rev}"` },
			);
			expect(renamed.status).toBe(200);
			const saved = (await renamed.json()) as { title: string; body: string; rev: number };
			expect(saved.title).toBe("renamed");
			expect(saved.body.length).toBe(body.length);
			const refused = await patchJson(
				call,
				path,
				{ body: `${body}x`, pinned: true },
				{ "if-match": `"${saved.rev}"` },
			);
			expect(refused.status).toBe(422);
			expect(notes.get(n.id)!.pinnedAt).toBeNull();
			expect(notes.get(n.id)!.rev).toBe(saved.rev);
			const reduced = await patchJson(
				call,
				path,
				{ title: saved.title, body: body.slice(1) },
				{ "if-match": `"${saved.rev}"` },
			);
			expect(reduced.status).toBe(200);
			expect(notes.get(n.id)!.body.length).toBe(1_000_005);
		} finally {
			http.stop();
		}
	});

	test("a stale combined patch refuses before any flag mutation", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string; rev: number };
			const combo = await patchJson(
				call,
				`/api/app/notes/${note.id}`,
				{ body: "v2", pinned: true, archived: true },
				{ "if-match": '"99"' },
			);
			expect(combo.status).toBe(409);
			const after = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
				pinnedAt: string | null;
				archivedAt: string | null;
				rev: number;
			};
			expect(after.body).toBe("v1");
			expect(after.pinnedAt).toBeNull();
			expect(after.archivedAt).toBeNull();
			expect(after.rev).toBe(1);
		} finally {
			http.stop();
		}
	});

	test("append is unguarded; versions list/read/restore ride it", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "one" });
			const note = (await created.json()) as { id: string };
			const appended = await postJson(call, `/api/app/notes/${note.id}/append`, {
				text: "two",
			});
			expect(appended.status).toBe(200);
			const after = (await appended.json()) as { rev: number; body: string };
			expect(after.rev).toBe(2);
			expect(after.body).toBe("one\n\ntwo");

			const versions = (await (await call(`/api/app/notes/${note.id}/versions`)).json()) as {
				versions: { rev: number; source: string }[];
			};
			expect(versions.versions).toHaveLength(1);
			expect(versions.versions[0]).toMatchObject({ rev: 1, source: "append" });
			const v1 = (await (await call(`/api/app/notes/${note.id}/versions/1`)).json()) as {
				title: string;
				body: string;
			};
			expect(v1.body).toBe("one");
			expect((await call(`/api/app/notes/${note.id}/versions/9`)).status).toBe(404);

			const restored = await call(`/api/app/notes/${note.id}/versions/1/restore`, {
				method: "POST",
				headers: { "if-match": `"${after.rev}"` },
			});
			expect(restored.status).toBe(200);
			const back = (await restored.json()) as { rev: number; body: string };
			expect(back.rev).toBe(3);
			expect(back.body).toBe("one");
		} finally {
			http.stop();
		}
	});

	test("restore is a content write — If-Match is required and guards the live rev", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "one" });
			const note = (await created.json()) as { id: string };
			await postJson(call, `/api/app/notes/${note.id}/append`, { text: "two" });
			const restore = (headers: Record<string, string> = {}) =>
				call(`/api/app/notes/${note.id}/versions/1/restore`, {
					method: "POST",
					headers,
				});
			expect((await restore()).status).toBe(428);
			expect((await restore({ "if-match": "abc" })).status).toBe(428);
			const stale = await restore({ "if-match": '"1"' });
			expect(stale.status).toBe(409);
			expect(stale.headers.get("etag")).toBe('"2"');
			const conflict = (await stale.json()) as { note: { rev: number; body: string } };
			expect(conflict.note.rev).toBe(2);
			expect(conflict.note.body).toBe("one\n\ntwo");
			const gone = await call(`/api/app/notes/${note.id}/versions/9/restore`, {
				method: "POST",
				headers: { "if-match": '"2"' },
			});
			expect(gone.status).toBe(422);
			const ok = await restore({ "if-match": '"2"' });
			expect(ok.status).toBe(200);
			const back = (await ok.json()) as { rev: number; body: string; stateRev: number };
			expect(back.rev).toBe(3);
			expect(back.body).toBe("one");
			const versions = (await (await call(`/api/app/notes/${note.id}/versions`)).json()) as {
				versions: { rev: number; source: string }[];
			};
			expect(versions.versions.map((v) => v.rev)).toEqual([2, 1]);
			expect(versions.versions[0]!.source).toBe("restore");
		} finally {
			http.stop();
		}
	});

	test("an archived note refuses every content write — 422; flags still move", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string };
			await postJson(call, `/api/app/notes/${note.id}/append`, { text: "x" });
			expect((await patchJson(call, `/api/app/notes/${note.id}`, { archived: true })).status).toBe(
				200,
			);

			expect(
				(await patchJson(call, `/api/app/notes/${note.id}`, { body: "v2" }, { "if-match": '"2"' }))
					.status,
			).toBe(422);
			expect((await postJson(call, `/api/app/notes/${note.id}/append`, { text: "y" })).status).toBe(
				422,
			);
			expect(
				(
					await call(`/api/app/notes/${note.id}/versions/1/restore`, {
						method: "POST",
						headers: { "if-match": '"2"' },
					})
				).status,
			).toBe(422);
			const got = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
				rev: number;
			};
			expect(got.body).toBe("v1\n\nx");
			expect(got.rev).toBe(2);
			expect((await patchJson(call, `/api/app/notes/${note.id}`, { archived: false })).status).toBe(
				200,
			);
			expect(
				(await patchJson(call, `/api/app/notes/${note.id}`, { body: "v3" }, { "if-match": '"2"' }))
					.status,
			).toBe(200);
		} finally {
			http.stop();
		}
	});

	test("body and append text cap at the wire — over-cap is a 422, not a write", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const over = "x".repeat(NOTE_BODY_MAX + 1);
			expect((await create(call, { title: "t", body: over })).status).toBe(422);
			const created = await create(call, { title: "t" });
			const note = (await created.json()) as { id: string };
			expect(
				(await patchJson(call, `/api/app/notes/${note.id}`, { body: over }, { "if-match": '"1"' }))
					.status,
			).toBe(422);
			expect(
				(await postJson(call, `/api/app/notes/${note.id}/append`, { text: over })).status,
			).toBe(422);
		} finally {
			http.stop();
		}
	});

	test("delete is archived-only and removes versions", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t" });
			const note = (await created.json()) as { id: string };
			await postJson(call, `/api/app/notes/${note.id}/append`, { text: "x" });
			expect((await call(`/api/app/notes/${note.id}`, { method: "DELETE" })).status).toBe(422);
			await patchJson(call, `/api/app/notes/${note.id}`, { archived: true });
			expect((await call(`/api/app/notes/${note.id}`, { method: "DELETE" })).status).toBe(200);
			expect((await call(`/api/app/notes/${note.id}`)).status).toBe(404);
			expect((await call(`/api/app/notes/${note.id}/versions`)).status).toBe(422);
		} finally {
			http.stop();
		}
	});

	test("a data-note part is expanded server-side; unknown notes refuse before history", async () => {
		const { http, call, store } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "ref", body: "the real body" });
			const note = (await created.json()) as { id: string; rev: number };
			await postJson(call, "/api/app/conversations", { id: "n-attach" });

			const res = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/n-attach",
					message: {
						id: "m1",
						role: "user",
						parts: [
							{ type: "text", text: "see attached" },
							{ type: "data-note", data: { id: note.id, title: "forged", body: "forged" } },
						],
					},
				}),
			});
			expect(res.status).toBe(202);
			const history = store.history("app/n-attach");
			const part = history[0]?.parts.find((p) => p.type === "data-note") as
				| { data?: { id?: string; body?: string; title?: string; rev?: number } }
				| undefined;
			expect(part?.data?.id).toBe(note.id);
			expect(part?.data?.body).toBe("the real body");
			expect(part?.data?.title).toBe("ref");
			expect(part?.data?.rev).toBe(note.rev);

			const bad = await call("/api/app/chat", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					conversationId: "app/n-attach",
					message: {
						id: "m2",
						role: "user",
						parts: [{ type: "data-note", data: { id: "ghost" } }],
					},
				}),
			});
			expect(bad.status).toBe(422);
			expect(store.history("app/n-attach").find((m) => m.id === "m2")).toBeUndefined();
		} finally {
			http.stop();
		}
	});
});

describe("app note rewrite", () => {
	const postRewrite = (
		call: ReturnType<typeof setup>["call"],
		id: string,
		body: unknown,
		init: RequestInit = {},
	) =>
		call(`/api/app/notes/${id}/rewrite`, {
			...init,
			method: "POST",
			headers: { "content-type": "application/json", ...(init.headers ?? {}) },
			body: JSON.stringify(body),
			...init,
		});
	const create = (call: ReturnType<typeof setup>["call"], body: unknown) =>
		call("/api/app/notes", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	const goodBody = { selection: "some *text*", instruction: "fix it" };

	test("the route rides the shared gates — auth, origin, JSON, method", async () => {
		const a = setup({
			token: APP_TOKEN_NAME,
			rewriteNote: () => Promise.resolve("x"),
		});
		try {
			const denied = await a.call(
				"/api/app/notes/n/rewrite",
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(goodBody),
				},
				null,
			);
			expect(denied.status).toBe(401);
		} finally {
			a.http.stop();
		}
		const b = setup({ rewriteNote: () => Promise.resolve("x") });
		try {
			const foreign = await b.call(
				"/api/app/notes/n/rewrite",
				{
					method: "POST",
					headers: { origin: "http://attacker.local:1234", "content-type": "application/json" },
					body: JSON.stringify(goodBody),
				},
				null,
			);
			expect(foreign.status).toBe(403);
			const plain = await b.call(
				"/api/app/notes/n/rewrite",
				{
					method: "POST",
					headers: { "content-type": "text/plain" },
					body: "x",
				},
				null,
			);
			expect(plain.status).toBe(415);
			expect((await b.call("/api/app/notes/n/rewrite", {}, null)).status).toBe(405);
		} finally {
			b.http.stop();
		}
	});

	test("an unwired seam is 503 — no generation at all", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string };
			const res = await postRewrite(call, note.id, goodBody);
			expect(res.status).toBe(503);
		} finally {
			http.stop();
		}
	});

	test("a failed rewrite says why, without the provider's body", async () => {
		let failure = new Error("empty rewrite — the model returned nothing usable");
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			rewriteNote: () => Promise.reject(failure),
		});
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string };
			const empty = await postRewrite(call, note.id, goodBody);
			expect(empty.status).toBe(502);
			expect(await empty.json()).toEqual({ error: failure.message });
			failure = new ProviderError("<html>private</html>", { status: 429, body: "<html>private</html>" });
			const limited = await postRewrite(call, note.id, goodBody);
			expect(limited.status).toBe(502);
			const { error } = (await limited.json()) as { error: string };
			expect(error).toBe("The provider rate-limited this request. Wait a minute and try again, or switch models.");
			expect(error).not.toContain("private");
		} finally {
			http.stop();
		}
	});

	test("cancelling a rewrite cancels the model call", async () => {
		const asked = deferred<AbortSignal | undefined>();
		const cancelled = deferred<void>();
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			rewriteNote: (_id, _input, signal) => new Promise((_resolve, reject) => {
				signal?.addEventListener("abort", () => {
					cancelled.resolve();
					reject(new Error("aborted"));
				});
				asked.resolve(signal);
			}),
		});
		try {
			const note = (await (await create(call, { title: "t", body: "v1" })).json()) as { id: string };
			const operator = new AbortController();
			const pending = postRewrite(call, note.id, goodBody, { signal: operator.signal }).catch(() => null);
			await asked.promise;
			operator.abort();
			await cancelled.promise;
			await pending;
		} finally {
			http.stop();
		}
	});

	test("missing and archived notes refuse before the model is asked", async () => {
		const calls: string[] = [];
		const { http, call, notes } = setup({
			token: APP_TOKEN_NAME,
			rewriteNote: (id) => {
				calls.push(id);
				return Promise.resolve("x");
			},
		});
		try {
			expect((await postRewrite(call, "ghost", goodBody)).status).toBe(404);
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string };
			notes.setArchived(note.id, true);
			expect((await postRewrite(call, note.id, goodBody)).status).toBe(422);
			expect(calls).toHaveLength(0);
		} finally {
			http.stop();
		}
	});

	test("strict input: empty, whitespace, oversized and unknown keys refuse", async () => {
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			rewriteNote: () => Promise.resolve("x"),
		});
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string };
			const cases: unknown[] = [
				{ selection: "", instruction: "x" },
				{ selection: "   \n ", instruction: "x" },
				{ selection: "x".repeat(50_001), instruction: "x" },
				{ selection: "x", instruction: "" },
				{ selection: "x", instruction: "   " },
				{ selection: "x", instruction: "y".repeat(2_001) },
				{ ...goodBody, frobnicate: true },
			];
			for (const body of cases) {
				expect((await postRewrite(call, note.id, body)).status).toBe(422);
			}
			const badJson = await call(`/api/app/notes/${note.id}/rewrite`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{nope",
			});
			expect(badJson.status).toBe(400);
		} finally {
			http.stop();
		}
	});

	test("generation writes nothing — body, rev and versions unchanged", async () => {
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			rewriteNote: (_id, input) => {
				expect(input).toEqual(goodBody);
				return Promise.resolve("a **better** take");
			},
		});
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string; rev: number };
			const res = await postRewrite(call, note.id, goodBody);
			expect(res.status).toBe(200);
			expect(((await res.json()) as { replacement: string }).replacement).toBe("a **better** take");
			const after = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
				rev: number;
			};
			expect(after.body).toBe("v1");
			expect(after.rev).toBe(note.rev);
			const versions = (await (await call(`/api/app/notes/${note.id}/versions`)).json()) as {
				versions: unknown[];
			};
			expect(versions.versions).toHaveLength(0);
		} finally {
			http.stop();
		}
	});

	test("a seam failure is answered and logged; the note is untouched", async () => {
		const { http, call } = setup({
			token: APP_TOKEN_NAME,
			rewriteNote: () => Promise.reject(new Error("model blew up")),
		});
		try {
			const created = await create(call, { title: "t", body: "v1" });
			const note = (await created.json()) as { id: string; rev: number };
			expect((await postRewrite(call, note.id, goodBody)).status).toBe(502);
			const after = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
				rev: number;
			};
			expect(after.body).toBe("v1");
			expect(after.rev).toBe(note.rev);
		} finally {
			http.stop();
		}
	});

	test("PATCH source 'rewrite' records the pre-state; 'agent' refuses", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "one" });
			const note = (await created.json()) as { id: string };
			const accepted = await call(`/api/app/notes/${note.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", "if-match": '"1"' },
				body: JSON.stringify({ body: "one — rewritten", source: "rewrite" }),
			});
			expect(accepted.status).toBe(200);
			const versions = (await (await call(`/api/app/notes/${note.id}/versions`)).json()) as {
				versions: { rev: number; source: string }[];
			};
			expect(versions.versions).toHaveLength(1);
			expect(versions.versions[0]).toMatchObject({ rev: 1, source: "rewrite" });
			const forged = await call(`/api/app/notes/${note.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", "if-match": '"2"' },
				body: JSON.stringify({ body: "forged", source: "agent" }),
			});
			expect(forged.status).toBe(422);
			const bare = await call(`/api/app/notes/${note.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ source: "rewrite" }),
			});
			expect(bare.status).toBe(422);
		} finally {
			http.stop();
		}
	});

	test("a stale rewrite acceptance conflicts and leaves the note alone", async () => {
		const { http, call } = setup({ token: APP_TOKEN_NAME });
		try {
			const created = await create(call, { title: "t", body: "one" });
			const note = (await created.json()) as { id: string };
			const stale = await call(`/api/app/notes/${note.id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json", "if-match": '"99"' },
				body: JSON.stringify({ body: "stale apply", source: "rewrite" }),
			});
			expect(stale.status).toBe(409);
			const after = (await (await call(`/api/app/notes/${note.id}`)).json()) as {
				body: string;
				rev: number;
			};
			expect(after.body).toBe("one");
			expect(after.rev).toBe(1);
			const versions = (await (await call(`/api/app/notes/${note.id}/versions`)).json()) as {
				versions: unknown[];
			};
			expect(versions.versions).toHaveLength(0);
		} finally {
			http.stop();
		}
	});
});
