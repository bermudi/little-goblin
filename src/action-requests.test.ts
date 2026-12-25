import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { openActionRequests } from "./action-requests.ts";

describe("action requests", () => {
	test("filing is canonical and idempotent; decisions are compare-and-set", () => {
		const db = new Database(":memory:");
		try {
			const requests = openActionRequests(db, () => new Date());
			const input = {
				conversationId: "app/test",
				runId: "run-1",
				toolCallId: "call-1",
				epoch: 2,
				tool: "write_file",
				args: { z: 1, a: { y: 2, x: 3 } },
				target: null,
				origins: ["web:example.test"],
			};
			const first = requests.file(input);
			expect(first.args).toEqual({ a: { x: 3, y: 2 }, z: 1 });
			expect(requests.file({ ...input, args: { a: { x: 3, y: 2 }, z: 1 } }).id).toBe(first.id);
			expect(requests.pendingCount(input.conversationId)).toBe(1);
			expect(requests.claim(first.id, "operator")?.state).toBe("approved");
			expect(requests.claim(first.id, "operator")).toBeNull();
			expect(requests.start(first.id)).toBe(true);
			expect(requests.start(first.id)).toBe(false);
			expect(requests.finish(first.id, "done", { path: "/tmp/file" })).toBe(true);
			expect(requests.get(first.id)?.state).toBe("done");
		} finally {
			db.close();
		}
	});

	test("only a running action gets an outcome, a running one cannot expire, and a deleted chat takes its requests", () => {
		const db = new Database(":memory:");
		try {
			const requests = openActionRequests(db, () => new Date());
			const add = (conversationId: string, call: string) => requests.file({
				conversationId, runId: "run", toolCallId: call, epoch: 1, tool: "write_file", args: {}, target: null, origins: [],
			});
			const waiting = add("app/gone", "one");
			expect(requests.finish(waiting.id, "done", { ran: true })).toBe(false);
			expect(requests.get(waiting.id)).toMatchObject({ state: "pending", outcome: null });
			const running = add("app/kept", "two");
			requests.claim(running.id, "operator");
			requests.start(running.id);
			expect(requests.expire(running.id, "too late")).toBe(false);
			expect(requests.get(running.id)?.state).toBe("running");
			expect(requests.finish(running.id, "done", "x".repeat(100_000))).toBe(true);
			expect(JSON.stringify(requests.get(running.id)?.outcome).length).toBeLessThan(20_000);
			requests.deleteConversation("app/gone");
			expect(requests.get(waiting.id)).toBeNull();
			expect(requests.get(running.id)?.state).toBe("done");
		} finally {
			db.close();
		}
	});

	test("each filed request carries a fresh key and keyed decisions are compare-and-set on it", () => {
		const db = new Database(":memory:");
		try {
			const requests = openActionRequests(db, () => new Date());
			const add = (call: string) => requests.file({
				conversationId: "app/test",
				runId: "run",
				toolCallId: call,
				epoch: 1,
				tool: "public_lookup",
				args: { brief: "Attention arXiv" },
				target: null,
				origins: [],
			});
			const first = add("one");
			const second = add("two");
			expect(first.key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
			expect(second.key).not.toBe(first.key);
			expect(requests.claim(first.id, "operator", second.key!)).toBeNull();
			expect(requests.get(first.id)?.state).toBe("pending");
			expect(requests.claim(first.id, "operator", first.key!)).toMatchObject({ state: "approved" });
			expect(requests.decline(second.id, "operator", first.key!)).toBeNull();
			expect(requests.get(second.id)?.state).toBe("pending");
			expect(requests.decline(second.id, "operator", second.key!)?.state).toBe("declined");
			const legacy = add("legacy");
			db.run("UPDATE action_requests SET key = NULL WHERE id = ?", [legacy.id]);
			expect(requests.get(legacy.id)?.key).toBeNull();
			expect(requests.claim(legacy.id, "operator", first.key!)).toBeNull();
			expect(requests.claim(legacy.id, "operator")?.state).toBe("approved");
		} finally {
			db.close();
		}
	});

	test("boot recovery reopens approved requests and makes running requests uncertain", () => {
		const db = new Database(":memory:");
		try {
			const requests = openActionRequests(db, () => new Date());
			const add = (call: string) => requests.file({
				conversationId: "app/test",
				runId: "run",
				toolCallId: call,
				epoch: 1,
				tool: "write_file",
				args: {},
				target: null,
				origins: [],
			});
			const approved = add("approved");
			const running = add("running");
			requests.claim(approved.id, "operator");
			requests.claim(running.id, "operator");
			requests.start(running.id);
			requests.recover();
			expect(requests.get(approved.id)?.state).toBe("pending");
			expect(requests.get(running.id)?.state).toBe("uncertain");
		} finally {
			db.close();
		}
	});
});
