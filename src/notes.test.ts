import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { log, setLogFile } from "./log.ts";
import { LITTLE_GOBLIN_NOTE_OWNER } from "./note-owner.ts";
import { openStore, type ConversationStore } from "./conversation.ts";
import { appAddress } from "./conversation-address.ts";
import {
	ensureNotesSchema,
	NOTE_BODY_MAX,
	NoteConflictError,
	NoteInputError,
	NoteRangeError,
	type NoteRangeEdit,
	noteFence,
	openNotes,
	type NoteStore,
} from "./notes.ts";
import { seedLegacyProject, seedLegacyProjectNote } from "./testkit/legacy-project.ts";
import { useHome } from "./testkit.ts";

// $GOBLIN_HOME resolves per call — the domain sees the tmp layout.
setLogFile("/dev/null");

function setup(): {
	store: ConversationStore;
	notes: NoteStore;
	clock: { t: Date };
} {
	const home = useHome("goblin-notes-test-");
	mkdirSync(join(home, "state"), { recursive: true });
	const clock = { t: new Date("2026-10-10T12:00:00.000Z") };
	const store = openStore(join(home, "state", "goblin.sqlite"));
	const notes = openNotes(store, { now: () => clock.t });
	return { store, notes, clock };
}

describe("the write path", () => {
	test("the resulting body limit guards every write and rolls back combined patches", () => {
		const { notes } = setup();
		const body = "x".repeat(1_000_000);
		expect(() => notes.create({ title: "too big", body: `${body}x` })).toThrow(NoteInputError);
		const n = notes.create({ title: "capped", body });
		expect(() => notes.append(n.id, "more", "agent")).toThrow(NoteInputError);
		expect(() => notes.write(n.id, { body: `${body}x` }, "agent")).toThrow(NoteInputError);
		expect(() =>
			notes.replaceRanges(n.id, [{ start: 0, end: 0, expected: "", text: "more" }]),
		).toThrow(NoteInputError);
		expect(() => notes.patch(n.id, { body: `${body}x`, pinned: true }, "app")).toThrow(
			NoteInputError,
		);
		expect(notes.get(n.id)).toEqual(n);
		expect(notes.listVersions(n.id)).toEqual([]);
	});

	test("legacy oversized notes can be renamed or reduced but never grown", () => {
		const { store, notes } = setup();
		const n = notes.create({ title: "legacy" });
		const body = "x".repeat(1_000_006);
		store.db.run("UPDATE notes SET body_md = ? WHERE id = ?", [body, n.id]);
		const renamed = notes.write(n.id, { title: "renamed", body }, "app");
		expect(renamed.title).toBe("renamed");
		expect(() => notes.append(n.id, "more", "append")).toThrow(NoteInputError);
		const reduced = notes.write(n.id, { body: body.slice(1) }, "app");
		expect(reduced.body.length).toBe(1_000_005);
		expect(() => notes.write(n.id, { body }, "agent")).toThrow(NoteInputError);
		const small = notes.write(n.id, { body: "small" }, "app");
		expect(small.body).toBe("small");
		const version = notes.listVersions(n.id)[0]!;
		expect(notes.getVersion(n.id, version.rev)!.body.length).toBeGreaterThan(1_000_000);
		expect(() => notes.restore(n.id, version.rev, small.rev)).toThrow(NoteInputError);
		expect(notes.get(n.id)).toEqual(small);
	});

	test("restoring content the note already has does not log a restore", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "same" });
		notes.write(n.id, { body: "other" }, "agent");
		notes.write(n.id, { body: "same" }, "agent");
		const info = spyOn(log, "info");
		try {
			const current = notes.get(n.id)!;
			expect(notes.restore(n.id, 1, current.rev).rev).toBe(current.rev);
			const messages = info.mock.calls.map((c) => c[0]);
			expect(messages).not.toContain("note restored");
			expect(messages).toContain("note restore changed nothing");
		} finally {
			info.mockRestore();
		}
	});

	test("agent/append/restore writes version every time", () => {
		const { notes } = setup();
		const n = notes.create({ title: "groceries", body: "milk" });
		notes.append(n.id, "eggs", "agent", "app/c1");
		notes.append(n.id, "bread", "append");
		const beforeRestore = notes.get(n.id)!;
		notes.restore(n.id, 1, beforeRestore.rev);
		const versions = notes.listVersions(n.id);
		expect(versions.map((v) => v.rev)).toEqual([3, 2, 1]);
		expect(versions.map((v) => v.source)).toEqual(["restore", "append", "agent"]);
		expect(notes.getVersion(n.id, 3)!.body).toBe(beforeRestore.body);
		expect(versions[2]!.conversation).toBe("app/c1");
		expect(versions[2]!.bytes).toBe(4); // "milk"
		const v1 = notes.getVersion(n.id, 1)!;
		expect(v1.body).toBe("milk");
		expect(v1.title).toBe("groceries");
	});

	test("app writes coalesce: same-session saves record one version", () => {
		const { notes, clock } = setup();
		const n = notes.create({ title: "draft" });
		notes.write(n.id, { body: "one" }, "app");
		clock.t = new Date(clock.t.getTime() + 5_000);
		notes.write(n.id, { body: "two" }, "app");
		clock.t = new Date(clock.t.getTime() + 5_000);
		notes.write(n.id, { body: "three" }, "app");
		expect(notes.get(n.id)!.rev).toBe(4);
		const versions = notes.listVersions(n.id);
		expect(versions).toHaveLength(1);
		expect(versions[0]!.rev).toBe(1);
		expect(versions[0]!.source).toBe("app");
	});

	test("an app write after an agent write versions; one after the gap versions again", () => {
		const { notes, clock } = setup();
		const n = notes.create({ title: "draft", body: "start" });
		notes.append(n.id, "agent touched", "agent");
		notes.write(n.id, { body: "edit one" }, "app");
		notes.write(n.id, { body: "edit two" }, "app");
		expect(notes.listVersions(n.id)).toHaveLength(2);
		// Past the 10-minute gap the next app save versions again even
		// though the session source is still app.
		clock.t = new Date(clock.t.getTime() + 11 * 60_000);
		notes.write(n.id, { body: "edit three" }, "app");
		expect(notes.listVersions(n.id)).toHaveLength(3);
	});

	test("a no-op write bumps nothing and versions nothing", () => {
		const { notes } = setup();
		const n = notes.create({ title: "same", body: "text" });
		const again = notes.write(n.id, { title: "same", body: "text" }, "agent");
		expect(again.rev).toBe(1);
		expect(notes.listVersions(n.id)).toHaveLength(0);
	});

	test("expectedRev conflict throws the current note", () => {
		const { notes } = setup();
		const n = notes.create({ title: "shared" });
		notes.write(n.id, { body: "v2" }, "app");
		try {
			notes.write(n.id, { body: "stale" }, "app", { expectedRev: 1 });
			expect.unreachable();
		} catch (err) {
			expect(err).toBeInstanceOf(NoteConflictError);
			expect((err as NoteConflictError).note.rev).toBe(2);
			expect((err as NoteConflictError).note.body).toBe("v2");
		}
		expect(notes.get(n.id)!.body).toBe("v2");
		const ok = notes.write(n.id, { body: "v3" }, "app", { expectedRev: 2 });
		expect(ok.rev).toBe(3);
	});

	test("versions prune past the newest 100", () => {
		const { notes } = setup();
		const n = notes.create({ title: "long" });
		for (let i = 0; i < 105; i++) notes.append(n.id, `entry ${i}`, "agent");
		const versions = notes.listVersions(n.id);
		expect(versions).toHaveLength(100);
		expect(versions[0]!.rev).toBe(105);
		expect(versions[99]!.rev).toBe(6);
	});

	test.each([
		["- [ ] rice\n- [x] beans\n", "- [ ] olive oil\n", "- [ ] rice\n- [x] beans\n- [ ] olive oil\n"],
		["1. one\n2. two", "3. three", "1. one\n2. two\n3. three"],
		["- rice", "\n- olive oil", "- rice\n- olive oil"],
		["- rice", "Buy it on Friday.", "- rice\n\nBuy it on Friday."],
		["A paragraph.", "- rice", "A paragraph.\n\n- rice"],
		["-5 degrees", "-6 degrees", "-5 degrees\n\n-6 degrees"],
		["", "- rice", "- rice"],
		["- rice\r\n", "\r\n- olive oil\r\n", "- rice\r\n- olive oil\r\n"],
		["- rice\r\n\r\n", "- olive oil", "- rice\r\n- olive oil"],
		["One.\r\nTwo.", "Three.", "One.\r\nTwo.\r\n\r\nThree."],
		["- [ ] coffee\n  ground, medium roast", "- [ ] milk", "- [ ] coffee\n  ground, medium roast\n- [ ] milk"],
		["1. one\n   more\n   still more\n", "2. two", "1. one\n   more\n   still more\n2. two"],
		["- coffee\r\n  ground", "- milk", "- coffee\r\n  ground\r\n- milk"],
		["- coffee\n  ground\n\nA note.", "- milk", "- coffee\n  ground\n\nA note.\n\n- milk"],
		["Notes\n  indented aside", "- rice", "Notes\n  indented aside\n\n- rice"],
		["- coffee\n  ground", "Buy it.", "- coffee\n  ground\n\nBuy it."],
	])("append to %j joins lists without a blank line and keeps paragraphs apart", (body, text, expected) => {
		const { notes } = setup();
		const n = notes.create({ title: "Shopping", body });
		expect(notes.append(n.id, text, "agent").body).toBe(expected);
	});

	test("the body cap is enforced at the store — create, write, and accreting appends", () => {
		const { notes } = setup();
		const over = "x".repeat(NOTE_BODY_MAX + 1);
		expect(() => notes.create({ title: "t", body: over })).toThrow(NoteInputError);
		const n = notes.create({ title: "t" });
		expect(() => notes.write(n.id, { body: over }, "app")).toThrow(NoteInputError);
		// An append crossing the cap in aggregate refuses the same way —
		// versioning amplifies every byte.
		const almost = "y".repeat(NOTE_BODY_MAX - 4);
		notes.write(n.id, { body: almost }, "agent");
		expect(() => notes.append(n.id, "z".repeat(10), "agent")).toThrow(NoteInputError);
		expect(notes.get(n.id)!.body).toBe(almost);
	});

	test("the write log and the refusal log count characters, the unit the cap uses", () => {
		const { notes } = setup();
		const info = spyOn(log, "info");
		try {
			const n = notes.create({ title: "t", body: "é" });
			notes.write(n.id, { body: "éé" }, "app");
			expect(info).toHaveBeenCalledWith(
				"note write",
				expect.objectContaining({ charsBefore: 1, charsAfter: 2 }),
			);
			expect(() => notes.write(n.id, { body: "é".repeat(NOTE_BODY_MAX + 1) }, "app")).toThrow(
				NoteInputError,
			);
			expect(info).toHaveBeenCalledWith(
				"note body size refused",
				expect.objectContaining({ chars: NOTE_BODY_MAX + 1, previousChars: 2, maxChars: NOTE_BODY_MAX }),
			);
		} finally {
			info.mockRestore();
		}
	});

	test("an archived note is read-only — every content door refuses, unarchive lifts it", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "x" });
		notes.append(n.id, "more", "agent"); // leaves a version to attempt restoring
		notes.setArchived(n.id, true);
		for (const attempt of [
			() => notes.write(n.id, { body: "y" }, "app"),
			() => notes.append(n.id, "y", "append"),
			() => notes.replaceRanges(n.id, [{ start: 0, end: 1, expected: "x", text: "y" }]),
			() => notes.restore(n.id, 1, 2),
		]) {
			expect(attempt).toThrow(NoteInputError);
			expect(attempt).toThrow(/archived/);
		}
		expect(notes.get(n.id)!.body).toBe("x\n\nmore");
		// Flags bypass write() — unarchive lifts read-only.
		notes.setArchived(n.id, false);
		expect(notes.write(n.id, { body: "y" }, "app").body).toBe("y");
	});
});

