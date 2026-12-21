import { describe, expect, test } from "bun:test";
import { fakeApi } from "./fake-api.ts";

describe("fakeApi", () => {
	test("an edit lands on the text it names after a non-text send", async () => {
		const f = fakeApi();
		await f.api.sendPhoto(1, "photo");
		const sent = await f.api.sendMessage(1, "first");
		await f.api.editMessageText(1, sent.message_id, "edited");
		expect(f.texts).toEqual(["edited"]);
	});

	test("an edit with an unknown id changes nothing", async () => {
		const f = fakeApi();
		await f.api.sendMessage(1, "first");
		await f.api.editMessageText(1, 0, "ghost");
		await f.api.editMessageText(1, 99, "ghost");
		expect(f.texts).toEqual(["first"]);
	});
});
