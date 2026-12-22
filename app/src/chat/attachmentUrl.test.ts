import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { ApiError } from "../api.ts";
import { fetchAttachmentUrl } from "./attachmentUrl.ts";

describe("fetchAttachmentUrl", () => {
	const originalWindow = globalThis.window;
	const originalFetch = globalThis.fetch;
	const originalCreate = URL.createObjectURL;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		URL.createObjectURL = originalCreate;
		if (originalWindow !== undefined) globalThis.window = originalWindow;
		else Reflect.deleteProperty(globalThis, "window");
	});

	const serve = (seen: Request[]) => {
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			seen.push(new Request(new URL(String(input), "http://localhost"), init));
			return new Response("x", { headers: { "content-type": "image/png" } });
		}) as typeof fetch;
		URL.createObjectURL = () => "blob:made";
	};

	test("rides the PWA door with the bearer token", async () => {
		const seen: Request[] = [];
		serve(seen);
		expect(await fetchAttachmentUrl("tok", "attachments/a b.png")).toBe("blob:made");
		expect(new URL(seen[0]!.url).pathname).toBe("/api/app/attachments/a%20b.png");
		expect(seen[0]!.headers.get("authorization")).toBe("Bearer tok");
	});

	test("rides the Telegram door with initData, not a bearer token", async () => {
		const win = new Window({ url: "http://localhost/t/chat" });
		Reflect.set(win, "Telegram", { WebApp: { initData: "hash=abc" } });
		Reflect.set(globalThis, "window", win);
		const seen: Request[] = [];
		serve(seen);
		await fetchAttachmentUrl("tok", "attachments/a b.png");
		const url = new URL(seen[0]!.url);
		expect(url.pathname).toBe("/api/attachments/file");
		expect(url.searchParams.get("name")).toBe("a b.png");
		expect(seen[0]!.headers.get("x-init-data")).toBe("hash=abc");
		expect(seen[0]!.headers.get("authorization")).toBeNull();
	});

	test("a dropped connection is labelled, not a raw TypeError", async () => {
		globalThis.fetch = (async () => {
			throw new TypeError("Failed to fetch");
		}) as unknown as typeof fetch;
		const err = await fetchAttachmentUrl(null, "attachments/a.png").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(ApiError);
	});
});
