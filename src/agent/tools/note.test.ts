import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openStore } from "../../conversation.ts";
import { appAddress } from "../../conversation-address.ts";
import { setLogFile } from "../../log.ts";
import { noteFence, openNotes } from "../../notes.ts";
import { openSources } from "../../sources.ts";
import { seedLegacyProject, seedLegacyProjectNote } from "../../testkit/legacy-project.ts";
import { zodInputJsonSchema } from "../../tool.ts";
import { policyOf } from "../tool-policy.ts";
import { noteInputSchema, noteTool, type NoteToolDeps } from "./note.ts";
import { useHome } from "../../testkit.ts";
import { localTime } from "../../local-time.ts";

setLogFile("/dev/null");

function setup(): {
	tool: ReturnType<typeof noteTool>;
	deps: NoteToolDeps;
	store: ReturnType<typeof openStore>;
} {
	const home = useHome("goblin-notetool-");
	mkdirSync(join(home, "state"), { recursive: true });
	const store = openStore(join(home, "state", "goblin.sqlite"));
	store.resolve(appAddress("c1"), home);
	const notes = openNotes(store);
	const deps: NoteToolDeps = { notes, conversation: "app/c1" };
	return { tool: noteTool(deps), deps, store };
}

const exec = (t: ReturnType<typeof noteTool>, input: unknown) =>
	// the tool's execute is the boundary under test
	(t as unknown as { execute: (i: unknown) => Promise<unknown> }).execute(input);

describe("note tool input schema", () => {
	test("the provider sees a flat object schema; action dispatches the union", () => {
		const wire = z.toJSONSchema(noteInputSchema);
		expect(wire.type).toBe("object");
		expect(wire.properties?.action).toEqual({
			type: "string",
			enum: ["list", "read", "create", "append", "replace", "replace_range", "archive", "restore"],
		});
		expect(noteInputSchema.safeParse({}).success).toBe(false);
		expect(noteInputSchema.safeParse({ action: "read" }).success).toBe(false);
		expect(noteInputSchema.safeParse({ action: "read", id: "n1" }).success).toBe(true);
		expect(
			noteInputSchema.safeParse({
				action: "replace_range",
				id: "n1",
				edits: [{ start: 0, end: 1, expected: "a", text: "b" }],
			}).success,
		).toBe(true);
		expect(
			noteInputSchema.safeParse({ action: "replace_range", id: "n1", edits: [] }).success,
		).toBe(false);
	});
});

describe("note tool trust", () => {
	const heard = async (tool: ReturnType<typeof noteTool>, input: unknown) => {
		const reads: unknown[] = [];
		const result = await (tool as unknown as {
			execute: (i: unknown, o: { noteRead: (read: unknown) => void }) => Promise<unknown>;
		}).execute(input, { noteRead: (read) => reads.push(read) });
		return { result, reads };
	};

	test("a note made in a clean chat lists and reads as trusted, one made after outside content does not", async () => {
		const { deps, store } = setup();
		const sources = openSources(store.db);
		const tool = noteTool({ ...deps, sources });
		const trusted = { trust: "trusted", origins: [] };
		const made = (await exec(tool, { action: "create", title: "Clean", body: "mine" })) as { note: { id: string } };
		expect((await heard(tool, { action: "list" })).reads).toEqual([trusted]);
		expect((await heard(tool, { action: "read", id: made.note.id })).reads).toEqual([trusted]);

		sources.markConversation("app/c1", ["web:example"]);
		const later = (await exec(tool, { action: "create", title: "Later", body: "theirs" })) as { note: { id: string } };
		expect((await heard(tool, { action: "read", id: later.note.id })).reads).toEqual([
			{ trust: "untrusted", origins: ["web:example"] },
		]);
	});

	test("edit history and diffs are reported as untrusted", async () => {
		const { deps } = setup();
		const note = deps.notes.create({ title: "N", body: "one" }, "app");
		const tool = noteTool({ ...deps, editHistory: true });
		await exec(tool, { action: "append", id: note.id, text: "two", what: "added", reason: "asked" });
		const untrusted = [{ trust: "untrusted", origins: ["note-history:unknown"] }];
		expect((await heard(tool, { action: "history", id: note.id })).reads).toEqual(untrusted);
		const diff = await heard(tool, { action: "diff", id: note.id, rev: 2 });
		expect(diff.reads).toEqual(untrusted);
		const past = await heard(tool, { action: "diff", id: note.id, rev: 2, offset: 5_000 });
		expect(past.result).toEqual({ error: expect.stringContaining("offset exceeds diff length") });
	});
});

