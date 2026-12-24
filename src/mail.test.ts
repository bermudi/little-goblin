import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthStore } from "./auth.ts";
import { setLogFile } from "./log.ts";
import { decodeRfc2047, domainOf } from "./mail.ts";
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

	test("a long value split into adjacent words joins without a space, keeping real spaces", () => {
		expect(decodeRfc2047("=?UTF-8?Q?Reuni?= =?UTF-8?Q?=C3=B3n?=\r\n =?UTF-8?Q?_ma=C3=B1ana?=")).toBe("Reunión mañana");
		expect(decodeRfc2047("=?UTF-8?B?SsO8cmdlbg==?= <j@example.com>")).toBe("Jürgen <j@example.com>");
	});

	test("a charset with a language tag decodes like the bare charset", () => {
		expect(decodeRfc2047("=?UTF-8*es?Q?Reuni=C3=B3n?= =?utf-8?Q?_ma=C3=B1ana?=")).toBe("Reunión mañana");
	});

	test("a letter split across two adjacent words is put back together", () => {
		const bytes = Buffer.from("né");
		const words = `=?UTF-8?B?${bytes.subarray(0, 2).toString("base64")}?= =?utf-8?B?${bytes.subarray(2).toString("base64")}?=`;
		expect(decodeRfc2047(words)).toBe("né");
		expect(decodeRfc2047("=?UTF-8?Q?n=C3?=\r\n =?UTF-8?Q?=A9?=")).toBe("né");
		expect(decodeRfc2047("=?UTF-8?Q?=C3=A9?= =?ISO-8859-1?Q?=E9?=")).toBe("éé");
		expect(decodeRfc2047("=?ISO-2022-JP?B?GyRCJDMbKEI=?= =?ISO-2022-JP?B?GyRCJHMbKEI=?=")).toBe("こん");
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

	test.each([400, 401])("a refused sign-in (HTTP %d) says to authorize the send account again", async (status) => {
		const oauth = serve(() => Response.json({ error: "invalid_grant" }, { status }));
		await expect(mintMailAccessToken({
			auth: fakeAuth,
			clientId: "cid",
			clientSecretAuth: "gmail-secret",
			sendAuth: "gmail-send",
			oauthBase: oauth,
		})).rejects.toThrow("authorize the send account again");
	});

	test("a token reply that is not JSON never reaches the log", async () => {
		const dir = mkdtempSync(join(tmpdir(), "goblin-mint-"));
		const target = join(dir, "goblin.log");
		setLogFile(target);
		try {
			const oauth = serve(() => new Response("access_token=PLACEHOLDER_TOKEN"));
			await expect(mintMailAccessToken({
				auth: fakeAuth,
				clientId: "cid",
				clientSecretAuth: "gmail-secret",
				sendAuth: "gmail-send",
				oauthBase: oauth,
			})).rejects.toThrow("token response could not be read");
			const logged = readFileSync(target, "utf8");
			expect(logged).toContain("non-JSON response");
			expect(logged).not.toContain("PLACEHOLDER");
			expect(logged).not.toContain("access_token");
		} finally {
			setLogFile(null);
			rmSync(dir, { recursive: true, force: true });
		}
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

test("a log field carries the mail domain and never the address", () => {
	expect(["Ana.Diaz@Example.TEST", "no-at-sign", "ana@"].map(domainOf)).toEqual(["example.test", "(invalid)", "(invalid)"]);
});
