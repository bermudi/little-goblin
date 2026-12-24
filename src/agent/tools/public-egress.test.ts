import { afterEach, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import {
	checkPublicUrl,
	guardedGet,
	isPublicAddress,
	pinnedRequest,
	type HopResponse,
	type PinnedHop,
	type PublicEgressDeps,
} from "./public-egress.ts";

const servers: { stop(force?: boolean): Promise<void> }[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.stop(true);
});

describe("checkPublicUrl", () => {
	test("accepts ordinary public http and https URLs", () => {
		for (const raw of ["https://example.com/a?b=1", "http://sub.example.co.uk/", "https://xn--mller-kva.com/"]) {
			expect(checkPublicUrl(raw, []).ok, raw).toBe(true);
		}
	});

	test("rejects credentialed, odd-port, IP-literal and non-public hosts", () => {
		const bad = [
			"http://2130706433/",
			"http://[::1]/",
			"https://user:pw@example.com/",
			"https://example.com:8443/",
			"http://router.lan/",
			"https://x.ts.net/",
			"ftp://example.com/",
			"http://localhost/",
			"http://host.localhost/",
			"http://host.local/",
			"http://host.internal/",
			"http://host.home.arpa/",
			"http://host.onion/",
			"http://host.test/",
			"http://host.example/",
			"http://host.invalid/",
			"http://127.0.0.1/",
			"http://256.256.256.256/",
			"https://example.com./",
			"https://-bad.example.com/",
			"https://nodot",
		];
		for (const raw of bad) expect(checkPublicUrl(raw, []).ok, raw).toBe(false);
		expect(checkPublicUrl("https://goblin.example.com/", ["Goblin.Example.com"]).ok).toBe(false);
		expect(checkPublicUrl(`https://example.com/${"x".repeat(2048)}`, []).ok).toBe(false);
	});
});

describe("isPublicAddress", () => {
	test("allows ordinary public IPv4 and IPv6", () => {
		for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "100.63.0.1", "100.128.0.1", "192.169.0.1", "198.17.0.1", "223.255.255.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "2001:30::1"]) {
			expect(isPublicAddress(ip), ip).toBe(true);
		}
	});

	test("keeps permitted protocol assignments and addresses just outside excluded prefixes", () => {
		for (const ip of [
			"2001:1::1", "2001:1::2", "2001:1::3", "2001:3::1", "2001:4:112::1",
			"2001:3f:ffff:ffff:ffff:ffff:ffff:ffff", "2001:200::1", "3fff:1000::1",
		]) {
			expect(isPublicAddress(ip), ip).toBe(true);
		}
	});

	test("blocks every listed IPv4 range at its edges", () => {
		for (const ip of [
			"0.0.0.0",
			"0.255.255.255",
			"10.0.0.1",
			"100.64.0.0",
			"100.127.255.255",
			"127.0.0.1",
			"127.255.255.255",
			"169.254.0.1",
			"172.16.0.0",
			"172.31.255.255",
			"192.0.0.1",
			"192.0.2.1",
			"192.88.99.1",
			"192.168.0.1",
			"198.18.0.0",
			"198.19.255.255",
			"198.51.100.1",
			"203.0.113.1",
			"224.0.0.1",
			"239.255.255.255",
			"240.0.0.1",
			"255.255.255.255",
		]) {
			expect(isPublicAddress(ip), ip).toBe(false);
		}
	});

	test("blocks non-public and special IPv6, rejects invalid input", () => {
		for (const ip of [
			"::1",
			"::",
			"fe80::1",
			"fc00::1",
			"fd00::1",
			"ff02::1",
			"::ffff:8.8.8.8",
			"::ffff:808:808",
			"64:ff9b::8.8.8.8",
			"2001::1",
			"2001:1::",
			"2001:1::4",
			"2001:1:1::1",
			"2001:2::1",
			"2001:4:111::1",
			"2001:4:113::1",
			"2001:5::1",
			"2001:40::1",
			"2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
			"3fff::",
			"3FFF:0FFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF",
			"2001:db8::1",
			"2001:10::1",
			"2001:1f::1",
			"2001:20::1",
			"2001:2f::1",
			"2002::1",
			"not-an-ip",
			"999.1.1.1",
			"2001:::1",
			"1.2.3",
			"0177.0.0.1",
		]) {
			expect(isPublicAddress(ip), ip).toBe(false);
		}
	});
});

