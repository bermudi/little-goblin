import { expect, test } from "bun:test";
import { join } from "node:path";
import { openStore } from "./conversation.ts";
import { Runtime } from "./runtime.ts";
import { PendingInputs } from "./pending-input.ts";
import { sdkScript } from "./testkit/turn-script-sdk.ts";
import { useHome } from "./testkit.ts";

test("pending inputs list in admission order and take removes one row", () => {
	const store = openStore(join(useHome("goblin-pending-input-"), "state.sqlite"));
	try {
		store.resolve({ kind: "app", appId: "pending-test", chatId: 0, threadId: 0 }, "/unused");
		const pending = new PendingInputs(store.db);
		const first = pending.add("app/pending-test", {
			id: "first",
			role: "user",
			parts: [{ type: "text", text: "first" }],
		}, "steer", 1_700_000_000_000);
		const second = pending.add("app/pending-test", {
			id: "second",
			role: "user",
			parts: [{ type: "text", text: "second" }],
		}, "followUp", 1_700_000_000_001);
		expect(first.createdAt).toBe("2023-11-14T22:13:20.000Z");
		expect(second.createdAt).toBe("2023-11-14T22:13:20.001Z");
		expect(pending.list("app/pending-test").map((row) => row.id)).toEqual([first.id, second.id]);
		expect(pending.take("app/pending-test", first.id)).toEqual(first);
		expect(pending.take("app/pending-test", first.id)).toBeNull();
		expect(pending.list("app/pending-test")).toEqual([second]);
	} finally {
		store.close();
	}
});

test("a row left by a crash lists as notSent and never enters history", () => {
	const dbPath = join(useHome("goblin-pending-crash-"), "state.sqlite");
	{
		const store = openStore(dbPath);
		store.resolve({ kind: "app", appId: "crash-test", chatId: 0, threadId: 0 }, "/unused");
		const pending = new PendingInputs(store.db);
		pending.add(
			"app/crash-test",
			{ id: "stranded", role: "user", parts: [{ type: "text", text: "still mine" }] },
			"followUp",
		);
		store.close();
	}
	const store = openStore(dbPath);
	try {
		const script = sdkScript();
		const runtime = new Runtime({
			engines: script.engines,
			store,
			buildStep: () => script.step(),
		});
		runtime.mount({ makeTools: () => ({}) });
		expect(runtime.listPending("app/crash-test")).toEqual([
			expect.objectContaining({
				message: expect.objectContaining({ id: "stranded" }),
				status: "notSent",
			}),
		]);
		expect(store.history("app/crash-test")).toEqual([]);
	} finally {
		store.close();
	}
});

test("a failed history append rolls the pending-row delete back with it", () => {
	const store = openStore(join(useHome("goblin-pending-rollback-"), "state.sqlite"));
	try {
		store.resolve({ kind: "app", appId: "rollback-test", chatId: 0, threadId: 0 }, "/unused");
		const pending = new PendingInputs(store.db);
		const row = pending.add(
			"app/rollback-test",
			{ id: "pending", role: "user", parts: [{ type: "text", text: "atomic" }] },
			"steer",
		);
		store.db.run(`
			CREATE TRIGGER reject_pending_history
			BEFORE INSERT ON events
			WHEN NEW.conversation_id = 'app/rollback-test' AND NEW.role = 'user'
			BEGIN
				SELECT RAISE(ABORT, 'fixture history failure');
			END
		`);

		expect(() =>
			store.db.transaction(() => {
				expect(pending.take("app/rollback-test", row.id)).not.toBeNull();
				store.append("app/rollback-test", [row.message]);
			})(),
		).toThrow("fixture history failure");
		expect(pending.list("app/rollback-test").map(({ id, mode }) => ({ id, mode }))).toEqual([
			{ id: row.id, mode: "steer" },
		]);
		expect(store.history("app/rollback-test")).toEqual([]);
	} finally {
		store.close();
	}
});

test("a stored queued message with a broken part lists with a placeholder", () => {
	const store = openStore(join(useHome("goblin-pending-broken-"), "state.sqlite"));
	try {
		store.resolve({ kind: "app", appId: "broken-test", chatId: 0, threadId: 0 }, "/unused");
		const pending = new PendingInputs(store.db);
		const row = pending.add("app/broken-test", { id: "m", role: "user", parts: [{ type: "text", text: "kept" }] }, "steer");
		store.db.run("UPDATE app_pending_input SET message = ? WHERE id = ?", [
			JSON.stringify({ id: "m", role: "user", parts: [{ type: "text", text: "kept" }, { type: "text" }] }),
			row.id,
		]);
		expect(pending.list("app/broken-test")[0]?.message.parts).toEqual([
			{ type: "text", text: "kept" },
			{ type: "text", text: "[part of this queued message could not be read]" },
		]);
	} finally {
		store.close();
	}
});