describe("append to a table", () => {
	test("a new row joins the table it follows", () => {
		const { notes } = setup();
		const table = "| day | km |\n| --- | --- |\n| Mon | 4 |";
		const n = notes.create({ title: "runs", body: `${table}\n` });
		expect(notes.append(n.id, "| Tue | 5 |", "agent").body).toBe(`${table}\n| Tue | 5 |`);
		expect(notes.append(n.id, "That is all.", "agent").body).toBe(`${table}\n| Tue | 5 |\n\nThat is all.`);
		const crlf = notes.create({ title: "crlf", body: "| a |\r\n| - |\r\n" });
		expect(notes.append(crlf.id, "| 1 |", "agent").body).toBe("| a |\r\n| - |\r\n| 1 |");
		const fresh = notes.create({ title: "intro", body: "The runs:" });
		expect(notes.append(fresh.id, "| a |\n| - |", "agent").body).toBe("The runs:\n\n| a |\n| - |");
	});
});

describe("titles", () => {
	test("a rename to blanks refuses, as a blank new note does", () => {
		const { notes } = setup();
		const n = notes.create({ title: "Shopping", body: "milk" });
		expect(() => notes.write(n.id, { title: "   " }, "agent")).toThrow("note title is empty");
		expect(notes.get(n.id)).toEqual(n);
		expect(notes.write(n.id, { title: "  Groceries \n" }, "agent").title).toBe("Groceries");
	});
});