function okResponse(body = "hello", extra: Partial<HopResponse> = {}): HopResponse {
	return { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from(body), ...extra };
}

describe("guardedGet with fakes", () => {
	for (const address of ["2001:2::1", "2001:5::1", "3fff::1"]) {
		test(`refuses ${address} before dispatch even in a mixed DNS answer`, async () => {
			const requests: string[] = [];
			const special = { address, family: 6 as const };
			for (const answers of [[special], [{ address: "1.1.1.1", family: 4 as const }, special]]) {
				const result = await guardedGet("https://example.com/", {
					blockedHosts: [],
					resolve: async () => answers,
					request: async (hop) => {
						requests.push(hop.address);
						return okResponse();
					},
				});
				expect(requests).toEqual([]);
				expect(result).toMatchObject({ ok: false, kind: "blocked-address" });
			}
		});
	}

	test("a private address blocks the whole host before any request", async () => {
		let requests = 0;
		const result = await guardedGet("https://example.com/", {
			blockedHosts: [],
			resolve: async () => [{ address: "10.0.0.5", family: 4 }],
			request: async () => {
				requests++;
				return okResponse();
			},
		});
		expect(result).toMatchObject({ ok: false, kind: "blocked-address" });
		expect(requests).toBe(0);
	});

	test("one public and one private address still blocks the whole host", async () => {
		let requests = 0;
		const result = await guardedGet("https://example.com/", {
			blockedHosts: [],
			resolve: async () => [
				{ address: "93.184.216.34", family: 4 },
				{ address: "192.168.1.1", family: 4 },
			],
			request: async () => {
				requests++;
				return okResponse();
			},
		});
		expect(result).toMatchObject({ ok: false, kind: "blocked-address" });
		expect(requests).toBe(0);
	});

	test("a redirect to a private-resolving host never makes the second request", async () => {
		const seen: string[] = [];
		const result = await guardedGet("https://start.example.com/", {
			blockedHosts: [],
			resolve: async (host) =>
				host === "start.example.com"
					? [{ address: "93.184.216.34", family: 4 }]
					: [{ address: "10.1.2.3", family: 4 }],
			request: async (hop) => {
				seen.push(hop.host);
				return {
					status: 302,
					headers: { location: "https://other.example.com/next" },
					body: new Uint8Array(),
				};
			},
		});
		expect(result).toMatchObject({ ok: false, kind: "blocked-address" });
		expect(seen).toEqual(["start.example.com"]);
	});

	test("a redirect to an IP literal is a blocked URL", async () => {
		const result = await guardedGet("https://start.example.com/", {
			blockedHosts: [],
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			request: async () => ({
				status: 302,
				headers: { location: "http://127.0.0.1/" },
				body: new Uint8Array(),
			}),
		});
		expect(result).toMatchObject({ ok: false, kind: "blocked-url" });
	});

	test("six redirects fail as redirects and a relative redirect lands", async () => {
		let count = 0;
		const loop = await guardedGet("https://example.com/0", {
			blockedHosts: [],
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			request: async (hop) => {
				count++;
				return { status: 302, headers: { location: `/r${count}` }, body: new Uint8Array() };
			},
		});
		expect(loop).toMatchObject({ ok: false, kind: "redirects" });
		expect(count).toBe(6);
		const landed = await guardedGet("https://example.com/start", {
			blockedHosts: [],
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			request: async (hop: PinnedHop) =>
				hop.path === "/start"
					? { status: 301, headers: { location: "/final" }, body: new Uint8Array() }
					: okResponse("landed"),
		});
		expect(landed.ok).toBe(true);
		if (landed.ok) {
			expect(landed.url).toBe("https://example.com/final");
			expect(landed.hops).toEqual(["https://example.com/start", "https://example.com/final"]);
			expect(landed.body).toEqual(Buffer.from("landed"));
		}
	});

	test("rebinding cannot swap the address: one resolve per hop, first answer pinned", async () => {
		const answers: { address: string; family: 4 | 6 }[][] = [
			[{ address: "93.184.216.34", family: 4 }],
			[{ address: "10.0.0.9", family: 4 }],
		];
		let resolves = 0;
		const pinned: string[] = [];
		const result = await guardedGet("https://example.com/", {
			blockedHosts: [],
			resolve: async () => {
				const answer = answers[Math.min(resolves, answers.length - 1)]!;
				resolves++;
				return answer;
			},
			request: async (hop: PinnedHop) => {
				pinned.push(hop.address);
				return okResponse("first answer");
			},
		});
		expect(result.ok).toBe(true);
		expect(resolves).toBe(1);
		expect(pinned).toEqual(["93.184.216.34"]);
	});

	test("over-cap bodies and decompressed bodies fail too-large; unsupported encodings fail unsupported", async () => {
		const base: PublicEgressDeps = {
			blockedHosts: [],
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
		};
		const big = await guardedGet("https://example.com/", {
			...base,
			maxBytes: 4,
			request: async () => okResponse("12345"),
		});
		expect(big).toMatchObject({ ok: false, kind: "too-large" });
		const gzipped = gzipSync(Buffer.from("x".repeat(100)));
		const bigDecoded = await guardedGet("https://example.com/", {
			...base,
			maxBytes: 10,
			request: async () => ({
				status: 200,
				headers: { "content-encoding": "gzip" },
				body: gzipped,
			}),
		});
		expect(bigDecoded).toMatchObject({ ok: false, kind: "too-large" });
		const weird = await guardedGet("https://example.com/", {
			...base,
			request: async () => okResponse("hi", { headers: { "content-encoding": "compress" } }),
		});
		expect(weird).toMatchObject({ ok: false, kind: "unsupported" });
	});

	test("a mismatched remote address fails and a hanging request times out", async () => {
		const mismatch = await guardedGet("https://example.com/", {
			blockedHosts: [],
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			request: async () => okResponse("hi", { remoteAddress: "8.8.8.8" }),
		});
		expect(mismatch).toMatchObject({ ok: false, kind: "blocked-address" });
		const slow = await guardedGet("https://example.com/", {
			blockedHosts: [],
			hopTimeoutMs: 20,
			totalTimeoutMs: 200,
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			request: () => new Promise<HopResponse>(() => {}),
		});
		expect(slow).toMatchObject({ ok: false, kind: "timeout" });
	});
});