describe("note tool actions", () => {
	test("long note pages never carry half of a character pair", async () => {
		const { tool, deps } = setup();
		const body = `${"a".repeat(63_999)}\u{1F600}${"b".repeat(10)}`;
		const note = deps.notes.create({ title: "Long", body }, "app");
		const first = (await exec(tool, { action: "read", id: note.id })) as { content: string };
		expect(first.content.isWellFormed()).toBe(true);
		expect(first.content).toContain("offset=63999 to continue");
		for (const offset of [63_999, 64_000]) {
			const next = (await exec(tool, { action: "read", id: note.id, offset })) as { content: string };
			expect(next.content.isWellFormed()).toBe(true);
			expect(next.content).toContain(`\u{1F600}${"b".repeat(10)}`);
		}
	});

	test("a read that brings back only a refusal does not mark the chat", async () => {
		const { tool, deps } = setup();
		const note = deps.notes.create({ title: "Short", body: "abc" }, "app");
		for (const input of [
			{ action: "read", id: "no-such-note" },
			{ action: "read", id: note.id, offset: 99 },
		]) {
			const reads: unknown[] = [];
			const out = await (tool as unknown as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute(input, {
				toolCallId: "n",
				noteRead: (source: unknown) => reads.push(source),
			});
			expect(out).toHaveProperty("error");
			expect(reads).toEqual([{ trust: "trusted", origins: [] }]);
		}
	});

	test("a fresh chat finds open items beyond the preview and can tick the original list", async () => {
		const { deps, store, tool } = setup();
		const body = ["# Plans", "a".repeat(5000), "- [x] Packed", "- [ ] **Book** a train", "- [ ] Buy tea"].join("\r\n");
		const { note } = await exec(tool, { action: "create", title: "To-do", body }) as { note: { id: string } };
		const chat = store.resolve(appAddress("later"), "/workshop");
		const later = noteTool({ ...deps, conversation: chat.id, editHistory: true });
		expect(await exec(later, { action: "list" })).toMatchObject({
			notes: [{ id: note.id, open: 2, total: 3, next: ["Book a train", "Buy tea"] }],
		});
		await exec(later, {
			action: "replace_range", id: note.id, what: "Booked", reason: "Confirmed",
			edits: [{ expected: "- [ ] **Book** a train", text: "- [x] **Book** a train" }],
		});
		expect(await exec(tool, { action: "list" })).toMatchObject({
			notes: [{ id: note.id, rev: 2, open: 1, total: 3, next: ["Buy tea"] }],
		});
		expect(deps.notes.get(note.id)?.body).toBe(body.replace("[ ]", "[x]"));
	});

	test("fresh chat note tool next strips autolink brackets and keeps URL characters", async () => {
		const { deps, tool } = setup();
		const expected = ["Order from https://example.org/new today", "Star https://example.org/a*b*c today"];
		const plain = deps.notes.create({
			title: "Plain",
			body: "- [ ] Order from https://example.org/new today\n- [ ] Star https://example.org/a*b*c today\n- [x] Double https://example.org/__init__/x today",
		}, "app");
		const saved = deps.notes.create({
			title: "Saved",
			body: "* [ ] Order from <https://example.org/new> today\n* [ ] Star <https://example.org/a*b*c> today\n* [x] Double <https://example.org/__init__/x> today",
		}, "app");
		const out = (await exec(tool, { action: "list" })) as { notes: { id: string; next?: string[] }[] };
		expect(out.notes.find((note) => note.id === plain.id)?.next).toEqual(expected);
		expect(out.notes.find((note) => note.id === saved.id)?.next).toEqual(expected);
	});

	test("fresh chat note tool next keeps emphasized URL labels plain with punctuation", async () => {
		const { deps, tool } = setup();
		const expected = [
			"Order the frames at https://example.org/foo, then call",
			"Buy https://example.org/foo.",
			"See https://example.org/new?",
		];
		const plain = deps.notes.create({
			title: "Plain emphasis",
			body: [
				"- [ ] Order the **frames at https://example.org/foo**, then call",
				"- [ ] **Buy https://example.org/foo**.",
				"- [ ] *See https://example.org/new*?",
				"- [x] ~~Skip https://example.org/old~~: done",
			].join("\n"),
		}, "app");
		const saved = deps.notes.create({
			title: "Saved emphasis",
			body: [
				"* [ ] Order the **frames at <https://example.org/foo>**, then call",
				"* [ ] **Buy <https://example.org/foo>**.",
				"* [ ] ~~Skip <https://example.org/old>~~: done",
			].join("\n"),
		}, "app");
		const tailBody = "* [ ] **Tail <https://example.org/dir/_draft>\\_**";
		const tail = deps.notes.create({
			title: "Saved tail",
			body: tailBody,
		}, "app");
		const out = (await exec(tool, { action: "list" })) as { notes: { id: string; next?: string[] }[] };
		expect(out.notes.find((note) => note.id === plain.id)?.next).toEqual(expected);
		expect(out.notes.find((note) => note.id === saved.id)?.next).toEqual([
			"Order the frames at https://example.org/foo, then call",
			"Buy https://example.org/foo.",
			"Skip https://example.org/old: done",
		]);
		expect(out.notes.find((note) => note.id === tail.id)?.next).toEqual([
			"Tail https://example.org/dir/_draft_",
		]);
		expect(deps.notes.get(tail.id)?.body).toBe(tailBody);
	});

	test("fresh chat note tool next renders emphasized and struck URL labels plain", async () => {
		const { deps, tool } = setup();
		const raw = deps.notes.create({
			title: "Raw styled",
			body: [
				"- [ ] **Buy https://example.org/foo**—today",
				"- [ ] *See https://example.org/dir/a*b*c*…",
				"- [ ] ~~**Skip https://example.org/old**~~;",
			].join("\n"),
		}, "app");
		const savedBody = [
			"* [ ] **Read <https://example.org/done>**'s page",
			"* [ ] **_Send <https://example.org/baz>_**;",
			"* [ ] ~~Buy <https://example.org/dir/a~~b~~c>~~;",
		].join("\n");
		const saved = deps.notes.create({
			title: "Saved styled",
			body: savedBody,
		}, "app");
		const out = (await exec(tool, { action: "list" })) as { notes: { id: string; next?: string[] }[] };
		expect(out.notes.find((note) => note.id === raw.id)?.next).toEqual([
			"Buy https://example.org/foo—today",
			"See https://example.org/dir/a*b*c…",
			"Skip https://example.org/old;",
		]);
		expect(out.notes.find((note) => note.id === saved.id)?.next).toEqual([
			"Read https://example.org/done's page",
			"Send https://example.org/baz;",
			"Buy https://example.org/dir/a~~b~~c;",
		]);
		expect(deps.notes.get(saved.id)?.body).toBe(savedBody);
	});

	test("fresh chat note tool next formats wildcard, archive, unmatched and adjacent styled URLs", async () => {
		const { deps, tool } = setup();
		const cases = [
			["*See <https://example.org/glob/*.js>*—then", "See https://example.org/glob/*.js—then"],
			["*Find <https://example.org/search?q=*&n=1>*…", "Find https://example.org/search?q=*&n=1…"],
			["_Open <https://example.org/a/_/b>_;", "Open https://example.org/a/_/b;"],
			["*Check <https://web.archive.org/web/*/example.org>*;", "Check https://web.archive.org/web/*/example.org;"],
			["Rate *best <https://example.org/glob/*.js> today", "Rate *best https://example.org/glob/*.js today"],
			["**Old <https://example.org/a>**—**new <https://example.org/b>**;", "Old https://example.org/a—new https://example.org/b;"],
			["*<https://example.org/c>*…*<https://example.org/d>*", "https://example.org/c…https://example.org/d"],
			["~~<https://example.org/e>~~—~~<https://example.org/f>~~;", "https://example.org/e—https://example.org/f;"],
			["[~~https://example.org/e~~](https://example.org/e)—[~~https://example.org/f~~](https://example.org/f);", "https://example.org/e—https://example.org/f;"],
		] as const;
		const created = [];
		for (const saved of [true, false]) {
			for (let i = 0; i < cases.length; i += 3) {
				const batch = cases.slice(i, i + 3);
				const body = batch.map(([source]) => `- [ ] ${saved ? source : source.replace(/[<>]/g, "")}`).join("\n");
				const title = `${saved ? "Saved" : "Raw"} links ${i}`;
				const { id } = deps.notes.create({ title, body }, "app");
				created.push({ id, body, expected: batch.map(([, expected]) => expected) });
			}
		}
		const out = (await exec(tool, { action: "list" })) as { notes: { id: string; next?: string[] }[] };
		for (const { id, body, expected } of created) {
			expect(out.notes.find((note) => note.id === id)?.next).toEqual(expected);
			expect(deps.notes.get(id)?.body).toBe(body);
		}
	});

	test("fresh chat note tool next unescapes label punctuation with and without URLs", async () => {
		const { deps, tool } = setup();
		const fixtures: [string, string][] = [
			["Rate \\*best <https://example.org/glob/*.js> today", "Rate *best https://example.org/glob/*.js today"],
			["Rate \\*best https://example.org/glob/*.js today", "Rate *best https://example.org/glob/*.js today"],
			["Rate \\*best frame", "Rate *best frame"],
			["\\_Draft \\*notes\\* \\& more", "_Draft *notes* & more"],
			["[Frame \\*A\\* order](https://example.org/a) after", "Frame *A* order after"],
			["[https://example.org/search?q=a\\&b=c](https://example.org/search?q=a&b=c)", "https://example.org/search?q=a&b=c"],
			["Use `5\\*7` and `C:\\temp` and Rate \\*best", "Use 5\\*7 and C:\\temp and Rate *best"],
		];
		const created = fixtures.map(([label, expected], index) => {
			const body = `- [ ] ${label}`;
			const note = deps.notes.create({ title: `Escaped ${index}`, body }, "app");
			return { note, body, expected };
		});
		const out = (await exec(tool, { action: "list" })) as { notes: { id: string; next?: string[] }[] };
		for (const { note, body, expected } of created) {
			expect(out.notes.find((entry) => entry.id === note.id)?.next).toEqual([expected]);
			expect(deps.notes.get(note.id)?.body).toBe(body);
		}
	});

	test("fresh chat note tool next removes one escape layer from typed backslashes", async () => {
		const { deps, tool } = setup();
		const typedSource = `Delete ${"\\".repeat(3)}*.tmp and C:${"\\".repeat(3)}_old`;
		const typedDisplay = "Delete \\*.tmp and C:\\_old";
		const backSource = `Back up C:${"\\".repeat(2)}temp before Friday`;
		const backDisplay = "Back up C:\\temp before Friday";
		const fixtures = [
			{
				title: "Typed",
				body: `- [ ] ${typedSource}`,
				expected: [typedDisplay],
			},
			{
				title: "Back",
				body: `- [ ] ${backSource}\n  ${backSource}`,
				expected: [backDisplay],
			},
			{
				title: "Consecutive",
				body: `- [ ] Type ${"\\".repeat(4)} twice`,
				expected: [`Type ${"\\".repeat(2)} twice`],
			},
		];
		const created = fixtures.map((fixture) => ({
			...fixture,
			note: deps.notes.create({ title: fixture.title, body: fixture.body }, "app"),
		}));
		const out = (await exec(tool, { action: "list" })) as { notes: { id: string; next?: string[] }[] };
		for (const fixture of created) {
			expect(out.notes.find((note) => note.id === fixture.note.id)?.next).toEqual(fixture.expected);
			expect(deps.notes.get(fixture.note.id)?.body).toBe(fixture.body);
		}
	});

	test("a note preview never ends in half of a character pair", async () => {
		const { tool, deps } = setup();
		deps.notes.create({ title: "Emoji", body: `${"a".repeat(199)}\u{1F600} more` }, "app");
		const out = (await exec(tool, { action: "list" })) as { notes: { preview: string }[] };
		expect(out.notes[0]?.preview.isWellFormed()).toBe(true);
	});

	test("archive puts a note away with its text, and restore brings it back", async () => {
		const { tool, deps } = setup();
		const { id } = deps.notes.create({ title: "Shopping", body: "- milk" });
		const titles = async (input: object) =>
			((await exec(tool, { action: "list", ...input })) as { notes: { title: string }[] }).notes.map(({ title }) => title);
		expect(await exec(tool, { action: "archive", id })).toMatchObject({ archived: true, note: { id } });
		expect(await titles({})).toEqual([]);
		expect(await titles({ archived: true })).toEqual(["Shopping"]);
		expect(await exec(tool, { action: "append", id, text: "- eggs" })).toEqual({ error: "note is archived" });
		expect(await exec(tool, { action: "archive", id })).toMatchObject({ archived: true });
		expect(await exec(tool, { action: "restore", id })).toMatchObject({ archived: false });
		expect(deps.notes.get(id)?.body).toBe("- milk");
		expect(await titles({})).toEqual(["Shopping"]);
	});

	test("partial note writes retain the prior revision's trust", async () => {
		const { deps, store } = setup();
		const sources = openSources(store.db);
		const tool = noteTool({ ...deps, sources });
		const cases = [
			{
				action: "append",
				body: "outside source",
				input: (id: string) => ({ action: "append", id, text: " plus new text" }),
			},
			{
				action: "replace_range",
				body: "outside source",
				input: (id: string) => ({
					action: "replace_range",
					id,
					edits: [{ start: 0, end: 7, expected: "outside", text: "external" }],
				}),
			},
			{
				action: "replace",
				body: "outside source",
				input: (id: string) => ({
					action: "replace",
					id,
					rev: 1,
					body: "new body, kept title",
				}),
			},
			{
				action: "replace",
				body: "outside source",
				input: (id: string) => ({ action: "replace", id, rev: 1, title: "New title, kept body" }),
			},
		] as const;
		for (const item of cases) {
			const note = deps.notes.create({ title: "Outside", body: item.body }, "app");
			await exec(tool, item.input(note.id));
			const updated = deps.notes.get(note.id)!;
			expect(sources.lookup("note", note.id, JSON.stringify({
				id: updated.id,
				title: updated.title,
				rev: updated.rev,
				body: updated.body,
			}))).toEqual({ trust: "untrusted", origins: ["unknown"] });
		}
		store.close();
	});

	test("a full note replacement takes the clean writer's trust", async () => {
		const { deps, store } = setup();
		const sources = openSources(store.db);
		const tool = noteTool({ ...deps, sources });
		const note = deps.notes.create({ title: "Outside", body: "outside source" }, "app");
		await exec(tool, { action: "replace", id: note.id, rev: 1, title: "zzzz", body: "yyyy" });
		const updated = deps.notes.get(note.id)!;
		expect(sources.lookup("note", note.id, JSON.stringify({
			id: updated.id,
			title: updated.title,
			rev: updated.rev,
			body: updated.body,
		}))).toEqual({ trust: "trusted", origins: [] });
		store.close();
	});

	test("a changed app revision is unknown even when its body is unchanged", async () => {
		const { deps, store } = setup();
		const sources = openSources(store.db);
		const tool = noteTool({ ...deps, sources });
		const created = await tool.execute({
			action: "create",
			title: "Before app edit",
			body: "same body",
		}, { toolCallId: "create" }) as { note: { id: string } };
		deps.notes.write(created.note.id, { title: "After app edit" }, "app");
		let observed: { trust: string; origins: string[] } | undefined;
		await tool.execute({ action: "read", id: created.note.id }, {
			toolCallId: "read",
			noteRead: (source) => { observed = source; },
		});
		expect(observed).toEqual({ trust: "untrusted", origins: ["unknown"] });
		store.close();
	});

	test("diff pages keep both sides Unicode-safe even when surrogate pairs are staggered", async () => {
		const { deps } = setup();
		const tool = noteTool({ ...deps, editHistory: true });
		const before = "a" + "😀".repeat(20_000);
		const after = "😎".repeat(20_001);
		const note = deps.notes.create({ title: "Emoji", body: before });
		deps.notes.write(note.id, { body: after }, "app");
		const query = { action: "diff", id: note.id, rev: 2 };
		type DiffPage = {
			body: { before: string; after: string };
			beforeOffset: number;
			afterOffset: number;
			nextOffset: number | null;
		};
		const first = await exec(tool, query) as DiffPage;
		expect(first.body.before).toBe(before.slice(0, 31_999));
		expect(first.body.after).toBe(after.slice(0, 32_000));
		expect(first.nextOffset).toBe(32_000);
		const second = await exec(tool, { ...query, offset: first.nextOffset }) as DiffPage;
		expect(second.beforeOffset).toBe(31_999);
		expect(second.afterOffset).toBe(32_000);
		expect(first.body.before + second.body.before).toBe(before);
		expect(first.body.after + second.body.after).toBe(after);
		expect(second.nextOffset).toBeNull();
	});

	test("bot edit history requires a message and returns attribution and diffs on demand", async () => {
		const { deps } = setup();
		const tool = noteTool({ ...deps, editHistory: true });
		expect(await exec(tool, { action: "create", title: "Fresh", body: "start" })).toMatchObject({
			created: true,
			note: { rev: 1 },
		});
		const reasonOnly = await exec(tool, { action: "create", title: "Reason only", body: "", reason: "Keep this reference" }) as { note: { id: string } };
		expect(await exec(tool, { action: "history", id: reasonOnly.note.id })).toMatchObject({
			edits: [{ what: null, reason: "Keep this reference" }],
		});
		const shared = deps.notes.create({ title: "Reading" });
		deps.notes.batch([shared], { action: "move", owner: { botId: null } });
		const append = { action: "append", id: shared.id, text: "A new book" };
		expect(await exec(tool, { ...append, what: "Added a book" })).toMatchObject({ error: expect.stringContaining("reason") });
		expect(deps.notes.get(shared.id)?.rev).toBe(1);
		expect(await exec(tool, { ...append, what: "Added a book", reason: "The operator asked" })).toMatchObject({ note: { rev: 2 } });
		const history = await exec(tool, { action: "history", id: shared.id });
		expect(history).toMatchObject({ edits: [
			{ rev: 2, what: "Added a book", reason: "The operator asked", author: { botId: "little-goblin" } },
			{ rev: 1, author: "operator" },
		] });
		expect(JSON.stringify(history)).not.toContain("A new book");
		expect(await exec(tool, { action: "history", id: shared.id, before: 2 })).toMatchObject({ edits: [{ rev: 1 }] });
		expect(await exec(tool, { action: "diff", id: shared.id, rev: 2 })).toMatchObject({
			body: { offset: 0, before: "", after: "A new book" },
		});
	});
	test("create/read/append round-trip through the store", async () => {
		const { tool, deps } = setup();
		const created = (await exec(tool, {
			action: "create",
			title: "reading list",
			body: "start here",
		})) as { note: { id: string; rev: number } };
		expect(created.note.rev).toBe(1);
		const read = (await exec(tool, { action: "read", id: created.note.id })) as {
			content: string;
		};
		expect(read.content).toContain(`<note id="${created.note.id}" rev="1"`);
		expect(read.content).toContain("start here");
		const appended = (await exec(tool, {
			action: "append",
			id: created.note.id,
			text: "and then",
		})) as { note: { rev: number } };
		expect(appended.note.rev).toBe(2);
		expect(deps.notes.get(created.note.id)?.body).toBe("start here\n\nand then");
		const versions = deps.notes.listVersions(created.note.id);
		expect(versions[0]?.source).toBe("agent");
		expect(versions[0]?.conversation).toBe("app/c1");
	});

	test("create with its content in the wrong field refuses instead of making an empty note", async () => {
		const { tool, deps } = setup();
		for (const field of ["text", "content", "markdown"]) {
			const sent = noteInputSchema.safeParse({ action: "create", title: "Wifi", [field]: "on the shelf" });
			expect(sent.success ? await exec(tool, sent.data) : { error: sent.error.issues[0]?.message }).toEqual({
				error: expect.stringContaining("create needs the note's text in body"),
			});
		}
		expect(await exec(tool, { action: "create", title: "Wifi", body: "a", text: "b" })).toEqual({
			error: expect.stringContaining("body, not text"),
		});
		for (const field of ["text", "content", "markdown"]) {
			const sent = noteInputSchema.safeParse({ action: "create", title: "Wifi", body: "", [field]: "on the shelf" });
			expect(sent.success).toBe(false);
			expect(sent.success ? "" : sent.error.issues[0]?.message).toContain(`body, not ${field}`);
		}
		expect(noteInputSchema.safeParse({ action: "create", title: "Blank", body: "" }).success).toBe(true);
		const declared = Object.keys((zodInputJsonSchema(noteInputSchema) as { properties: Record<string, unknown> }).properties);
		expect(declared).not.toContain("content");
		expect(declared).not.toContain("markdown");
		expect(noteInputSchema.safeParse({ action: "append", id: "n1", text: "more" }).success).toBe(true);
		expect(deps.notes.list({ limit: 5 })).toEqual([]);
	});

	test("project-era scope inputs parse but cannot create or select a project scope", async () => {
		const { tool, deps, store } = setup();
		const project = seedLegacyProject(store.db, { name: "proj one" });
		seedLegacyProjectNote(store.db, { projectId: project.id, title: "project note" });
		deps.notes.create({ title: "loose note" });
		const legacy = noteTool({ ...deps, legacyDeclaration: true });
		const created = (await exec(legacy, { action: "create", title: "a", body: "", where: "here" })) as {
			note: { id: string };
		};
		expect(deps.notes.get(created.note.id)?.projectId).toBeNull();
		const listed = (await exec(legacy, { action: "list", scope: "here" })) as Record<string, unknown>;
		expect(listed).not.toHaveProperty("scope");
	});

	test("a stale rev comes back as tool output, not a throw", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({ title: "t", body: "one" });
		deps.notes.append(n.id, "two", "agent");
		const out = (await exec(tool, { action: "replace", id: n.id, body: "x", rev: 1 })) as {
			error?: string;
			rev?: number;
		};
		expect(out.error).toContain("rev 2");
		expect(out.rev).toBe(2);
		expect(deps.notes.get(n.id)?.body).toBe("one\n\ntwo");
	});

	test("replace without a rev is refused as invalid arguments — nothing writes", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({ title: "t", body: "keep me" });
		const out = (await exec(tool, { action: "replace", id: n.id, body: "wipe" })) as {
			error?: string;
		};
		expect(out.error).toContain("invalid arguments");
		expect(deps.notes.get(n.id)?.body).toBe("keep me");
		expect(deps.notes.get(n.id)?.rev).toBe(1);
		const bogus = (await exec(tool, { action: "vandalize" })) as { error?: string };
		expect(bogus.error).toContain("invalid arguments");
	});

	test("a malicious title or id can't break out of the fence attributes", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({
			title: `a"><evil x="&amp;" data-q='"`,
			body: "b",
		});
		const out = (await exec(tool, { action: "read", id: n.id })) as { content: string };
		const open = out.content.split("\n", 1)[0]!;
		expect(open).toContain("&quot;");
		expect(open).toContain("&lt;evil");
		expect(open).toContain("&amp;amp;");
		expect(open).not.toContain(`title="a"><evil`);
		expect(open.endsWith(">")).toBe(true);
		expect(noteFence({ id: `x"><`, title: "t", rev: 1, body: "" })).toContain(
			`id="x&quot;&gt;&lt;"`,
		);
	});

	test("replace renames a note without its body, and needs one of the two", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({ title: "Beach", body: "- hat\n" });
		expect(await exec(tool, { action: "replace", id: n.id, title: "Cancun", rev: 1 })).toMatchObject({ note: { title: "Cancun", rev: 2 } });
		expect(deps.notes.get(n.id)?.body).toBe("- hat\n");
		expect(await exec(tool, { action: "replace", id: n.id, rev: 2 })).toEqual({ error: "give body, title or both" });
	});

	test("replace_range applies guarded edits; refusals return the reason", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({ title: "t", body: "hello world" });
		const ok = (await exec(tool, {
			action: "replace_range",
			id: n.id,
			edits: [{ start: 6, end: 11, expected: "world", text: "there" }],
		})) as { note: { body?: string; rev: number } };
		expect(ok.note.rev).toBe(2);
		expect(deps.notes.get(n.id)?.body).toBe("hello there");
		const bad = (await exec(tool, {
			action: "replace_range",
			id: n.id,
			edits: [{ start: 0, end: 5, expected: "nope", text: "x" }],
		})) as { error?: string; rev?: number };
		expect(bad.error).toContain("not in the note");
		expect(deps.notes.get(n.id)?.body).toBe("hello there");
	});

	test("read of a missing note returns an error, not a throw", async () => {
		const { tool } = setup();
		const out = (await exec(tool, { action: "read", id: "nope" })) as { error?: string };
		expect(out.error).toContain("no such note");
	});

	test("a resulting-body size refusal returns actionable output without mutating the note", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({ title: "capped", body: "x".repeat(1_000_000) });
		const out = (await exec(tool, { action: "append", id: n.id, text: "more" })) as {
			error?: string;
		};
		expect(out.error).toContain("note body exceeds 1000000 characters");
		expect(deps.notes.get(n.id)).toEqual(n);
		expect(deps.notes.listVersions(n.id)).toEqual([]);
	});

	test("read neutralizes a literal </note inside the body", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({ title: "t", body: "a </note> b" });
		const out = (await exec(tool, { action: "read", id: n.id })) as { content: string };
		expect(out.content).not.toContain("a </note>");
		expect(out.content).toContain("<\\/note>");
	});

	test("read windows a long body; offset pages and out-of-bounds errors", async () => {
		const { tool, deps } = setup();
		const n = deps.notes.create({ title: "big", body: "y".repeat(70_000) });
		const first = (await exec(tool, { action: "read", id: n.id })) as { content: string };
		expect(first.content).toContain("[Showing chars 0–64000 of 70000");
		expect(first.content).toContain("offset=64000");
		expect(first.content).toContain("in this window has start ");
		expect(first.content).toContain("start 0 + p");
		expect(first.content).not.toContain("y".repeat(64_001));
		const rest = (await exec(tool, { action: "read", id: n.id, offset: 64_000 })) as {
			content: string;
		};
		expect(rest.content).toContain("y".repeat(6000));
		expect(rest.content).toContain("[Showing chars 64000–70000 of 70000");
		expect(rest.content).not.toContain("to continue");
		expect(rest.content).toContain("start 64000 + p");
		const oob = (await exec(tool, { action: "read", id: n.id, offset: 70_001 })) as {
			error?: string;
		};
		expect(oob.error).toContain("beyond end of note (70000 chars)");
		const small = deps.notes.create({ title: "small", body: "tiny" });
		const whole = (await exec(tool, { action: "read", id: small.id })) as { content: string };
		expect(whole.content).toContain("[Showing chars 0–4 of 4.");
		expect(whole.content).toContain("in this window has start ");
	});

	test("list caps at the page size and flags truncation", async () => {
		const { tool, deps } = setup();
		for (let i = 0; i < 205; i++) deps.notes.create({ title: `n${i}` });
		const out = (await exec(tool, { action: "list", scope: "all" })) as {
			notes: unknown[];
			truncated?: boolean;
		};
		expect(out.notes).toHaveLength(200);
		expect(out.truncated).toBe(true);
	});
});