describe("replaceRanges", () => {
	test("a note with Windows line breaks takes an edit written with plain ones", () => {
		const { notes } = setup();
		const n = notes.create({ title: "crlf", body: "one\r\ntwo\r\nthree\r\n" });
		expect(notes.replaceRanges(n.id, [{ expected: "two\nthree", text: "2\n3\n4" }]).body).toBe("one\r\n2\r\n3\r\n4\r\n");
		expect(notes.replaceRanges(n.id, [{ expected: "one\r\n2", text: "1\r\ntwo" }]).body).toBe("1\r\ntwo\r\n3\r\n4\r\n");
		const mixed = notes.create({ title: "mixed", body: "a\nb\r\nc" });
		expect(notes.replaceRanges(mixed.id, [{ expected: "a\nb", text: "a\nB" }]).body).toBe("a\nB\r\nc");
	});

	test("an insertion with nothing to guard it refuses, so a changed note is not split apart", () => {
		const { notes } = setup();
		const n = notes.create({ title: "moving", body: "hello" });
		notes.write(n.id, { body: "xxhello" }, "app");
		for (const edit of [
			{ start: 5, end: 5, expected: "", text: " inserted" },
			{ start: 5, expected: "", text: " inserted" },
			{ start: 7, expected: "", text: " inserted" },
		]) {
			expect(() => notes.replaceRanges(n.id, [edit])).toThrow("put the text next to");
		}
		expect(notes.get(n.id)?.body).toBe("xxhello");
		expect(notes.replaceRanges(n.id, [{ start: 0, expected: "", text: "top " }]).body).toBe("top xxhello");
	});
	test("multiple edits apply back-to-front", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "alpha beta gamma" });
		const out = notes.replaceRanges(n.id, [
			{ start: 0, end: 5, expected: "alpha", text: "ALPHA" },
			{ start: 11, end: 16, expected: "gamma", text: "GAMMA" },
		]);
		expect(out.body).toBe("ALPHA beta GAMMA");
		expect(out.rev).toBe(2);
		expect(notes.getVersion(n.id, 1)!.body).toBe("alpha beta gamma");
	});

	test("overlap, missing or repeated text, and a blind insert refuse with nothing written", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "abcdef ab" });
		const cases: NoteRangeEdit[][] = [
			[
				{ start: 0, end: 3, expected: "abc", text: "x" },
				{ start: 2, end: 4, expected: "cd", text: "y" },
			],
			[{ expected: "abc", text: "x" }, { expected: "cd", text: "y" }],
			[{ expected: "def", text: "x" }, { expected: "xyz", text: "x" }],
			[{ start: 0, end: 3, expected: "xyz", text: "x" }],
			[{ expected: "ab", text: "x" }],
			[{ start: 1, end: 3, expected: "ab", text: "x" }],
			[{ start: -1, end: 2, expected: "ab", text: "x" }],
			[{ expected: "", text: "x" }],
			[{ start: 0, end: 3, expected: "", text: "x" }],
			[{ start: 10, expected: "", text: "x" }],
		];
		for (const edits of cases) {
			try {
				notes.replaceRanges(n.id, edits);
				expect.unreachable();
			} catch (err) {
				expect(err).toBeInstanceOf(NoteRangeError);
				expect((err as NoteRangeError).rev).toBe(1);
			}
		}
		expect(notes.get(n.id)!.body).toBe("abcdef ab");
		expect(notes.listVersions(n.id)).toHaveLength(0);
	});

	test("text that is in the note once needs no offset, and a wrong offset is refused with where the text is", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "- milk\n- eggs\n- bread\n" });
		const edit = (edits: NoteRangeEdit[]) => notes.replaceRanges(n.id, edits).body;
		expect(edit([{ expected: "- eggs\n", text: "" }])).toBe("- milk\n- bread\n");
		expect(edit([{ expected: "- milk\n", text: "- milk\n- eggs\n" }, { expected: "bread", text: "rye bread" }]))
			.toBe("- milk\n- eggs\n- rye bread\n");
		expect(() => edit([{ start: 3, end: 99, expected: "- rye bread\n", text: "" }]))
			.toThrow("edit 0: expected text is not at start 3; it is at 14 — re-read the note, then give the right start or leave start out");
		expect(edit([{ start: 14, expected: "- rye bread\n", text: "" }])).toBe("- milk\n- eggs\n");
		expect(edit([{ start: 0, end: 13, expected: "- milk\n- eggs\n", text: "" }])).toBe("");
		expect(edit([{ expected: "", text: "- tea\n" }])).toBe("- tea\n");
	});

	test("a start that no longer points at the text never lands on another copy", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "foo target\nnoise\nfoo other" });
		notes.replaceRanges(n.id, [{ expected: "foo target\n", text: "" }]);
		for (const stale of [{ start: 0, expected: "foo", text: "X" }, { start: 0, end: 3, expected: "foo", text: "X" }]) {
			expect(() => notes.replaceRanges(n.id, [stale])).toThrow("expected text is not at start 0; it is at 6");
		}
		expect(notes.get(n.id)?.body).toBe("noise\nfoo other");
	});

	test("repeated text names its places, and start picks one", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "ab ab ab" });
		expect(() => notes.replaceRanges(n.id, [{ expected: "ab", text: "x" }]))
			.toThrow("edit 0: expected text is in the note more than once, at 0, 3, 6 — add more of the text around it, or give one of these as start");
		expect(notes.replaceRanges(n.id, [{ start: 3, expected: "ab", text: "x" }]).body).toBe("ab x ab");
		const many = notes.create({ title: "many", body: "a".repeat(100_000) });
		expect(() => notes.replaceRanges(many.id, [{ expected: "a", text: "x" }])).toThrow("8, 9 and more —");
	});

	test("offsets are UTF-16 indices — an emoji before the edit shifts by two", () => {
		const { notes } = setup();
		// "😀" is one visible char, two UTF-16 units.
		const n = notes.create({ title: "t", body: "😀 tail" });
		const out = notes.replaceRanges(n.id, [{ start: 2, end: 7, expected: " tail", text: " HEAD" }]);
		expect(out.body).toBe("😀 HEAD");
	});
});