describe("cancellation", () => {
	test("abort while the resolver is pending never dispatches the request", async () => {
		let release!: (v: { address: string; family: 4 | 6 }[]) => void;
		let requests = 0;
		const controller = new AbortController();
		const pending = guardedGet("https://example.com/", {
			blockedHosts: [],
			resolve: () => new Promise((res) => { release = res; }),
			request: async () => { requests++; return okResponse(); },
		}, controller.signal);
		controller.abort();
		release([{ address: "93.184.216.34", family: 4 }]);
		expect(await pending).toEqual({ ok: false, kind: "cancelled", error: "the lookup was cancelled" });
		expect(requests).toBe(0);
	});

	test("abort after a redirect hop never dispatches the next hop", async () => {
		const controller = new AbortController();
		let requests = 0;
		const result = await guardedGet("https://example.com/start", {
			blockedHosts: [],
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			request: async () => {
				requests++;
				controller.abort();
				return { status: 302, headers: { location: "/final" }, body: new Uint8Array() };
			},
		}, controller.signal);
		expect(result).toMatchObject({ ok: false, kind: "cancelled" });
		expect(requests).toBe(1);
	});
});

describe("real pinned request (loopback only)", () => {
	test("pins to 127.0.0.1, sends the URL host, and ignores proxy env", async () => {
		const hits: string[] = [];
		let seenHost: string | null = null;
		let seenUserAgent: string | null = null;
		let seenAcceptEncoding: string | null = null;
		let seenCookie: string | null = null;
		let seenAuthorization: string | null = null;
		const target = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (req) => {
				seenHost = req.headers.get("host");
				seenUserAgent = req.headers.get("user-agent");
				seenAcceptEncoding = req.headers.get("accept-encoding");
				seenCookie = req.headers.get("cookie");
				seenAuthorization = req.headers.get("authorization");
				return new Response("pinned hello", { headers: { "content-type": "text/plain" } });
			},
		});
		servers.push(target);
		const proxy = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				hits.push("proxy");
				return new Response("proxy");
			},
		});
		servers.push(proxy);
		const saved = {
			HTTP_PROXY: process.env.HTTP_PROXY,
			http_proxy: process.env.http_proxy,
		};
		process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.port}`;
		process.env.http_proxy = `http://127.0.0.1:${proxy.port}`;
		try {
			const url = new URL(`http://pinned.invalid:${target.port!}/path?q=1`);
			const response = await pinnedRequest({
				url,
				host: "pinned.invalid",
				address: "127.0.0.1",
				family: 4,
				port: target.port!,
				protocol: "http:",
				path: "/path?q=1",
			});
			expect(response.status).toBe(200);
			expect(response.body).toEqual(Buffer.from("pinned hello"));
			expect(response.remoteAddress).toBe("127.0.0.1");
			expect(seenHost ?? "missing").toBe(`pinned.invalid:${target.port!}`);
			expect(seenUserAgent ?? "missing").toBe("GoblinPublicLookup/1.0");
			expect(seenAcceptEncoding ?? "missing").toBe("identity");
			expect(seenCookie).toBeNull();
			expect(seenAuthorization).toBeNull();
			expect(hits).toEqual([]);
		} finally {
			if (saved.HTTP_PROXY === undefined) delete process.env.HTTP_PROXY;
			else process.env.HTTP_PROXY = saved.HTTP_PROXY;
			if (saved.http_proxy === undefined) delete process.env.http_proxy;
			else process.env.http_proxy = saved.http_proxy;
		}
	});

	test("a gzip loopback response is served raw by the pinned request and decoded by guardedGet fakes path", async () => {
		const payload = Buffer.from("compressed hello ".repeat(20));
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(gzipSync(payload), {
					headers: { "content-type": "text/plain", "content-encoding": "gzip" },
				}),
		});
		servers.push(server);
		const url = new URL(`http://pinned.invalid:${server.port!}/`);
		const response = await pinnedRequest({
			url,
			host: "pinned.invalid",
			address: "127.0.0.1",
			family: 4,
			port: server.port!,
			protocol: "http:",
			path: "/",
		});
		expect(response.status).toBe(200);
		const decoded = await guardedGet("https://example.com/", {
			blockedHosts: [],
			resolve: async () => [{ address: "93.184.216.34", family: 4 }],
			request: async () => ({ status: response.status, headers: response.headers, body: response.body }),
		});
		expect(decoded.ok).toBe(true);
		if (decoded.ok) expect(decoded.body).toEqual(payload);
	});
});

