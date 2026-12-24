import { describe, expect, test } from "bun:test";
import { exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { PassThrough } from "node:stream";
import { setLogStream } from "./log.ts";
import { deferred } from "./testkit.ts";

const OAUTH = "https://oauth2.googleapis.com/token";
const SEND = "https://fcm.googleapis.com/v1/projects/little-goblin/messages:send";
const EMAIL = "fixture@example.test";
const AUTH_RECORD = "goblin-fcm-service-account";
const now = 1_800_000_000_000;
const message = {
	title: "goblin",
	body: "Your reply is ready",
	url: "/app/c/inbox",
	tag: "completed:app/inbox:2",
	installationId: "ba504e15-bf81-4eb5-8a43-6ac4671cb1e2",
};
const fixtureKeys = generateKeyPair("RS256", { extractable: true });

function auth() {
	return {
		has: (name: string) => name === AUTH_RECORD,
		async resolve(name: string) {
			expect(name).toBe(AUTH_RECORD);
			const { privateKey } = await fixtureKeys;
			return JSON.stringify({
				type: "service_account",
				project_id: "little-goblin",
				client_email: EMAIL,
				private_key: await exportPKCS8(privateKey),
				private_key_id: "fixture-key",
				token_uri: "https://do-not-use.example.test/",
			});
		},
	};
}

async function captureLogs(run: () => Promise<void>): Promise<Record<string, unknown>[]> {
	const stream = new PassThrough();
	let output = "";
	stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
	setLogStream(stream as unknown as NodeJS.WriteStream);
	try {
		await run();
	} finally {
		setLogStream(null);
		stream.end();
	}
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
	return (async (url, init) => handler(String(url), init)) as typeof fetch;
}

describe("FCM HTTP adapter", () => {
	test("exchanges a signed assertion and reuses the bearer for concurrent sends until expiry", async () => {
		const { createFcmSender } = await import("./fcm.ts");
		let wallClock = now;
		let exchanges = 0;
		const sends: unknown[] = [];
		const fcm = createFcmSender(auth(), fakeFetch(async (url, init) => {
			expect(init?.method).toBe("POST");
			expect(init?.redirect).toBe("error");
			if (url === OAUTH) {
				exchanges += 1;
				const form = init?.body as URLSearchParams;
				expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
				const verified = await jwtVerify(form.get("assertion")!, (await fixtureKeys).publicKey, {
					issuer: EMAIL,
					audience: OAUTH,
					currentDate: new Date(wallClock),
				});
				expect(verified.protectedHeader).toEqual({ alg: "RS256", typ: "JWT", kid: "fixture-key" });
				expect(verified.payload.scope).toBe("https://www.googleapis.com/auth/firebase.messaging");
				return Response.json({ access_token: "fixture-oauth", expires_in: 3600 });
			}
			expect(url).toBe(SEND);
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-oauth");
			sends.push(JSON.parse(init?.body as string));
			return Response.json({ name: "projects/little-goblin/messages/fixture" });
		}), () => wallClock);
		const send = () => fcm.send(() => "fixture:registration", message, 3600);
		expect(await Promise.all([send(), send()])).toEqual(["sent", "sent"]);
		expect(exchanges).toBe(1);
		expect(sends).toEqual(Array.from({ length: 2 }, () => ({
			message: {
				token: "fixture:registration",
				data: message,
				android: { priority: "HIGH", ttl: "3600s", restricted_package_name: "dev.bermudi.little_goblin" },
			},
		})));
		wallClock += 3_600_000;
		expect(await send()).toBe("sent");
		expect(exchanges).toBe(2);
	});

	test("only dead device errors prune; generic bad payloads and transient errors retry", async () => {
		const { createFcmSender } = await import("./fcm.ts");
		let response: Response;
		const fcm = createFcmSender(auth(), fakeFetch((url) => url === OAUTH
			? Response.json({ access_token: "fixture-oauth", expires_in: 3600 })
			: response
		));
		const send = () => fcm.send(() => "fixture:registration", message, 3600);
		response = Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 });
		expect(await send()).toBe("gone");
		response = Response.json({ error: { details: [
			{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "INVALID_ARGUMENT" },
		] } }, { status: 400 });
		expect(await send()).toBe("gone");
		response = Response.json({ error: { details: [
			{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "message.data" }] },
		] } }, { status: 400 });
		expect(await send()).toBe("retry");
		response = Response.json({ error: { details: [
			{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "SENDER_ID_MISMATCH" },
		] } }, { status: 400 });
		expect(await send()).toBe("retry");
		response = new Response(null, { status: 503 });
		expect(await send()).toBe("retry");
		response = new Response(null, { status: 403 });
		expect(await send()).toBe("retry");
	});

	test("a bearer FCM rejects is replaced on the next send", async () => {
		const { createFcmSender } = await import("./fcm.ts");
		let exchanges = 0;
		const fcm = createFcmSender(auth(), fakeFetch((url, init) => {
			if (url === OAUTH) return Response.json({ access_token: `bearer-${++exchanges}`, expires_in: 3600 });
			return new Headers(init?.headers).get("authorization") === "Bearer bearer-1"
				? new Response(null, { status: 401 })
				: Response.json({ name: "sent" });
		}), () => now);
		const send = () => fcm.send(() => "fixture:registration", message, 3600);
		expect(await send()).toBe("retry");
		expect(await send()).toBe("sent");
		expect(exchanges).toBe(2);
	});

	test("no configured key means no auth resolution and no Google requests", async () => {
		const { createFcmSender } = await import("./fcm.ts");
		let calls = 0;
		const fcm = createFcmSender({
			has: () => false,
			resolve: () => {
				calls += 1;
				return Promise.reject(new Error("not configured"));
			},
		}, fakeFetch(() => {
			calls += 1;
			return new Response(null, { status: 500 });
		}));
		expect(fcm.configured()).toBe(false);
		expect(await fcm.send(() => "fixture:registration", message, 3600)).toBe("skipped");
		expect(calls).toBe(0);
	});

	test("unregistering during OAuth stops the pending send before it reaches FCM", async () => {
		const { createFcmSender } = await import("./fcm.ts");
		const exchanging = deferred<void>();
		const release = deferred<void>();
		let token: string | null = "fixture:registration";
		const requests: string[] = [];
		const fcm = createFcmSender(auth(), fakeFetch(async (url) => {
			requests.push(url);
			exchanging.resolve();
			await release.promise;
			return Response.json({ access_token: "fixture-oauth", expires_in: 3600 });
		}));
		const sending = fcm.send(() => token, message, 3600);
		await exchanging.promise;
		token = null;
		release.resolve();
		expect(await sending).toBe("skipped");
		expect(requests).toEqual([OAUTH]);
	});

	test("failure logs name the failing step and error kind without secret text", async () => {
		const { createFcmSender } = await import("./fcm.ts");
		const marker = "SECRET-MARKER";
		const credential = async (value: string | Error) => ({
			has: () => true,
			resolve: () => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value)),
		});
		const valid = JSON.parse(await auth().resolve(AUTH_RECORD)) as Record<string, unknown>;
		const unreachable = fakeFetch(() => {
			throw Object.assign(new Error(`connect ${marker}`), { code: "ConnectionRefused" });
		});
		const lines = await captureLogs(async () => {
			const cases: (string | Error)[] = [
				Object.assign(new Error(`resolver said ${marker}`), { name: "AuthError" }),
				`{"private_key": "${marker}`,
				JSON.stringify({ ...valid, project_id: marker }),
				JSON.stringify({ ...valid, private_key: `-----BEGIN PRIVATE KEY-----\n${marker}\n-----END PRIVATE KEY-----` }),
			];
			for (const value of cases) {
				expect(await createFcmSender(await credential(value), unreachable).send(() => "fixture:registration", message, 60)).toBe("retry");
			}
			expect(await createFcmSender(auth(), unreachable).send(() => "fixture:registration", message, 60)).toBe("retry");
			let calls = 0;
			const sendFails = fakeFetch((url) => {
				calls += 1;
				if (url === OAUTH) return Response.json({ access_token: "fixture-oauth", expires_in: 3600 });
				throw new DOMException(`timed out ${marker}`, "TimeoutError");
			});
			expect(await createFcmSender(auth(), sendFails).send(() => "fixture:registration", message, 60)).toBe("retry");
			expect(calls).toBe(2);
		});
		const warns = lines.filter((line) => line.level === "warn");
		expect(warns.map(({ msg, stage, error, code, fields }) => ({ msg, stage, error, code, fields }))).toEqual([
			{ msg: "FCM send skipped — service account could not be resolved or used", stage: "resolve", error: "AuthError", code: undefined, fields: undefined },
			{ msg: "FCM send skipped — service account could not be resolved or used", stage: "parse", error: "SyntaxError", code: undefined, fields: undefined },
			{ msg: "FCM send skipped — service account is invalid", stage: undefined, error: undefined, code: undefined, fields: ["project_id"] },
			{ msg: "FCM send skipped — service account could not be resolved or used", stage: "sign", error: expect.any(String), code: undefined, fields: undefined },
			{ msg: "FCM OAuth exchange failed", stage: undefined, error: "Error", code: "ConnectionRefused", fields: undefined },
			{ msg: "FCM send request failed", stage: undefined, error: "TimeoutError", code: undefined, fields: undefined },
		]);
		expect(JSON.stringify(lines)).not.toContain(marker);
	});
});
