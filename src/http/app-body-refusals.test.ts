import { expect, test } from "bun:test";
import { appAddress } from "../conversation-address.ts";
import { APP_TOKEN_NAME, setup } from "./app-testing.ts";

const ROUTES = [
	["POST", "/api/app/conversations"],
	["POST", "/api/app/conversations/body-01/read"],
	["PATCH", "/api/app/conversations/body-01/config"],
	["POST", "/api/app/conversations/body-01/branch"],
	["POST", "/api/app/chat"],
	["POST", "/api/app/tts"],
	["PATCH", "/api/app/config"],
	["POST", "/api/app/favorites"],
	["POST", "/api/app/notes"],
	["POST", "/api/app/notes/batch"],
	["PATCH", "/api/app/notes/:note"],
	["POST", "/api/app/notes/:note/append"],
	["POST", "/api/app/notes/:note/rewrite"],
] as const;

test.each(ROUTES)("%s %s refuses a wrong type, broken JSON and bad fields in the same way", async (method, route) => {
	const { http, call, store, notes } = setup({
		token: APP_TOKEN_NAME,
		speak: () => Promise.reject(new Error("not reached")),
		rewriteNote: () => Promise.reject(new Error("not reached")),
	});
	try {
		store.resolve(appAddress("body-01"), "/w");
		const path = route.replace(":note", notes.create({ title: "Packing", body: "socks" }).id);
		const send = async (type: string, body: string) => {
			const res = await call(path, { method, headers: { "content-type": type }, body });
			return { status: res.status, body: (await res.json()) as unknown };
		};
		expect(await send("text/plain", "{}")).toEqual({ status: 415, body: { error: "expected application/json" } });
		expect(await send("application/json", "{")).toEqual({ status: 400, body: { error: "bad json" } });
		expect(await send("application/json", "[]")).toEqual({ status: 422, body: { error: expect.any(String) } });
	} finally {
		http.stop();
		store.close();
	}
});