describe("guardedGet refusals a caller depends on", () => {
	const reachable: PublicEgressDeps = {
		blockedHosts: [],
		resolve: async () => [{ address: "93.184.216.34", family: 4 }],
	};

	test("a user name with no password is still a credential", () => {
		expect(checkPublicUrl("https://admin@example.com/", []).ok).toBe(false);
	});

	test("an error page is a failure, not the page", async () => {
		for (const status of [404, 500]) {
			const result = await guardedGet("https://example.com/", {
				...reachable,
				request: async () => ({ ...okResponse("error page body"), status }),
			});
			expect(result).toMatchObject({ ok: false, kind: "http" });
		}
	});

	test("the port and the query reach the hop", async () => {
		const hops: PinnedHop[] = [];
		const request = async (hop: PinnedHop) => {
			hops.push(hop);
			return okResponse();
		};
		await guardedGet("http://example.com/search?q=a%20b&n=2", { ...reachable, request });
		await guardedGet("https://example.com/", { ...reachable, request });
		expect(hops.map((hop) => [hop.port, hop.path])).toEqual([[80, "/search?q=a%20b&n=2"], [443, "/"]]);
	});

	test("an already cancelled lookup resolves no name", async () => {
		let resolves = 0;
		const result = await guardedGet(
			"https://example.com/",
			{ ...reachable, resolve: async () => { resolves++; return []; } },
			AbortSignal.abort(),
		);
		expect(result).toMatchObject({ ok: false, kind: "cancelled" });
		expect(resolves).toBe(0);
	});

	test("a name server that never answers times the lookup out", async () => {
		const result = await guardedGet("https://example.com/", {
			blockedHosts: [],
			hopTimeoutMs: 20,
			totalTimeoutMs: 20,
			resolve: () => new Promise(() => {}),
		});
		expect(result).toMatchObject({ ok: false, kind: "timeout" });
	});

	test("the real request stops reading at the size cap", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("x".repeat(100_000)),
		});
		servers.push(server);
		const url = new URL(`http://pinned.invalid:${server.port!}/`);
		await expect(
			pinnedRequest({ url, host: "pinned.invalid", address: "127.0.0.1", family: 4, port: server.port!, protocol: "http:", path: "/", maxBytes: 1000 }),
		).rejects.toThrow("too large");
	});
});