describe("search and scope", () => {
	test("word-start note search finds groceries", () => {
		const { notes } = setup();
		const note = notes.create({ title: "Weekly groceries" });
		const list = (filter: Parameters<NoteStore["list"]>[0]) => notes.list({ ...filter, wordStart: true });
		expect(list({ q: "groc" }).map((row) => row.id)).toEqual([note.id]);
		expect(list({ q: "week groc" }).map((row) => row.id)).toEqual([note.id]);
		expect(list({ q: '"groc"' }).map((row) => row.id)).toEqual([note.id]);
		expect(list({ q: "groc*" }).map((row) => row.id)).toEqual([note.id]);
		expect(list({ q: "oceri" })).toEqual([]);
		expect(list({ q: "+++" })).toEqual([]);
		expect(list({ q: '""' })).toEqual([]);
		expect(list({ q: "" }).map((row) => row.id)).toEqual([note.id]);
		expect(list({ q: "groc", limit: 0 })).toEqual([]);
		expect(list({ q: "groc", owner: { botId: null } })).toEqual([]);
		expect(list({ q: "groc", reachableBy: "other" })).toEqual([]);
		notes.setArchived(note.id, true);
		expect(list({ q: "groc" })).toEqual([]);
		expect(list({ q: "groc", archived: true }).map((row) => row.id)).toEqual([note.id]);
	});

	test("FTS finds by title and body, and reflects updates and deletes", () => {
		const { notes } = setup();
		const n = notes.create({ title: "packing list", body: "passport adapter" });
		const other = notes.create({ title: "ideas", body: "nothing to see" });
		const found = (q: string) => notes.list({ q }).map((s) => s.id);
		expect(found("packing")).toEqual([n.id]);
		expect(found("adapter")).toEqual([n.id]);
		expect(found("nothing")).toEqual([other.id]);
		notes.write(n.id, { body: "toothbrush only" }, "app");
		expect(found("adapter")).toEqual([]);
		expect(found("toothbrush")).toEqual([n.id]);
		notes.setArchived(n.id, true);
		notes.delete(n.id);
		expect(found("toothbrush")).toEqual([]);
	});

	test("word-start note search follows the words as written in titles and bodies", () => {
		const { notes, store } = setup();
		try {
			const row = notes.create({ title: "Reading list", body: "Running route" });
			const hits = (q: string) => notes.list({ q, wordStart: true }).map(({ id }) => id);
			for (const q of ["read", "readi", "readin", "reading", "run", "runni", "running"]) {
				expect(hits(q)).toEqual([row.id]);
			}
			for (const q of ["readings", "runs", "eadin", "unnin"]) {
				expect(hits(q)).toEqual([]);
			}
			expect(notes.list({ q: "runs" }).map(({ id }) => id)).toEqual([row.id]);
		} finally {
			store.close();
		}
	});

	test("word-start search backfills an old database and follows later writes after reopening", () => {
		const path = join(useHome("goblin-notes-upgrade-"), "notes.sqlite");
		const legacy = new Database(path);
		try {
			legacy.exec(`
				CREATE TABLE notes (
					id TEXT PRIMARY KEY, project_id TEXT, title TEXT NOT NULL, body_md TEXT NOT NULL,
					rev INTEGER NOT NULL, last_source TEXT NOT NULL, pinned_at TEXT,
					archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
				);
				CREATE VIRTUAL TABLE notes_fts USING fts5(
					title, body_md, content='notes', content_rowid='rowid', tokenize='porter'
				);
				INSERT INTO notes (id, title, body_md, rev, last_source, created_at, updated_at)
				VALUES ('existing', 'Reading list', 'Running route', 7, 'app', 'a', 'a');
				INSERT INTO notes_fts(notes_fts) VALUES('rebuild');
			`);
		} finally {
			legacy.close();
		}

		const store = openStore(path);
		let created: string;
		try {
			const notes = openNotes(store);
			expect(notes.list({ q: "readin", wordStart: true })).toMatchObject([{ id: "existing", rev: 7 }]);
			expect(notes.list({ q: "runs" })).toMatchObject([{ id: "existing", rev: 7 }]);
			notes.write("existing", { body: "Hiking route" }, "app");
			expect(notes.list({ q: "runni", wordStart: true })).toEqual([]);
			expect(notes.list({ q: "hikin", wordStart: true })).toMatchObject([{ id: "existing", rev: 8 }]);
			notes.setArchived("existing", true);
			notes.delete("existing");
			created = notes.create({ title: "Reading again" }).id;
		} finally {
			store.close();
		}

		const reopened = openStore(path);
		try {
			const notes = openNotes(reopened);
			expect(notes.list({ q: "readin", wordStart: true }).map(({ id }) => id)).toEqual([created]);
			expect(notes.list({ q: "hikin", wordStart: true })).toEqual([]);
			expect(notes.list({ q: "read" }).map(({ id }) => id)).toEqual([created]);
		} finally {
			reopened.close();
		}
	});

	test("a query that strips to nothing matches nothing — never the full list", () => {
		const { notes } = setup();
		notes.create({ title: "packing list", body: "passport adapter" });
		notes.create({ title: "ideas", body: "nothing to see" });
		const found = (q: string) => notes.list({ q }).map((s) => s.id);
		// Punctuation-only input quotes into a real (empty) FTS match;
		// whitespace- and quote-only input strips to no terms — both
		// must read "no hits", never degrade to the unfiltered list.
		expect(found("+++")).toEqual([]);
		expect(found("   ")).toEqual([]);
		expect(found('""')).toEqual([]);
		expect(found("packing")).toHaveLength(1);
	});

	test("legacy project rows stay readable; loose, archived shelf, pinned-first ordering", () => {
		const { notes, store } = setup();
		const p = seedLegacyProject(store.db, { name: "Trip" });
		const inProject = seedLegacyProjectNote(store.db, { projectId: p.id, title: "trip notes" });
		const loose = notes.create({ title: "loose note" });
		const archived = notes.create({ title: "old" });
		notes.setArchived(archived.id, true);
		notes.setPinned(loose.id, true);
		expect(notes.get(inProject.id)?.projectId).toBe(p.id);
		// Pinned floats above the fresher row.
		notes.write(inProject.id, { body: "fresher" }, "app");
		expect(notes.list().map((s) => s.id)).toEqual([loose.id, inProject.id]);
		expect(notes.list({ archived: true }).map((s) => s.id)).toEqual([archived.id]);
	});

	test("lists overflow checklist candidates in top-list order and skips false or archived matches", () => {
		const { notes, clock } = setup();
		const at = (h: number) => {
			clock.t = new Date(`2026-10-10T${String(h).padStart(2, "0")}:00:00.000Z`);
		};
		at(12);
		const plain = notes.create({ title: "plain", body: "ordinary text" });
		at(11);
		const open = notes.create({ title: "open", body: "- [ ] open item" });
		at(10);
		const done = notes.create({ title: "done", body: "- [x] done item" });
		at(9);
		const fenced = notes.create({ title: "fenced", body: "```\n- [ ] example\n```" });
		at(8);
		const archived = notes.create({ title: "archived", body: "- [ ] archived item" });
		notes.setArchived(archived.id, true);
		at(7);
		const tiedPlain = notes.create({ title: "tied plain", body: "plain tie" });
		const tiedOpen = notes.create({ title: "tied open", body: "- [ ] tied open" });
		const tiedDone = notes.create({ title: "tied done", body: "- [X] tied done" });
		at(6);
		const pinned = notes.create({ title: "pinned", body: "pinned plain" });
		notes.setPinned(pinned.id, true);

		expect(notes.list({ limit: 1000 }).map((note) => note.id)).toEqual([
			pinned.id, plain.id, open.id, done.id, fenced.id, tiedPlain.id, tiedOpen.id, tiedDone.id,
		]);
		expect(notes.list({ limit: 3 }).map((note) => note.id)).toEqual([pinned.id, plain.id, open.id]);
		expect(notes.listChecklists(3).map((note) => note.id)).toEqual([
			done.id, tiedOpen.id, tiedDone.id,
		]);
		expect(notes.listChecklists(0).map((note) => note.id)).toEqual([
			open.id, done.id, tiedOpen.id, tiedDone.id,
		]);
		expect(notes.listChecklists(3)[0]?.checklist).toEqual({ total: 1, open: 0, items: [] });
		expect(notes.listChecklists(3)[1]?.checklist).toMatchObject({ total: 1, open: 1 });
		expect(notes.listChecklists(8)).toEqual([]);
		const top = notes.list({ limit: 3 }).map((note) => note.id);
		const overflow = notes.listChecklists(3).map((note) => note.id);
		expect(new Set([...top, ...overflow]).size).toBe(top.length + overflow.length);
	});
});

