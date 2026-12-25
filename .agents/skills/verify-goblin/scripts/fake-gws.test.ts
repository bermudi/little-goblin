import { expect, test } from "bun:test";
import { makeFakeGmailApi } from "./fake-gmail-api.ts";

const call = (api: ReturnType<typeof makeFakeGmailApi>, ...args: string[]) => {
	const reply = api.gws(args);
	return { code: reply.code, body: reply.stdout === "" ? null : JSON.parse(reply.stdout) };
};
const params = (value: object) => ["--params", JSON.stringify(value), "--format", "json"];

test("a baseline, a new message and its filter match come back as the watcher reads them", () => {
	const api = makeFakeGmailApi();
	const baseline = call(api, "gmail", "users", "getProfile", ...params({ userId: "me" }));
	expect(baseline.body.historyId).toBe("1000");
	const added = api.add("Ann <ann@example.test>", "Fixture invoice", "Please pay");
	api.add("Bob <bob@example.test>", "Lunch", "Noon?");
	const history = call(api, "gmail", "users", "history", "list", ...params({ userId: "me", startHistoryId: "1000" }));
	expect(history.body.history).toHaveLength(2);
	expect(history.body.historyId).toBe("1002");
	const list = call(api, "gmail", "users", "messages", "list", ...params({ userId: "me", q: "from:ann subject:invoice" }));
	expect(list.body.messages).toEqual([{ id: added.id, threadId: added.threadId }]);
	const meta = call(api, "gmail", "users", "messages", "get", ...params({ userId: "me", id: added.id }));
	expect(meta.body.payload.headers.find((h: { name: string }) => h.name === "Subject").value).toBe("Fixture invoice");
});

test("history after the head is empty and an unknown message is a 404 envelope", () => {
	const api = makeFakeGmailApi();
	const history = call(api, "gmail", "users", "history", "list", ...params({ userId: "me", startHistoryId: "1000" }));
	expect(history.body.history).toBeUndefined();
	const missing = call(api, "gmail", "users", "messages", "get", ...params({ userId: "me", id: "nope" }));
	expect(missing.code).toBe(1);
	expect(missing.body.error.code).toBe(404);
});

test("anything else is refused, never answered with made-up data", () => {
	const reply = makeFakeGmailApi().gws(["drive", "files", "list"]);
	expect(reply.code).toBe(2);
	expect(reply.stderr).toContain("unsupported");
});