describe("guest exclusion", () => {
	test("note is never mounted on a guest turn", () => {
		expect(policyOf("note").guestChannel).toBe(false);
		expect(policyOf("note").guestSandbox).toBe(false);
	});
});

describe("note tool access by bot", () => {
	test("a bot reaches its own and Global notes; Little Goblin reads bot notes but never edits them", async () => {
		const home = useHome("goblin-notetool-bots-");
		mkdirSync(join(home, "state"), { recursive: true });
		const store = openStore(join(home, "state", "goblin.sqlite"));
		const notes = openNotes(store);
		const convert = (name: string) => {
			const chat = store.resolve(appAddress(name.toLowerCase()), "/workshop");
			const conversion = store.bots.convertSideChat(chat.id, name, 0, () => false);
			if (conversion.kind !== "converted") throw new Error(`conversion ${conversion.kind}`);
			return { chat, bot: conversion.bot };
		};
		const trip = convert("Trip");
		const desk = convert("Desk");
		const goblin = store.resolve(appAddress("goblin"), "/workshop");
		const toolFor = (conversation: string) =>
			noteTool({ notes, conversation, editHistory: true });
		const tripTool = toolFor(trip.chat.id);
		const goblinTool = toolFor(goblin.id);
		const own = notes.create({ title: "Lisbon itinerary", conversation: trip.chat.id }, "agent");
		const other = notes.create({ title: "Desk inbox", body: "secret desk plan", conversation: desk.chat.id }, "agent");
		const local = notes.create({ title: "Reading list", body: "secret reading list" });
		const shared = notes.create({ title: "House rules" });
		notes.batch([{ id: shared.id, stateRev: shared.stateRev }], { action: "move", owner: { botId: null } });
		try {
			for (const scope of ["here", "all"] as const) {
				const listed = await exec(tripTool, { action: "list", scope }) as { notes: Record<string, unknown>[] };
				expect(listed.notes.map(({ title, owner }) => ({ title, owner })).sort((a, b) => String(a.title).localeCompare(String(b.title))))
					.toEqual([{ title: "House rules", owner: "Global" }, { title: "Lisbon itinerary", owner: "Trip" }]);
			}
			const blocked = (id: string) => ({ error: `note ${id} belongs to another bot; this chat can't use it` });
			for (const note of [other, local]) {
				expect(await exec(tripTool, { action: "read", id: note.id })).toEqual(blocked(note.id));
				expect(await exec(tripTool, { action: "history", id: note.id })).toEqual(blocked(note.id));
				expect(await exec(tripTool, { action: "diff", id: note.id, rev: 1 })).toEqual(blocked(note.id));
				expect(await exec(tripTool, { action: "append", id: note.id, text: "x", what: "Added x", reason: "Test" }))
					.toEqual(blocked(note.id));
				for (const edit of [
					{ start: 0, end: 1, expected: "x", text: "y" },
					{ start: 0, end: 1, expected: note.body.slice(0, 1), text: "y" },
					{ start: 0, end: 10_000, expected: "x", text: "y" },
				]) {
					expect(await exec(tripTool, { action: "replace_range", id: note.id, edits: [edit], what: "Probe", reason: "Test" }))
						.toEqual(blocked(note.id));
				}
			}
			expect(await exec(tripTool, { action: "append", id: own.id, text: "Day one", what: "Added day one", reason: "Plan" }))
				.toMatchObject({ note: { rev: 2, owner: "Trip" } });
			expect(await exec(tripTool, { action: "append", id: shared.id, text: "No shoes", what: "Added a rule", reason: "Asked" }))
				.toMatchObject({ note: { rev: 2, owner: "Global" } });

			const all = await exec(goblinTool, { action: "list", scope: "all" }) as { notes: Record<string, unknown>[] };
			expect(all.notes.find(({ id }) => id === other.id)).toMatchObject({ owner: "Desk", readOnly: true });
			expect(all.notes.find(({ id }) => id === local.id)).toMatchObject({ owner: "Little Goblin" });
			expect(all.notes.find(({ id }) => id === local.id)).not.toHaveProperty("readOnly");
			expect(await exec(goblinTool, { action: "read", id: other.id })).toMatchObject({ note: { owner: "Desk", readOnly: true } });
			expect(await exec(goblinTool, { action: "history", id: own.id })).toMatchObject({
				edits: [{ rev: 2, author: { botId: trip.bot.id, name: "Trip" } }, { rev: 1 }],
			});
			expect(await exec(goblinTool, { action: "append", id: other.id, text: "x", what: "Added x", reason: "Test" }))
				.toEqual({ error: `note ${other.id} belongs to Desk; this chat can read it but not edit it` });
			expect(await exec(goblinTool, { action: "archive", id: other.id }))
				.toEqual({ error: `note ${other.id} belongs to Desk; this chat can read it but not edit it` });
			expect(notes.get(other.id)?.archivedAt).toBeNull();
			expect(await exec(goblinTool, { action: "append", id: local.id, text: "Dune", what: "Added a book", reason: "Asked" }))
				.toMatchObject({ note: { rev: 2 } });

			notes.batch([{ id: local.id, stateRev: notes.get(local.id)!.stateRev }], { action: "move", owner: { botId: desk.bot.id } });
			expect(await exec(goblinTool, { action: "append", id: local.id, text: "Emma", what: "Added a book", reason: "Asked" }))
				.toEqual({ error: `note ${local.id} belongs to Desk; this chat can read it but not edit it` });
			expect(notes.get(local.id)?.rev).toBe(2);
			expect(notes.get(other.id)?.rev).toBe(1);
		} finally {
			store.close();
		}
	});
});

test("note times read in the operator's zone", async () => {
	const { tool, deps, store } = setup();
	const note = deps.notes.create({ title: "Year end", body: "x" }, "app");
	const when = localTime(deps.notes.get(note.id)!.updatedAt);
	expect(await exec(tool, { action: "read", id: note.id })).toMatchObject({ note: { updated: when } });
	expect(await exec(tool, { action: "list" })).toMatchObject({ notes: [{ updated: when }] });
	store.close();
});