describe("flags, moves, and delete", () => {
	test("repeating a flag or a move that already holds changes nothing", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "x" });
		const pinned = notes.setPinned(n.id, true);
		expect(notes.setPinned(n.id, true)).toEqual(pinned);
		expect(notes.setArchived(n.id, false)).toEqual(pinned);
		notes.batch([notes.get(n.id)!], { action: "move", owner: { botId: null } });
		const moved = notes.get(n.id)!;
		notes.batch([moved], { action: "move", owner: { botId: null } });
		expect(notes.get(n.id)).toEqual(moved);
		expect(moved.stateRev).toBe(pinned.stateRev + 1);
	});

	test("pin/archive/move never bump rev or write versions — state_rev moves", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "x" });
		notes.setPinned(n.id, true);
		notes.setArchived(n.id, true);
		notes.setArchived(n.id, false);
		notes.batch([notes.get(n.id)!], { action: "move", owner: { botId: null } });
		const after = notes.get(n.id)!;
		expect(after.rev).toBe(1);
		expect(after.stateRev).toBe(5); // one accepted mutation each
		expect(after.botId).toBeNull();
		expect(notes.listVersions(n.id)).toHaveLength(0);
	});

	test("delete only archives-first, and removes its versions", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "x" });
		notes.append(n.id, "more", "agent");
		expect(() => notes.delete(n.id)).toThrow(NoteInputError);
		notes.setArchived(n.id, true);
		notes.delete(n.id);
		expect(notes.get(n.id)).toBeNull();
		// Versions went with it — the row is gone, not dangling.
		expect(() => notes.listVersions(n.id)).toThrow(NoteInputError);
	});
});

