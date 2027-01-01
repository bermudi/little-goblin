import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ensureSourcesSchema, openPublicGrantWriter, openSources, sha256 } from "./sources.ts";

function database(): Database {
	const db = new Database(":memory:");
	db.run(`
		CREATE TABLE conversations (
			id TEXT PRIMARY KEY,
			outside_mark_seq INTEGER,
			outside_mark_origins TEXT,
			sources_tracked INTEGER NOT NULL DEFAULT 0,
			epoch INTEGER NOT NULL DEFAULT 0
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

	test("shipped bytes are trusted under the shipped origin and changed bytes are unknown", () => {
		const db = database();
		try {
			const sources = openSources(db);
			sources.recordShipped("file", "/app/skills/feed/feed.html", "release bytes");
			expect(sources.lookup("file", "/app/skills/feed/feed.html", "release bytes")).toEqual({
				trust: "trusted",
				origins: ["shipped"],
			});
			expect(sources.lookup("file", "/app/skills/feed/feed.html", "release bytes ")).toEqual({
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

	test("accessOf derives private-action, private-analysis, and public from durable state", () => {
		const db = database();
		try {
			const sources = openSources(db);
			const grants = openPublicGrantWriter(db);
			expect(sources.accessOf("clean")).toEqual({ kind: "private-action" });
			sources.markConversation("clean", ["mail"]);
			expect(sources.accessOf("clean")).toEqual({ kind: "private-analysis", origins: ["mail"] });
			grants.insert({
				conversationId: "legacy",
				parentConversationId: "clean",
				brief: "look up widgets",
				briefSeq: 7,
				parentEpoch: 0,
				createdAt: "2026-01-01T00:00:00.000Z",
			});
			expect(sources.accessOf("legacy")).toEqual({
				kind: "public",
				active: true,
				parentConversationId: "clean",
				briefSha256: sha256("look up widgets"),
				briefSeq: 7,
			});
			sources.markConversation("legacy", ["public-brief"]);
			expect(sources.accessOf("legacy")).toMatchObject({ kind: "public", active: true });
			grants.revoke("legacy", "2026-01-01T01:00:00.000Z");
			expect(sources.accessOf("legacy")).toMatchObject({ kind: "public", active: false });
		} finally {
			db.close();
		}
	});

	test("deleting the child or its parent revokes the grant permanently", () => {
		const db = database();
		try {
			const sources = openSources(db);
			const grants = openPublicGrantWriter(db);
			const at = "2026-01-01T00:00:00.000Z";
			grants.insert({
				conversationId: "outside",
				parentConversationId: "clean",
				brief: "brief",
				briefSeq: 1,
				parentEpoch: 0,
				createdAt: at,
			});
			expect(sources.accessOf("outside")).toMatchObject({ kind: "public", active: true });
			db.run("DELETE FROM conversations WHERE id = 'outside'");
			expect(sources.accessOf("outside")).toMatchObject({ kind: "public", active: false });
			db.run("INSERT INTO conversations(id, sources_tracked) VALUES ('outside', 1)");
			expect(sources.accessOf("outside")).toMatchObject({ kind: "public", active: false });
			expect(sources.admitPublic("outside", 1)).toBe(false);
			expect(grants.release("outside", at)).toBe(false);
			grants.insert({
				conversationId: "legacy",
				parentConversationId: "clean",
				brief: "brief2",
				briefSeq: 2,
				parentEpoch: 0,
				createdAt: at,
			});
			expect(sources.accessOf("legacy")).toMatchObject({ kind: "public", active: true });
			db.run("DELETE FROM conversations WHERE id = 'clean'");
			expect(sources.accessOf("legacy")).toMatchObject({ kind: "public", active: false });
		} finally {
			db.close();
		}
	});

	test("public admission is one released, unrevoked, correctly sequenced claim", () => {
		const db = database();
		try {
			const sources = openSources(db);
			const grants = openPublicGrantWriter(db);
			const at = "2026-01-01T00:00:00.000Z";
			grants.insert({ conversationId: "clean", parentConversationId: "legacy", brief: "b1", briefSeq: 5, parentEpoch: 0, createdAt: at });
			expect(sources.admitPublic("clean", 5)).toBe(false);
			expect(grants.release("clean", at)).toBe(true);
			expect(grants.release("clean", at)).toBe(false);
			expect(sources.admitPublic("clean", 6)).toBe(false);
			expect(sources.admitPublic("clean", 5)).toBe(true);
			expect(sources.admitPublic("clean", 5)).toBe(false);
			grants.insert({ conversationId: "legacy", parentConversationId: "clean", brief: "b2", briefSeq: 3, parentEpoch: 0, createdAt: at });
			grants.revoke("legacy", at);
			expect(grants.release("legacy", at)).toBe(false);
			expect(sources.admitPublic("legacy", 3)).toBe(false);
			grants.insert({ conversationId: "outside", parentConversationId: "clean", brief: "b3", briefSeq: 4, parentEpoch: 99, createdAt: at });
			expect(grants.release("outside", at)).toBe(false);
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

test("a long origin is cut without splitting an emoji", () => {
	const db = database();
	try {
		const sources = openSources(db);
		sources.markConversation("clean", [`${"x".repeat(484)}🙂${"y".repeat(100)}`]);
		const [origin = ""] = sources.originsOf("clean");
		expect(origin.isWellFormed()).toBe(true);
		expect(origin.length).toBeLessThanOrEqual(500);
		expect(origin).toEndWith("[truncated]");
	} finally {
		db.close();
	}
});

describe("trust never comes back by itself", () => {
	function open(run: (sources: ReturnType<typeof openSources>, db: Database) => void): void {
		const db = database();
		try {
			run(openSources(db), db);
		} finally {
			db.close();
		}
	}

	test("bytes written by a marked chat stay untrusted when a clean chat writes them again", () => {
		open((sources) => {
			sources.markConversation("outside", ["web:first"]);
			sources.recordWrite("file", "a", "bytes", "outside");
			sources.recordWrite("file", "a", "bytes", "clean");
			expect(sources.lookup("file", "a", "bytes")).toEqual({ trust: "untrusted", origins: ["web:first"] });
			sources.recordWrite("file", "a", "prior", "clean");
			sources.recordPartialWrite("file", "a", "bytes", "prior", "clean");
			expect(sources.lookup("file", "a", "bytes")).toEqual({ trust: "untrusted", origins: ["web:first"] });
		});
	});

	test("one untrusted version makes the whole name untrusted", () => {
		open((sources) => {
			sources.recordWrite("memory", "m", "clean version", "clean");
			sources.markConversation("outside", ["mail"]);
			sources.recordWrite("memory", "m", "outside version", "outside");
			sources.recordWrite("memory", "m", "newer clean version", "clean");
			expect(sources.lookupKey("memory", "m")).toEqual({ trust: "untrusted", origins: ["mail"] });
		});
	});

	test("an operator review clears bytes that were untrusted", () => {
		open((sources) => {
			sources.markConversation("outside", ["mail"]);
			sources.recordWrite("note", "n", "text", "outside");
			sources.recordReviewed("note", "n", "text");
			expect(sources.lookup("note", "n", "text")).toEqual({ trust: "trusted", origins: ["operator-review"] });
		});
	});

	test("a second mark keeps the first position and adds the new origin", () => {
		open((sources, db) => {
			db.run("INSERT INTO events(conversation_id, seq) VALUES ('clean', 4)");
			sources.markConversation("clean", ["mail"]);
			db.run("INSERT INTO events(conversation_id, seq) VALUES ('clean', 9)");
			sources.markConversation("clean", ["web:later"]);
			expect(sources.originsOf("clean")).toEqual(["mail", "web:later"]);
			expect(sources.historyTrusted("clean", 4)).toBe(false);
		});
	});

	test("marking a chat that does not exist fails loudly", () => {
		open((sources) => {
			expect(() => sources.markConversation("missing", ["mail"])).toThrow("conversation not found");
		});
	});

	test("a public lookup cannot be released or admitted after it lost its grant", () => {
		open((sources, db) => {
			const grants = openPublicGrantWriter(db);
			const grant = { parentConversationId: "clean", brief: "b", parentEpoch: 0, createdAt: "2026-01-01T00:00:00.000Z" };
			grants.insert({ ...grant, conversationId: "outside", briefSeq: 1 });
			expect(grants.release("outside", "2026-01-01T00:00:00.000Z")).toBe(true);
			grants.revoke("outside", "2026-01-01T01:00:00.000Z");
			grants.revoke("outside", "2026-01-02T00:00:00.000Z");
			expect(sources.admitPublic("outside", 1)).toBe(false);
			expect(db.query("SELECT revoked_at FROM public_grants").get()).toEqual({
				revoked_at: "2026-01-01T01:00:00.000Z",
			});
			grants.insert({ ...grant, conversationId: "legacy", briefSeq: 1 });
			db.run("UPDATE public_grants SET brief_seq = NULL WHERE conversation_id = 'legacy'");
			expect(grants.release("legacy", "2026-01-01T00:00:00.000Z")).toBe(false);
		});
	});
});
