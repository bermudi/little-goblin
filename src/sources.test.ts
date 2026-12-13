import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ensureSourcesSchema, openSources } from "./sources.ts";

function database(): Database {
	const db = new Database(":memory:");
	db.run(`
		CREATE TABLE conversations (
			id TEXT PRIMARY KEY,
			outside_mark_seq INTEGER,
			outside_mark_origins TEXT,
			sources_tracked INTEGER NOT NULL DEFAULT 0
		)
	`);
	db.run("CREATE TABLE events (conversation_id TEXT, seq INTEGER)");
	db.run("INSERT INTO conversations(id, sources_tracked) VALUES ('clean', 1), ('legacy', 0), ('outside', 1)");
	ensureSourcesSchema(db);
	return db;
}

describe("source records", () => {
	test("review trusts only the reviewed bytes and changed prompt bytes are unknown", () => {
		const db = database();
		try {
			const sources = openSources(db);
			sources.recordReviewed("prompt", "USER.md", "first version");
			expect(sources.lookup("prompt", "USER.md", "first version")).toEqual({
				trust: "trusted",
				origins: ["operator-review"],
			});
			expect(sources.lookup("prompt", "USER.md", "changed version")).toEqual({
				trust: "untrusted",
				origins: ["unknown"],
			});
		} finally {
			db.close();
		}
	});

	test("writes inherit the conversation mark and legacy history stays unknown", () => {
		const db = database();
		try {
			const sources = openSources(db);
			sources.recordWrite("file", "/tmp/clean.txt", "clean bytes", "clean");
			expect(sources.lookup("file", "/tmp/clean.txt", "clean bytes").trust).toBe("trusted");
			sources.markConversation("clean", ["web:example.test"]);
			sources.recordWrite("file", "/tmp/tainted.txt", "tainted bytes", "clean");
			expect(sources.lookup("file", "/tmp/tainted.txt", "tainted bytes")).toEqual({
				trust: "untrusted",
				origins: ["web:example.test"],
			});
			expect(openSources(db).lookup("file", "/tmp/tainted.txt", "changed outside goblin").trust)
				.toBe("untrusted");
			expect(openSources(db).lookup("file", "/tmp/clean.txt", "changed outside goblin")).toEqual({
				trust: "untrusted",
				origins: ["unknown"],
			});
			expect(sources.historyTrusted("legacy", 1)).toBe(false);
		} finally {
			db.close();
		}
	});

	test("partial writes inherit prior trust and combine source origins", () => {
		const db = database();
		try {
			const sources = openSources(db);
			sources.recordPartialWrite("file", "/tmp/unknown.txt", "outside plus local", "outside", "clean");
			expect(sources.lookup("file", "/tmp/unknown.txt", "outside plus local")).toEqual({
				trust: "untrusted",
				origins: ["unknown"],
			});
			sources.markConversation("outside", ["mail"]);
			sources.recordWrite("note", "n1", "untrusted old note", "outside");
			sources.recordPartialWrite("note", "n1", "untrusted old note plus local", "untrusted old note", "clean");
			expect(sources.lookup("note", "n1", "untrusted old note plus local")).toEqual({
				trust: "untrusted",
				origins: ["mail"],
			});
			sources.recordReviewed("file", "/tmp/trusted.txt", "trusted old");
			sources.recordPartialWrite("file", "/tmp/trusted.txt", "trusted old plus local", "trusted old", "clean");
			expect(sources.lookup("file", "/tmp/trusted.txt", "trusted old plus local")).toEqual({
				trust: "trusted",
				origins: ["operator-review"],
			});
			sources.markConversation("clean", ["mail"]);
			sources.recordPartialWrite("file", "/tmp/trusted.txt", "trusted old plus remote", "trusted old", "clean");
			expect(sources.lookup("file", "/tmp/trusted.txt", "trusted old plus remote")).toEqual({
				trust: "untrusted",
				origins: ["operator-review", "mail"],
			});
		} finally {
			db.close();
		}
	});

	test("marks survive a new store wrapper while an unmarked row stays unmarked", () => {
		const db = database();
		try {
			const first = openSources(db);
			first.markConversation("clean", ["mail"]);
			const restarted = openSources(db);
			expect(restarted.isMarked("clean")).toBe(true);
			expect(restarted.originsOf("clean")).toEqual(["mail"]);
			expect(restarted.isMarked("legacy")).toBe(false);
		} finally {
			db.close();
		}
	});

	test("history before a mark is trusted; the mark sequence and later rows are not", () => {
		const db = database();
		try {
			db.run("INSERT INTO events(conversation_id, seq) VALUES ('clean', 4)");
			const sources = openSources(db);
			sources.markConversation("clean", ["attachment"]);
			expect(sources.historyTrusted("clean", 3)).toBe(true);
			expect(sources.historyTrusted("clean", 4)).toBe(false);
			expect(sources.historyTrusted("clean", 5)).toBe(false);
		} finally {
			db.close();
		}
	});

	test("origin overflow keeps the mark and repeated origins do not rewrite it", () => {
		const db = database();
		try {
			const sources = openSources(db);
			sources.markConversation("clean", Array.from({ length: 100 }, (_, i) => `origin-${i}`));
			const first = db.query<{ value: number }, []>("SELECT total_changes() AS value").get()!.value;
			sources.markConversation("clean", ["origin-0"]);
			const second = db.query<{ value: number }, []>("SELECT total_changes() AS value").get()!.value;
			expect(second).toBe(first);
			expect(() => sources.markConversation("clean", ["origin-overflow-test"])).not.toThrow();
			expect(sources.isMarked("clean")).toBe(true);
			expect(sources.originsOf("clean")).toHaveLength(100);
			expect(sources.originsOf("clean")).toContain("origin-overflow");
			expect(() => sources.markConversation("clean", ["x".repeat(501)])).not.toThrow();
			expect(sources.isMarked("clean")).toBe(true);
		} finally {
			db.close();
		}
	});
});