describe("checklist chat and state_rev guards", () => {
	test("last_chat records app chats, clears on non-app agent writes and moves, and survives manual edits", () => {
		const { notes, store } = setup();
		const chat = store.resolve(appAddress("chat"), "/workshop");
		const other = store.resolve(appAddress("other"), "/workshop");
		const note = notes.create(
			{ title: "To-do", body: "- [ ] a", conversation: chat.id },
			"agent",
		);
		expect(note.lastChat).toBe(chat.id);
		expect(notes.append(note.id, "- [ ] b", "agent", other.id).lastChat).toBe(other.id);
		expect(notes.patch(note.id, { body: "- [x] b" }, "app").lastChat).toBe(other.id);
		expect(notes.write(note.id, { body: "- [x] b" }, "app").lastChat).toBe(other.id);
		expect(notes.append(note.id, "- [ ] c", "agent", "dm:7")).not.toHaveProperty("lastChat");
		expect(notes.write(note.id, { body: "- [x] c" }, "agent", { conversation: chat.id }).lastChat).toBe(chat.id);
		notes.batch([notes.get(note.id)!], { action: "move", owner: { botId: null } });
		expect(notes.get(note.id)).not.toHaveProperty("lastChat");
		const telegram = notes.create(
			{ title: "Telegram", body: "- [ ] t", conversation: "dm:7" },
			"agent",
		);
		expect(telegram).not.toHaveProperty("lastChat");
	});

	test("state_rev guarded combined pin and content patch is fresh, while stale flags refuse untouched", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "- [ ] a" });
		const saved = notes.patch(n.id, { body: "- [x] a", pinned: true }, "app", {
			expectedRev: n.rev,
			expectedStateRev: n.stateRev,
		});
		expect(saved.body).toBe("- [x] a");
		expect(saved.pinnedAt).not.toBeNull();
		expect(saved.rev).toBe(2);
		expect(saved.stateRev).toBe(3);
		expect(() =>
			notes.patch(n.id, { body: "- [ ] a", archived: true, pinned: false }, "app", {
				expectedRev: saved.rev,
				expectedStateRev: 1,
			}),
		).toThrow(NoteConflictError);
		const staleCombined = notes.get(n.id)!;
		expect(staleCombined.body).toBe("- [x] a");
		expect(staleCombined.pinnedAt).not.toBeNull();
		expect(staleCombined.archivedAt).toBeNull();
		expect(staleCombined.rev).toBe(2);
		expect(staleCombined.stateRev).toBe(3);
		expect(() =>
			notes.patch(n.id, { pinned: false }, "app", { expectedStateRev: 1 }),
		).toThrow(NoteConflictError);
		expect(notes.get(n.id)?.pinnedAt).not.toBeNull();
		expect(notes.get(n.id)?.stateRev).toBe(3);
		const freshFlag = notes.patch(n.id, { pinned: false }, "app", { expectedStateRev: 3 });
		expect(freshFlag.pinnedAt).toBeNull();
		expect(freshFlag.rev).toBe(2);
		expect(freshFlag.stateRev).toBe(4);
	});

	test("state_rev expectedStateRev rejects a move without a content bump and keeps the body", () => {
		const { notes } = setup();
		const n = notes.create({ title: "To-do", body: "- [ ] a" });
		notes.batch([n], { action: "move", owner: { botId: null } });
		const moved = notes.get(n.id)!;
		expect(moved.rev).toBe(1);
		expect(moved.stateRev).toBe(2);
		try {
			notes.write(n.id, { body: "- [x] a" }, "app", { expectedRev: 1, expectedStateRev: 1 });
			expect.unreachable();
		} catch (err) {
			expect(err).toBeInstanceOf(NoteConflictError);
			expect((err as NoteConflictError).note.stateRev).toBe(2);
			expect((err as NoteConflictError).note.body).toBe("- [ ] a");
		}
		expect(notes.get(n.id)?.body).toBe("- [ ] a");
		expect(notes.get(n.id)?.rev).toBe(1);
		expect(() =>
			notes.patch(n.id, { body: "- [x] a", pinned: true }, "app", {
				expectedRev: 1,
				expectedStateRev: 1,
			}),
		).toThrow(NoteConflictError);
		expect(notes.get(n.id)?.pinnedAt).toBeNull();
		expect(notes.get(n.id)?.body).toBe("- [ ] a");
		const saved = notes.patch(n.id, { body: "- [x] a" }, "app", {
			expectedRev: 1,
			expectedStateRev: 2,
		});
		expect(saved.body).toBe("- [x] a");
		expect(saved.rev).toBe(2);
		expect(saved.stateRev).toBe(3);
	});

	test("an old database gains state_rev, bot_id and last_chat idempotently", () => {
		const home = useHome();
		mkdirSync(join(home, "state"), { recursive: true });
		const db = new Database(join(home, "state", "goblin.sqlite"));
		try {
			db.run(`CREATE TABLE notes (
				id TEXT PRIMARY KEY,
				project_id TEXT,
				title TEXT NOT NULL,
				body_md TEXT NOT NULL DEFAULT '',
				rev INTEGER NOT NULL DEFAULT 1,
				last_source TEXT NOT NULL DEFAULT 'app',
				pinned_at TEXT,
				archived_at TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`);
			db.run(
				`INSERT INTO notes (id, title, body_md, rev, last_source, created_at, updated_at)
				 VALUES ('n-old', 'old', 'x', 3, 'app', 'a', 'a')`,
			);
			ensureNotesSchema(db);
			ensureNotesSchema(db);
			const row = db
				.query<{ rev: number; state_rev: number; bot_id: string; last_chat: string | null }, []>(
					"SELECT rev, state_rev, bot_id, last_chat FROM notes WHERE id = 'n-old'",
				)
				.get()!;
			expect(row.rev).toBe(3);
			expect(row.state_rev).toBe(1);
			expect(row.bot_id).toBe(LITTLE_GOBLIN_NOTE_OWNER);
			expect(row.last_chat).toBeNull();
		} finally {
			db.close();
		}
	});
});

