import { expect, test } from "bun:test";
import { handleBrowserSigninRoute } from "./app-browser-signins.ts";
import type { AppChannelDeps } from "./app-shared.ts";
import type { BrowserSigninCard } from "../browser-signins.ts";

const card: BrowserSigninCard = {
	id: "39bd4b60-0a0e-4a8e-96a9-a6fa10e72516",
	state: "open",
	stage: "password",
	pageOrigin: "https://accounts.example.test",
	actionOrigin: "https://accounts.example.test",
	candidates: [{
		id: "1cae288e-2552-4c54-9243-a968b4b5600a",
		title: "Example login",
		username: "throwaway-user",
		hasTotp: false,
	}],
	reason: null,
	saved: null,
};

function rig(value: BrowserSigninCard = card) {
	let received: unknown;
	const owner: NonNullable<AppChannelDeps["browserSignins"]> = {
		attention: () => [],
		updates: () => [],
		getForChild: () => value,
		status: () => "open",
		async decide(_scope, input) {
			received = input;
			return value;
		},
	};
	return { owner, received: () => received };
}

test("card action accepts private input but never returns it outside the card response", async () => {
	const fixture = rig();
	const url = new URL(`http://localhost/api/app/browser-signins/child-1017/${card.id}?conversationId=app/chat-1017`);
	const req = new Request(url.href, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			action: "manual",
			username: "throwaway-user",
			password: "throwaway-password",
			saveToPass: false,
		}),
	});
	const response = await handleBrowserSigninRoute(req, url, fixture.owner);
	expect(response?.status).toBe(200);
	expect(fixture.received()).toEqual({
		action: "manual",
		username: "throwaway-user",
		password: "throwaway-password",
		saveToPass: false,
	});
	const body = await response?.text();
	expect(body).not.toContain("throwaway-password");
	expect(body).toContain("throwaway-user");
	expect(response?.headers.get("cache-control")).toBe("no-store");
});

test("card action requires JSON and refuses extra fields", async () => {
	const fixture = rig();
	const url = new URL(`http://localhost/api/app/browser-signins/child-1017/${card.id}?conversationId=app/chat-1017`);
	const plain = await handleBrowserSigninRoute(new Request(url.href, { method: "POST", body: "x" }), url, fixture.owner);
	expect(plain?.status).toBe(415);
	const extra = await handleBrowserSigninRoute(new Request(url.href, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ action: "dismiss", password: "throwaway-password" }),
	}), url, fixture.owner);
	expect(extra?.status).toBe(422);
	expect(fixture.received()).toBeUndefined();
});

test("the update topic lists only routing fields and a version", async () => {
	const update = {
		parentConversationId: "app/chat-1017",
		desktop: "shop",
		childConversationId: "app/child-1017",
		state: "handover" as const,
		version: "v1",
	};
	const owner: NonNullable<AppChannelDeps["browserSignins"]> = {
		...rig().owner,
		updates: () => [update],
	};
	const url = new URL("http://localhost/api/app/browser-signins");
	const response = await handleBrowserSigninRoute(new Request(url.href), url, owner);
	expect(response?.status).toBe(200);
	expect(await response?.json()).toEqual({ updates: [update] });
	expect(response?.headers.get("cache-control")).toBe("no-store");
	expect(response?.headers.get("x-goblin-version")).toBeTruthy();
});

test("card response carries the Pass save outcome", async () => {
	for (const saved of ["saved", "failed", null] as const) {
		const fixture = rig({ ...card, saved });
		const url = new URL("http://localhost/api/app/browser-signins/child-1017?conversationId=app/chat-1017");
		const response = await handleBrowserSigninRoute(new Request(url.href), url, fixture.owner);
		expect(response?.status).toBe(200);
		expect(await response?.json()).toMatchObject({ saved });
	}
});

test("a card read for a child with no request returns 404", async () => {
	const owner: NonNullable<AppChannelDeps["browserSignins"]> = {
		...rig().owner,
		getForChild: () => null,
	};
	const url = new URL("http://localhost/api/app/browser-signins/child-1017?conversationId=app/chat-1017");
	const response = await handleBrowserSigninRoute(new Request(url.href), url, owner);
	expect(response?.status).toBe(404);
});

function act(owner: NonNullable<AppChannelDeps["browserSignins"]>, body: string, conversation = "app/chat-1017") {
	const url = new URL(`http://localhost/api/app/browser-signins/child-1017/${card.id}?conversationId=${conversation}`);
	const req = new Request(url.href, { method: "POST", headers: { "content-type": "application/json" }, body });
	return handleBrowserSigninRoute(req, url, owner);
}

test("a sign-in answer needs a real chat and a form of sensible size", async () => {
	const fixture = rig();
	const dismiss = JSON.stringify({ action: "dismiss" });
	expect((await act(fixture.owner, dismiss, "nonsense"))?.status).toBe(400);
	const huge = JSON.stringify({ action: "manual", username: "u", password: "p".repeat(20_000) });
	expect((await act(fixture.owner, huge))?.status).toBe(413);
	expect(fixture.received()).toBeUndefined();
});

test("another chat cannot answer a sign-in request", async () => {
	const fixture = rig();
	const dismiss = JSON.stringify({ action: "dismiss" });
	const before = await act({ ...fixture.owner, status: () => "other-chat" }, dismiss);
	expect(before?.status).toBe(403);
	expect(fixture.received()).toBeUndefined();
	const late = await act({ ...fixture.owner, decide: async () => "other-chat" }, dismiss);
	expect(late?.status).toBe(403);
	expect(await late?.json()).toMatchObject({ code: "other-chat" });
});
