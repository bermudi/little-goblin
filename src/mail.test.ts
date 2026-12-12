import { afterEach, describe, expect, test } from "bun:test";
import type { AuthStore } from "./auth.ts";
import { decodeRfc2047 } from "./mail.ts";
import { mintMailAccessToken } from "./mail-oauth.ts";

const fakeAuth: AuthStore = {
	resolve: async (name) => `secret:${name}`,
	has: () => true,
	names: () => [],
};

let servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
	for (const s of servers) await s.stop();
	servers = [];
});

function serve(handler: (req: Request) => Response | Promise<Response>): string {
	const server = Bun.serve({ port: 0, fetch: handler });
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
}

describe("decodeRfc2047", () => {
	test("plain values pass through", () => {
		expect(decodeRfc2047("Hello world")).toBe("Hello world");
		expect(decodeRfc2047("alice@example.com")).toBe("alice@example.com");
	});

	test("B-encoded words decode", () => {
		expect(decodeRfc2047("=?UTF-8?B?SGVsbMOzIHdvcmxk?=")).toBe("Helló world");
	});

	test("Q-encoded words decode with underscores as spaces", () => {
		expect(decodeRfc2047("=?UTF-8?Q?booking_confirmed_=E2=9C=93?=")).toBe("booking confirmed ✓");
	});

	test("an undecodable word survives verbatim", () => {
		expect(decodeRfc2047("=?X?B?!!!?=")).toBe("=?X?B?!!!?=");
	});
});

describe("send token mint", () => {
	test("an oauth failure fails the call with the provider named", async () => {
		const oauth = serve(() => new Response("bad", { status: 401 }));
		await expect(mintMailAccessToken({
			auth: fakeAuth,
			clientId: "cid",
			clientSecretAuth: "gmail-secret",
			sendAuth: "gmail-send",
			oauthBase: oauth,
		})).rejects.toThrow("gmail-oauth");
	});

	test("the mint uses the SEND token", async () => {
		let body = "";
		const oauth = serve(async (req) => {
			body = await req.text();
			return Response.json({ access_token: "t", expires_in: 3600 });
		});
		expect(await mintMailAccessToken({
			auth: fakeAuth,
			clientId: "cid",
			clientSecretAuth: "gmail-secret",
			sendAuth: "gmail-send",
			oauthBase: oauth,
		})).toBe("t");
		const form = new URLSearchParams(body);
		expect(form.get("refresh_token")).toBe("secret:gmail-send");
		expect(form.get("client_secret")).toBe("secret:gmail-secret");
		expect(body).not.toContain("gmail-read");
	});
});