describe("the state_rev ordering token", () => {
	test("flags advance only state_rev; content writes advance both counters", () => {
		const { notes, clock } = setup();
		const n = notes.create({ title: "t", body: "x" });
		expect(n.stateRev).toBe(1);
		// rev, updated_at, and the version list see none of the flag
		// flips.
		notes.setPinned(n.id, true);
		notes.setArchived(n.id, true);
		notes.setArchived(n.id, false);
		notes.batch([notes.get(n.id)!], { action: "move", owner: { botId: null } });
		const flagged = notes.get(n.id)!;
		expect(flagged.rev).toBe(1);
		expect(flagged.stateRev).toBe(5);
		expect(flagged.updatedAt).toBe(n.updatedAt);
		expect(notes.listVersions(n.id)).toHaveLength(0);
		clock.t = new Date(clock.t.getTime() + 5_000);
		const written = notes.write(n.id, { body: "v2" }, "app");
		expect(written.rev).toBe(2);
		expect(written.stateRev).toBe(6);
		expect(written.updatedAt).not.toBe(flagged.updatedAt);
		expect(notes.list({ owner: { botId: null } })[0]!.stateRev).toBe(written.stateRev);
	});

	test("a refused combined patch rolls the flags AND the token back", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "x" });
		expect(() =>
			notes.patch(n.id, { pinned: true, body: "v2" }, "app", { expectedRev: 99 }),
		).toThrow(NoteConflictError);
		const after = notes.get(n.id)!;
		expect(after.rev).toBe(1);
		expect(after.stateRev).toBe(1);
		expect(after.pinnedAt).toBeNull();
	});

	test("content and archive commit together; editing an archived note rolls flags back", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "x" });
		const archived = notes.patch(n.id, { body: "v2", archived: true }, "app", {
			expectedRev: n.rev,
		});
		expect(archived).toEqual(notes.get(n.id)!);
		expect(archived.body).toBe("v2");
		expect(archived.rev).toBe(2);
		expect(archived.stateRev).toBe(3);
		expect(archived.archivedAt).not.toBeNull();
		expect(() =>
			notes.patch(n.id, { body: "v3", archived: false, pinned: true }, "app", {
				expectedRev: archived.rev,
			}),
		).toThrow("archived");
		expect(notes.get(n.id)).toEqual(archived);
		expect(notes.listVersions(n.id)).toHaveLength(1);
	});

	test("a stale restore conflicts and writes nothing; the current rev advances", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "one" });
		notes.append(n.id, "two", "agent");
		notes.append(n.id, "three", "agent");
		const before = notes.get(n.id)!;
		expect(() => notes.restore(n.id, 1, 2)).toThrow(NoteConflictError);
		expect(notes.get(n.id)!).toEqual(before);
		expect(notes.listVersions(n.id)).toHaveLength(2);
		const ok = notes.restore(n.id, 1, 3);
		expect(ok.rev).toBe(4);
		expect(ok.stateRev).toBe(4);
		expect(ok.body).toBe("one");
	});

	test("an old database gains the state revision and Little Goblin owner idempotently", () => {
		const home = useHome();
		mkdirSync(join(home, "state"), { recursive: true });
		const db = new Database(join(home, "state", "goblin.sqlite"));
		try {
			// The pre-migration shape: no state_rev, a row already written.
			db.run(`CREATE TABLE notes (
				id TEXT PRIMARY KEY,
				project_id TEXT,
				title TEXT NOT NULL,
				body_md TEXT NOT NULL DEFAULT '',
				rev INTEGER NOT NULL DEFAULT 1,
				last_source TEXT NOT NULL DEFAULT 'app',
				pinned_at TEXT,
				archived_at TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			)`);
			db.run(
				`INSERT INTO notes (id, title, body_md, rev, last_source, created_at, updated_at)
				 VALUES ('n-old', 'old', 'x', 3, 'app', 'a', 'a')`,
			);
			ensureNotesSchema(db);
			// A second pass must not re-alter or clobber the value.
			ensureNotesSchema(db);
			const row = db
				.query<{ rev: number; state_rev: number; bot_id: string }, []>(
					"SELECT rev, state_rev, bot_id FROM notes WHERE id = 'n-old'",
				)
				.get()!;
			expect(row.rev).toBe(3);
			expect(row.state_rev).toBe(1);
			expect(row.bot_id).toBe(LITTLE_GOBLIN_NOTE_OWNER);
		} finally {
			db.close();
		}
	});
});

describe("noteFence", () => {
	test("only a genuine closing fence is neutralized — lookalike operator text survives verbatim", () => {
		const fenced = noteFence({
			id: "i",
			title: "t",
			rev: 1,
			body: "<notebook>x</notebook> and </notes> stay whole; </note> and </NOTE> close nothing",
		});
		// Operator text that merely shares the fence-closer's prefix must
		// reach the model exactly as stored (body_md is what the model reads).
		expect(fenced).toContain("<notebook>x</notebook> and </notes> stay whole");
		// A real closer in the body still can't close the fence, any case.
		expect(fenced).toContain("<\\/note> and <\\/NOTE> close nothing");
		// Exactly one unescaped closer remains: the fence's own.
		expect(fenced.match(/<\/note>/g)).toHaveLength(1);
		expect(fenced.endsWith("\n</note>")).toBe(true);
	});

	test("whitespace before > is still a closer — `</note >` and `</note\n>` close nothing", () => {
		const fenced = noteFence({
			id: "i",
			title: "t",
			rev: 1,
			body: "</note > and </note\n> close nothing",
		});
		// XML end tags tolerate whitespace before `>` — those spellings
		// must not slip past the escape and end the fence early.
		expect(fenced).toContain("<\\/note > and <\\/note\n> close nothing");
		expect(fenced.endsWith("\n</note>")).toBe(true);
	});
});

describe("corrupt stored columns", () => {
	test("a bogus last_source enum value throws naming the column", () => {
		const { store, notes } = setup();
		const n = notes.create({ title: "corrupt enum", body: "body" });
		store.db.run("UPDATE notes SET last_source = 'bogus' WHERE id = ?", [n.id]);
		expect(() => notes.get(n.id)).toThrow(/notes\.last_source/);
		store.close();
	});

	test("a malformed title_change JSON shape throws naming the column", () => {
		const { store, notes } = setup();
		const n = notes.create({ title: "before", body: "one" });
		notes.write(n.id, { title: "after", body: "two" }, "agent");
		store.db.run("UPDATE note_edits SET title_change = ? WHERE note_id = ?", [
			'{"before":1,"after":"x"}',
			n.id,
		]);
		expect(() => notes.getEdit(n.id, 2)).toThrow(/notes\.title_change/);
		store.close();
	});
});

describe("what a person sees of a note", () => {
	test("a long edit history pages fifty at a time, without repeating or losing one", () => {
		const { notes } = setup();
		const n = notes.create({ title: "log", body: "0" });
		for (let i = 1; i <= 55; i++) notes.write(n.id, { body: String(i) }, "agent");
		const first = notes.listEdits(n.id);
		expect(first.edits).toHaveLength(50);
		const rest = notes.listEdits(n.id, first.before ?? undefined);
		expect(rest.before).toBeNull();
		expect([...first.edits, ...rest.edits].map((edit) => edit.rev)).toEqual(
			Array.from({ length: 56 }, (_, i) => 56 - i),
		);
	});

	test("a version's size is counted in bytes, the same in the list and alone", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "žluť 😀" });
		notes.write(n.id, { body: "plain" }, "agent");
		expect(notes.listVersions(n.id)[0]?.bytes).toBe(11);
		expect(notes.getVersion(n.id, 1)?.bytes).toBe(11);
	});

	test("a new note's name loses the blanks around it", () => {
		const { notes } = setup();
		expect(notes.create({ title: "  Groceries \n" }).title).toBe("Groceries");
	});

	test("a note moved out of an old project shows in its new owner's list", () => {
		const { notes, store } = setup();
		const project = seedLegacyProject(store.db, { name: "Trip" });
		const old = seedLegacyProjectNote(store.db, { projectId: project.id, title: "trip notes" });
		notes.batch([notes.get(old.id)!], { action: "move", owner: { botId: null } });
		expect(notes.list({ owner: { botId: null } }).map((s) => s.id)).toEqual([old.id]);
		expect(notes.get(old.id)?.projectId).toBeNull();
	});
});

describe("what an edit says changed", () => {
	test("a repeated letter typed again is still reported as added", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "aa" });
		notes.write(n.id, { body: "aaa" }, "agent");
		expect(notes.getEdit(n.id, 2)?.body).toEqual({ offset: 2, before: "", after: "a" });
	});

	test("swapping one emoji for another never reports half of one", () => {
		const { notes } = setup();
		const n = notes.create({ title: "t", body: "go 🈀 now" });
		notes.write(n.id, { body: "go 😀 now" }, "agent");
		expect(notes.getEdit(n.id, 2)?.body).toEqual({ offset: 3, before: "🈀", after: "😀" });
		notes.write(n.id, { body: "go 😃 now" }, "agent");
		expect(notes.getEdit(n.id, 3)?.body).toEqual({ offset: 3, before: "😀", after: "😃" });
	});
});
