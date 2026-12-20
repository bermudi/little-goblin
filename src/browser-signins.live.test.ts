export const LIVE_TEST_INSTRUCTIONS = `Run with:
GOBLIN_BROWSER_CHANNEL_LIVE=1 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 scripts/contained-browser/run bun test --timeout 600000 src/browser-signins.live.test.ts
Safety: the contained runner creates a loopback-only network namespace. Chromium uses a temporary profile, mandatory local managed policy, host resolver restrictions and a loopback proxy that only opens the two test-server ports. pass-cli is a fake script on PATH that serves throwaway logins. No image, container, real site, account, vault, service, Telegram or secret is used.`;

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BrowserChannel, launchBrowserTarget, type BrowserTransport } from "./browser-channel.ts";
import { connectAndReviewSigninPage, type BrowserSigninPage } from "./browser-signin-channel.ts";
import { makeBrowserSignins, type BrowserSigninCard, type BrowserSigninResult, type BrowserSignins } from "./browser-signins.ts";
import type { AgentChild } from "./agent-children.ts";
import type { Conversation } from "./conversation-read.ts";
import type { DesktopRow } from "./desktops-store.ts";
import { handleBrowserSigninRoute } from "./http/app-browser-signins.ts";
import { setLogFile, setLogLevel } from "./log.ts";
import { makeTaskPass } from "./task-pass.ts";
import { sleep } from "./timing.ts";

const LIVE = process.env["GOBLIN_BROWSER_CHANNEL_LIVE"] === "1";
const parentId = "app/signin-live-chat";
const childAppId = "signin-live-child";
const childId = `app/${childAppId}`;
const desktopName = "desk-signin-live";
const shareId = "goblinLiveShare0001";
const logins = {
	plain: { item: "plainLoginItem00001", title: "Plain login", username: "throwaway-plain-user", password: "throwaway-plain-pass-7f3a" },
	fetch: { item: "fetchLoginItem00001", title: "Fetch login", username: "throwaway-fetch-user", password: "throwaway-fetch-pass-91c2" },
	totp: { item: "totpLoginItem000001", title: "Code login", username: "throwaway-code-user", password: "throwaway-code-pass-4e8d" },
	other: { item: "otherSiteItem000001", title: "Other site", username: "throwaway-other-user", password: "throwaway-other-pass-0b6e" },
};
const manualOff = { username: "throwaway-manual-off", password: "throwaway-manual-off-pass-5d1c" };
const manualOn = { username: "throwaway-manual-on", password: "throwaway-manual-on-pass-a27b" };
const totpCode = "482915";
const secretValues = [
	logins.plain.password,
	logins.fetch.password,
	logins.totp.password,
	logins.other.password,
	manualOff.password,
	manualOn.password,
	totpCode,
];
const validLogins = new Map<string, string>([
	[logins.plain.username, logins.plain.password],
	[logins.fetch.username, logins.fetch.password],
	[logins.totp.username, logins.totp.password],
	[manualOff.username, manualOff.password],
	[manualOn.username, manualOn.password],
]);

type SeenRequest = { method: string; path: string; body: string };
type Fixture = { origin: string; requests: SeenRequest[]; stop(): void };

const targetList = z.object({ targetInfos: z.array(z.object({ targetId: z.string(), type: z.string(), url: z.string() }).passthrough()) });
const attachResult = z.object({ sessionId: z.string() });
const evaluateResult = z.object({ result: z.object({ value: z.unknown().optional() }).passthrough() });

let root = "";
let socketPath = "";
let fakePassDir = "";
let logPath = "";
let dbPath = "";
let serverA: Fixture | undefined;
let serverB: Fixture | undefined;
let proxy: Server | undefined;
let launcherProc: Bun.Subprocess<"ignore", "ignore", "pipe"> | undefined;
let launcherText = "";
let db: Database | undefined;
let service: BrowserSignins | undefined;
let lastPage: BrowserSigninPage | undefined;
const sockets = new Set<Socket>();
const channels: BrowserChannel[] = [];
const results: BrowserSigninResult[] = [];
const httpBodies: string[] = [];
const cmdlineHits: string[] = [];
const proxyDenials: string[] = [];

function namespaceInterfaces(): string[] {
	return readFileSync("/proc/self/net/dev", "utf8").split("\n").slice(2)
		.map((line) => line.split(":")[0]?.trim() ?? "").filter((name) => name !== "");
}

async function waitFor<T>(name: string, get: () => T | undefined | Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		const value = await get();
		if (value !== undefined) return value;
		await sleep(25);
	}
	throw new Error(`timed out waiting for ${name}`);
}

function startFixture(which: "A" | "B"): Fixture {
	const requests: SeenRequest[] = [];
	const html = (body: string, status = 200) => new Response(`<!doctype html><head><link rel="icon" href="data:,"><title>fixture</title></head>${body}`, {
		status,
		headers: { "Content-Type": "text/html" },
	});
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const body = await request.text();
			requests.push({ method: request.method, path: url.pathname, body });
			if (which === "B") return new Response("", { headers: { "Content-Type": "image/png" } });
			const pixel = `<img src="${serverB?.origin ?? ""}/pixel.png">`;
			if (url.pathname === "/login") {
				return html(`<form method="post" action="/auth${url.search}"><input name="user" type="text"><input name="password" type="password"><button type="submit">Sign in</button></form>${pixel}`);
			}
			if (url.pathname === "/fetch-login") {
				return html(`<form id="login"><input name="user"><input name="password" type="password"><button>Sign in</button></form><p id="status"></p>${pixel}<script>document.querySelector("form").addEventListener("submit",async e=>{e.preventDefault();const r=await fetch("/auth",{method:"POST",body:new URLSearchParams(new FormData(e.currentTarget))});document.querySelector("#status").textContent=r.ok?"signed in":"refused"})</script>`);
			}
			if (url.pathname === "/focus-race-login") {
				return html(`<form method="post" action="/auth"><input name="user" type="text"><input name="password" type="password"><button type="submit">Sign in</button></form><input name="other" type="text">${pixel}<script>const other=document.querySelector('input[name="other"]');const user=document.querySelector('input[name="user"]');const password=document.querySelector('input[name="password"]');const descriptor=Object.getOwnPropertyDescriptor(Document.prototype,"activeElement");const scheduled=new Set();Object.defineProperty(Document.prototype,"activeElement",{configurable:true,get(){const element=descriptor.get.call(this);if((element===user||element===password)&&!scheduled.has(element)){scheduled.add(element);other.focus();}return element;}});</script>`);
			}
			if (url.pathname === "/get-login") {
				return html(`<form method="get" action="/get-auth"><input name="user" type="text"><input name="password" type="password"><button type="submit">Sign in</button></form>${pixel}`);
			}
			if (url.pathname === "/default-get-login") {
				return html(`<form action="/get-auth"><input name="user" type="text"><input name="password" type="password"><button type="submit">Sign in</button></form>${pixel}`);
			}
			if (url.pathname === "/auth" && request.method === "POST") {
				const form = new URLSearchParams(body);
				const user = form.get("user") ?? "";
				if (validLogins.get(user) !== form.get("password")) return html("<p>refused</p>", 401);
				if (user === logins.totp.username) {
					return html('<form method="post" action="/otp"><input name="code" type="text"><button type="submit">Verify</button></form>');
				}
				const variant = url.searchParams.get("variant");
				const page = variant === "redirect"
					? '<p id="status">signed in</p><script>location.assign("/landing")</script>'
					: variant === "echo"
					? `<p id="status">signed in</p><p>Your password is ${form.get("password") ?? ""}</p>`
					: variant === "canvas"
						? '<p id="status">signed in</p><canvas width="10" height="10"></canvas>'
						: variant === "keep"
							? `<p id="status">signed in</p><form><input name="account" value="${user}"></form>`
							: '<p id="status">signed in</p><script>localStorage.setItem("goblin-live","stored")</script>';
				return new Response(`<!doctype html><head><link rel="icon" href="data:,"><title>fixture</title></head>${page}`, {
					headers: { "Content-Type": "text/html", "Set-Cookie": "goblin-live-session=throwaway; Path=/" },
				});
			}
			if (url.pathname === "/otp" && request.method === "POST") {
				return new URLSearchParams(body).get("code") === totpCode ? html('<p id="status">signed in</p>') : html("<p>refused</p>", 401);
			}
			return html("<p>loopback fixture</p>");
		},
	});
	return {
		origin: `http://127.0.0.1:${server.port}`,
		requests,
		stop() { void server.stop(true); },
	};
}

function fixture(which: "A" | "B"): Fixture {
	const server = which === "A" ? serverA : serverB;
	if (server === undefined) throw new Error(`fixture ${which} is not running`);
	return server;
}

async function startDenyProxy(): Promise<number> {
	const live = new Set<Socket>();
	proxy = createServer((client) => {
		live.add(client);
		client.once("close", () => live.delete(client));
		let collected = Buffer.alloc(0);
		const readHeader = (chunk: Buffer): void => {
			collected = Buffer.concat([collected, chunk]);
			const boundary = collected.indexOf("\r\n\r\n");
			if (boundary < 0) return;
			client.off("data", readHeader);
			const lines = collected.subarray(0, boundary + 4).toString("latin1").split("\r\n");
			const body = collected.subarray(boundary + 4);
			const [method = "", target = ""] = (lines[0] ?? "").split(" ");
			let hostname = "";
			let port = "";
			let path = "";
			if (method === "CONNECT") {
				hostname = target.split(":")[0] ?? "";
				port = target.split(":")[1] ?? "";
			} else {
				try {
					const url = new URL(target);
					hostname = url.hostname;
					port = url.port || "80";
					path = `${url.pathname}${url.search}`;
				} catch {
					hostname = "";
				}
			}
			const allowed = new Set([new URL(fixture("A").origin).port, new URL(fixture("B").origin).port]);
			if (method === "CONNECT" || hostname !== "127.0.0.1" || !allowed.has(port)) {
				proxyDenials.push(`${method} ${hostname}:${port}`);
				client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				return;
			}
			const upstream = connect(Number(port), hostname);
			live.add(upstream);
			upstream.once("connect", () => {
				const headers = lines.slice(1, -2).filter((line) => !/^proxy-/i.test(line) && !/^connection:/i.test(line));
				upstream.write(`${method} ${path} HTTP/1.1\r\n${headers.join("\r\n")}\r\nConnection: close\r\n\r\n`);
				if (body.length > 0) upstream.write(body);
				client.pipe(upstream);
				upstream.pipe(client);
			});
			upstream.once("close", () => live.delete(upstream));
			client.once("close", () => upstream.destroy());
			upstream.on("error", () => client.destroy());
		};
		client.on("data", readHeader);
	});
	const server = proxy;
	return await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") reject(new Error("proxy did not bind"));
			else resolve(address.port);
		});
	});
}

function socketTransport(path: string): BrowserTransport {
	const socket = connect({ path });
	sockets.add(socket);
	let closed = false;
	const stdout = new ReadableStream<Uint8Array>({
		start(controller) {
			socket.on("data", (data: Buffer) => controller.enqueue(new Uint8Array(data)));
			const close = () => {
				if (closed) return;
				closed = true;
				controller.close();
			};
			socket.on("end", close);
			socket.on("close", close);
			socket.on("error", (error) => {
				if (closed) return;
				closed = true;
				controller.error(error);
			});
		},
		cancel() { socket.destroy(); },
	});
	return {
		stdout,
		write(data) { return !socket.destroyed && socket.write(data); },
		close() { socket.destroy(); },
		exited: new Promise<void>((resolve) => socket.once("close", () => resolve())),
	};
}

function connectChannel(): BrowserChannel {
	const channel = new BrowserChannel(socketTransport(socketPath));
	channels.push(channel);
	return channel;
}

async function closeChannel(channel: BrowserChannel): Promise<void> {
	channel.close();
	await sleep(50);
}

async function pageTargets(channel: BrowserChannel): Promise<Array<{ targetId: string; url: string }>> {
	return targetList.parse(await channel.send("Target.getTargets")).targetInfos.filter((target) => target.type === "page");
}

async function openPage(url: string): Promise<void> {
	if (service !== undefined) await service.endTask(childId, desktopName);
	const driver = connectChannel();
	for (const target of await pageTargets(driver)) await driver.send("Target.closeTarget", { targetId: target.targetId });
	await closeChannel(driver);
	await launchBrowserTarget("live-container", url, () => connectChannel());
	await waitFor(`page ready ${url}`, async () => {
		const probe = connectChannel();
		try {
			const page = (await pageTargets(probe)).find((target) => target.url === url);
			if (page === undefined) return undefined;
			const { sessionId } = attachResult.parse(await probe.send("Target.attachToTarget", { targetId: page.targetId, flatten: true }));
			const state = evaluateResult.parse(await probe.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, sessionId));
			await probe.send("Target.detachFromTarget", { sessionId });
			return state.result.value === "complete" ? true : undefined;
		} catch {
			return undefined;
		} finally {
			await closeChannel(probe);
		}
	}, 15_000);
}

function conversation(): Conversation {
	return {
		id: parentId,
		chatId: 0,
		threadId: null,
		title: null,
		titleImplicit: false,
		model: null,
		thinking: null,
		voice: false,
		memoryExcluded: false,
		memoryExcludedByProject: false,
		persona: "personal",
		archivedAt: null,
		pinnedAt: null,
		projectId: null,
		parentId: null,
		agentType: null,
		programRunId: null,
		epoch: 0,
		createdAt: "2026-12-14T00:00:00.000Z",
	};
}

function child(): AgentChild {
	return {
		conversationId: childId,
		parentConversationId: parentId,
		type: "computer",
		status: "running",
		task: "sign in to the fixture site",
		tools: ["request_login"],
		settlements: 0,
		createdAt: "2026-12-14T00:00:00.000Z",
		startedAt: "2026-12-14T00:00:00.000Z",
		settledAt: null,
		desktop: desktopName,
	};
}

function desktop(): DesktopRow {
	return {
		name: desktopName,
		container: "live-container",
		image: "not-built",
		network: false,
		reserved: false,
		leaseKind: "conversation",
		leaseId: childId,
		leaseExpiresAt: 4_000_000_000_000,
		lastObsId: null,
		lastObsUsed: false,
		lastObsHash: null,
		lastActSig: null,
		lastActFrameHash: null,
		bootGen: "boot-live",
		shotSeq: 0,
		createdAt: 0,
		lastUsedAt: 0,
	};
}

function writeFakePassCli(dir: string, a: string, b: string): string {
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true, mode: 0o700 });
	mkdirSync(join(dir, "fields"), { recursive: true, mode: 0o700 });
	const items = [
		{ ...logins.plain, urls: [`${a}/login`], has_totp: false },
		{ ...logins.fetch, urls: [`${a}/`], has_totp: false },
		{ ...logins.totp, urls: [a], has_totp: true },
		{ ...logins.other, urls: [`${b}/login`], has_totp: false },
	];
	writeFileSync(join(dir, "items.json"), JSON.stringify(items.map((item) => ({
		share_id: shareId,
		id: item.item,
		title: item.title,
		username: item.username,
		urls: item.urls,
		has_totp: item.has_totp,
	}))), { mode: 0o600 });
	for (const item of items) {
		mkdirSync(join(dir, "fields", item.item), { recursive: true, mode: 0o700 });
		writeFileSync(join(dir, "fields", item.item, "username"), `${item.username}\n`, { mode: 0o600 });
		writeFileSync(join(dir, "fields", item.item, "password"), `${item.password}\n`, { mode: 0o600 });
	}
	const script = `#!/bin/sh
dir='${dir}'
printf '%s\\n' "$*" >> "$dir/argv.log"
case "$1 $2" in
	"info --output") printf '{"personal_access_token_name":"[Agent] goblin-dev"}\\n' ;;
	"item list") cat "$dir/items.json" ;;
	"item view")
		rest=\${3#pass://}
		rest=\${rest#*/}
		item=\${rest%%/*}
		field=\${rest#*/}
		case "$item/$field" in
			*[!A-Za-z0-9_/-]*) exit 3 ;;
		esac
		[ -f "$dir/fields/$item/$field" ] || exit 4
		cat "$dir/fields/$item/$field" ;;
	"item totp") printf '${totpCode}\\n' ;;
	"item create")
		cat > "$dir/created.json"
		printf 'createdLoginItem001\\n' ;;
	*) exit 2 ;;
esac
`;
	const path = join(bin, "pass-cli");
	writeFileSync(path, script, { mode: 0o700 });
	return bin;
}

function argvLog(): string[] {
	const path = join(fakePassDir, "argv.log");
	return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line !== "") : [];
}

function scanCmdlines(label: string): void {
	for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
		let raw: string;
		try {
			raw = readFileSync(join("/proc", pid, "cmdline"), "latin1");
		} catch {
			continue;
		}
		for (const secret of secretValues) if (raw.includes(secret)) cmdlineHits.push(`${label}: pid ${pid}`);
	}
}

async function route(cardId: string | undefined, body?: unknown): Promise<{ status: number; card: z.infer<typeof cardShape> | null; text: string }> {
	const url = new URL(`http://goblin.test/api/app/browser-signins/${childAppId}${cardId === undefined ? "" : `/${cardId}`}?conversationId=${encodeURIComponent(parentId)}`);
	const request = body === undefined
		? new Request(url.href, { method: "GET" })
		: new Request(url.href, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const response = await handleBrowserSigninRoute(request, url, currentService());
	if (response === null) throw new Error("browser sign-in route did not match");
	const text = await response.text();
	httpBodies.push(text);
	const parsed = cardShape.safeParse(JSON.parse(text));
	return { status: response.status, card: parsed.success ? parsed.data : null, text };
}

const cardShape = z.object({
	id: z.string(),
	state: z.string(),
	stage: z.string(),
	pageOrigin: z.string(),
	actionOrigin: z.string(),
	candidates: z.array(z.object({ id: z.string(), title: z.string(), username: z.string(), hasTotp: z.boolean() })),
	reason: z.string().nullable(),
});

function currentService(): BrowserSignins {
	if (service === undefined) throw new Error("browser sign-in service is not running");
	return service;
}

async function addressEvidence(): Promise<{
	location: string;
	documentUrl: string;
	targets: string[];
	history: string[];
	fields: { user: string; password: string; code: string; other: string };
}> {
	const held = currentService().heldBrowser(desktopName);
	const probe = held?.channel ?? connectChannel();
	try {
		const pages = await pageTargets(probe);
		const page = pages[0];
		if (page === undefined) throw new Error("page target is missing");
		let sessionId: string;
		let attachedHere = false;
		if (held !== undefined) {
			const armed = held.requestBound.sessionFor(page.targetId);
			if (armed === undefined) throw new Error("page is not under the sign-in lock");
			sessionId = armed;
		} else {
			sessionId = attachResult.parse(await probe.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })).sessionId;
			attachedHere = true;
		}
		try {
			const history = z.object({
				currentIndex: z.number(),
				entries: z.array(z.object({ url: z.string() }).passthrough()),
			}).parse(await probe.send("Page.getNavigationHistory", {}, sessionId));
			const state = evaluateResult.parse(await probe.send("Runtime.evaluate", {
				expression: `JSON.stringify({ href: location.href, documentUrl: document.URL, values: Object.fromEntries([...document.querySelectorAll("input")].map((input) => [input.name, input.value])) })`,
				returnByValue: true,
			}, sessionId));
			const parsed = z.object({
				href: z.string(),
				documentUrl: z.string(),
				values: z.record(z.string(), z.string()),
			}).parse(JSON.parse(String(state.result.value)));
			return {
				location: parsed.href,
				documentUrl: parsed.documentUrl,
				targets: pages.map((target) => target.url),
				history: history.entries.map((entry) => entry.url),
				fields: {
					user: parsed.values["user"] ?? "",
					password: parsed.values["password"] ?? "",
					code: parsed.values["code"] ?? "",
					other: parsed.values["other"] ?? "",
				},
			};
		} finally {
			if (attachedHere) await probe.send("Target.detachFromTarget", { sessionId });
		}
	} finally {
		if (held === undefined) await closeChannel(probe);
	}
}

async function openCard(path: string): Promise<{ card: BrowserSigninCard; result: Promise<BrowserSigninResult> }> {
	const url = `${fixture("A").origin}${path}`;
	await openPage(url);
	const before = currentService().getForChild(parentId, childId)?.id;
	let settled: BrowserSigninResult | undefined;
	const result = currentService().request(childId, desktopName).then((value) => {
		settled = value;
		results.push(value);
		return value;
	});
	const found = await waitFor("private sign-in card", () => {
		if (settled !== undefined) return { settled };
		const card = currentService().getForChild(parentId, childId);
		return card !== null && card.id !== before && card.state === "open" ? { card } : undefined;
	}, 20_000);
	if ("settled" in found) throw new Error(`sign-in request settled before a card opened: ${JSON.stringify(found.settled)}`);
	return { card: found.card, result };
}

function candidateId(card: BrowserSigninCard, title: string): string {
	const found = card.candidates.find((candidate) => candidate.title === title);
	if (found === undefined) throw new Error(`card has no candidate ${title}`);
	return found.id;
}

function postsTo(path: string, since: number): SeenRequest[] {
	return fixture("A").requests.slice(since).filter((request) => request.method === "POST" && request.path === path);
}

beforeAll(async () => {
	if (!LIVE) return;
	const interfaces = namespaceInterfaces();
	if (interfaces.length !== 1 || interfaces[0] !== "lo") {
		throw new Error(`refusing to launch Chromium outside a loopback-only network namespace (interfaces: ${interfaces.join(", ")}). ${LIVE_TEST_INSTRUCTIONS}`);
	}
	root = mkdtempSync(join(tmpdir(), "goblin-signin-live-"));
	logPath = join(root, "goblin.log");
	setLogLevel("debug");
	setLogFile(logPath);
	serverA = startFixture("A");
	serverB = startFixture("B");
	const proxyPort = await startDenyProxy();
	const policyRoot = join(root, "chromium-policy");
	mkdirSync(join(policyRoot, "policies", "managed"), { recursive: true, mode: 0o700 });
	const policyPath = join(policyRoot, "policies", "managed", "goblin.json");
	writeFileSync(policyPath, `${JSON.stringify({ NetworkPredictionOptions: 2 })}\n`, { mode: 0o644 });
	chmodSync(policyPath, 0o644);
	const wrapper = join(root, "chromium-probe");
	writeFileSync(wrapper, `#!/bin/sh\nexec chromium --no-sandbox --disable-background-networking --disable-component-update --disable-extensions --disable-component-extensions-with-background-pages --no-first-run --no-default-browser-check --disable-preconnect --disable-popup-blocking --host-resolver-rules='MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost' --proxy-server=http://127.0.0.1:${proxyPort} --proxy-bypass-list='<-loopback>' "$@"\n`, { mode: 0o700 });
	const launcher = join(root, "goblin-cdp-launcher");
	const build = Bun.spawnSync(["go", "build", "-trimpath", "-o", launcher, "."], {
		cwd: join(import.meta.dir, "../deploy/desktop/cdp-launcher"),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (build.exitCode !== 0) throw new Error(`launcher build failed: ${build.stderr.toString()}`);
	const socketDir = join(root, "sockets");
	launcherProc = Bun.spawn([
		"unshare", "-rm", "--map-root-user", "sh", "-c",
		'mount --bind "$1" /etc/chromium && shift && exec "$@"',
		"policy-launcher",
		policyRoot,
		launcher,
		"--run-as-current-user",
		"--headless",
		"--socket-dir",
		socketDir,
		"--allow-uid",
		String(process.getuid?.() ?? 1000),
		"--browser",
		wrapper,
	], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		env: { ...Bun.env, HOME: root, DISPLAY: ":99", XDG_RUNTIME_DIR: root, PATH: `${join(import.meta.dir, "../scripts/contained-browser/bin")}:/usr/local/bin:/usr/bin:/bin` },
	});
	const stderr = launcherProc.stderr;
	void (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of stderr) launcherText += decoder.decode(chunk, { stream: true });
	})();
	socketPath = join(socketDir, "cdp.sock");
	await waitFor("launcher socket", () => existsSync(socketPath) ? true : undefined, 20_000);
	fakePassDir = join(root, "fake-pass");
	const fakeBin = writeFakePassCli(fakePassDir, fixture("A").origin, fixture("B").origin);
	process.env["PATH"] = `${fakeBin}:${process.env["PATH"] ?? ""}`;
	const passState = join(root, "pass-state");
	mkdirSync(passState, { recursive: true, mode: 0o700 });
	dbPath = join(root, "state.db");
	db = new Database(dbPath);
	db.run("PRAGMA journal_mode = WAL");
	const store = db;
	service = makeBrowserSignins({
		store: { db: store, get: (id) => id === parentId ? conversation() : null },
		children: { get: (id) => id === childId ? child() : null },
		desktops: { get: (name) => name === desktopName ? desktop() : null },
		pass: makeTaskPass(passState),
		shareId: () => shareId,
		now: () => new Date(),
		browser: () => connectChannel(),
		connect: async (container, options) => {
			const review = await connectAndReviewSigninPage(container, { ...options, connect: () => connectChannel() });
			if (review.kind === "ready") lastPage = review.page;
			return review;
		},
	});
});

afterAll(async () => {
	if (!LIVE) return;
	setLogFile(null);
	for (const channel of channels) channel.close();
	for (const socket of sockets) socket.destroy();
	if (launcherProc !== undefined && launcherProc.exitCode === null) launcherProc.kill("SIGTERM");
	await launcherProc?.exited;
	serverA?.stop();
	serverB?.stop();
	proxy?.close();
	db?.close();
});

describe.skipIf(!LIVE)("browser sign-in card, end to end in a contained Chromium", () => {
	test("a saved login fills and submits only to the reviewed form", async () => {
		const start = fixture("A").requests.length;
		const startB = fixture("B").requests.length;
		const { card, result } = await openCard("/login");
		expect(card.pageOrigin).toBe(fixture("A").origin);
		expect(card.actionOrigin).toBe(fixture("A").origin);
		expect(card.candidates.map((candidate) => candidate.title).sort()).toEqual([logins.totp.title, logins.fetch.title, logins.plain.title].sort());
		const shown = await route(undefined);
		expect(shown.status).toBe(200);
		expect(shown.card?.id).toBe(card.id);
		const decided = await route(card.id, { action: "choose", candidateId: candidateId(card, logins.plain.title) });
		scanCmdlines("saved login");
		expect(decided.status).toBe(200);
		expect(decided.card?.state).toBe("submitted");
		expect(await result).toEqual({ requestId: card.id, outcome: "submitted" });
		const posts = postsTo("/auth", start);
		expect(posts).toHaveLength(1);
		expect(new URLSearchParams(posts[0]?.body ?? "").get("user")).toBe(logins.plain.username);
		expect(new URLSearchParams(posts[0]?.body ?? "").get("password")).toBe(logins.plain.password);
		expect(fixture("B").requests.slice(startB).map((request) => `${request.method} ${request.path}`)).toEqual(["GET /pixel.png"]);
	});

	test("a login form that submits with fetch() signs in", async () => {
		const start = fixture("A").requests.length;
		const { card, result } = await openCard("/fetch-login");
		const decided = await route(card.id, { action: "choose", candidateId: candidateId(card, logins.fetch.title) });
		scanCmdlines("fetch login");
		expect(decided.card?.state).toBe("submitted");
		expect((await result).outcome).toBe("submitted");
		const posts = postsTo("/auth", start);
		expect(posts).toHaveLength(1);
		expect(new URLSearchParams(posts[0]?.body ?? "").get("password")).toBe(logins.fetch.password);
	});

	test("a method=get form hands over before filling and never puts the password in the address", async () => {
		const start = fixture("A").requests.length;
		await openPage(`${fixture("A").origin}/get-login`);
		const result = await currentService().request(childId, desktopName);
		expect(result).toEqual({
			requestId: expect.any(String),
			outcome: "handover",
			reason: "the form would send the password in the page address",
		});
		const evidence = await addressEvidence();
		expect(evidence.location).toContain("/get-login");
		expect(evidence.location).not.toContain(logins.plain.password);
		expect(evidence.documentUrl).not.toContain(logins.plain.password);
		for (const url of [...evidence.targets, ...evidence.history]) expect(url).not.toContain(logins.plain.password);
		expect(evidence.fields).toEqual({ user: "", password: "", code: "", other: "" });
		expect(fixture("A").requests.slice(start).some((request) => request.path === "/get-auth")).toBe(false);
	});

	test("a no-method native GET form is blocked in the page, cleared, and handed over without the password in the address", async () => {
		const start = fixture("A").requests.length;
		const { card, result } = await openCard("/default-get-login");
		const decided = await route(card.id, { action: "choose", candidateId: candidateId(card, logins.plain.title) });
		expect(decided.card?.state).toBe("handover");
		expect(decided.card?.reason).toBe("the form would send the password in the page address");
		expect(await result).toEqual({
			requestId: card.id,
			outcome: "handover",
			reason: "the form would send the password in the page address",
		});
		const evidence = await addressEvidence();
		expect(evidence.location).toContain("/default-get-login");
		expect(evidence.location).not.toContain(logins.plain.password);
		expect(evidence.documentUrl).not.toContain(logins.plain.password);
		for (const url of [...evidence.targets, ...evidence.history]) expect(url).not.toContain(logins.plain.password);
		expect(evidence.fields).toEqual({ user: "", password: "", code: "", other: "" });
		expect(fixture("A").requests.slice(start).some((request) => request.path === "/get-auth")).toBe(false);
	});

	test("hands over, clears the reviewed fields, and types nothing elsewhere when focus moves during a fill", async () => {
		const start = fixture("A").requests.length;
		const { card, result } = await openCard("/focus-race-login");
		const decided = await route(card.id, { action: "manual", username: manualOff.username, password: manualOff.password });
		scanCmdlines("focus race");
		expect(decided.card?.state).toBe("handover");
		expect((await result).outcome).toBe("handover");
		expect(postsTo("/auth", start)).toEqual([]);
		const evidence = await addressEvidence();
		expect(evidence.fields).toEqual({ user: "", password: "", code: "", other: "" });
	});

	test("a saved login with a one-time code asks again and submits the code to the reviewed code form", async () => {
		const start = fixture("A").requests.length;
		const { card, result } = await openCard("/login");
		const chosen = candidateId(card, logins.totp.title);
		const first = await route(card.id, { action: "choose", candidateId: chosen });
		expect(first.card?.state, first.text).toBe("open");
		expect(first.card?.stage).toBe("totp");
		const second = await route(card.id, { action: "choose", candidateId: chosen });
		scanCmdlines("one-time code");
		expect(second.card?.state, second.text).toBe("submitted");
		expect((await result).outcome).toBe("submitted");
		expect(postsTo("/auth", start)).toHaveLength(1);
		const codes = postsTo("/otp", start);
		expect(codes).toHaveLength(1);
		expect(new URLSearchParams(codes[0]?.body ?? "").get("code")).toBe(totpCode);
	});

	test("manual entry with save off signs in and writes nothing to Pass", async () => {
		const start = fixture("A").requests.length;
		const argvBefore = argvLog().length;
		const { card, result } = await openCard("/login");
		const decided = await route(card.id, { action: "manual", username: manualOff.username, password: manualOff.password });
		scanCmdlines("manual save off");
		expect(decided.card?.state).toBe("submitted");
		expect((await result).outcome).toBe("submitted");
		expect(new URLSearchParams(postsTo("/auth", start)[0]?.body ?? "").get("password")).toBe(manualOff.password);
		expect(argvLog().slice(argvBefore).filter((line) => line.startsWith("item create"))).toEqual([]);
		expect(existsSync(join(fakePassDir, "created.json"))).toBe(false);
	});

	test("manual entry with save on stores the login through stdin, never argv", async () => {
		const start = fixture("A").requests.length;
		const argvBefore = argvLog().length;
		const { card, result } = await openCard("/login");
		const decided = await route(card.id, { action: "manual", username: manualOn.username, password: manualOn.password, saveToPass: true });
		scanCmdlines("manual save on");
		expect(decided.card?.state).toBe("submitted");
		expect((await result).outcome).toBe("submitted");
		expect(postsTo("/auth", start)).toHaveLength(1);
		expect(argvLog().slice(argvBefore)).toContain(`item create login --share-id ${shareId} --from-template -`);
		const created = z.object({ title: z.string(), username: z.string(), password: z.string(), urls: z.array(z.string()) })
			.parse(JSON.parse(readFileSync(join(fakePassDir, "created.json"), "utf8")));
		expect(created).toEqual({
			title: `${fixture("A").origin} login`,
			username: manualOn.username,
			password: manualOn.password,
			urls: [`${fixture("A").origin}/login`],
		});
	});

	test("a card goes stale when the page reloads, and nothing is read or sent", async () => {
		const start = fixture("A").requests.length;
		const { card, result } = await openCard("/login");
		const page = lastPage;
		if (page === undefined) throw new Error("reviewed page was not captured");
		const argvBefore = argvLog().length;
		await page.channel.send("Page.reload", {}, page.sessionId);
		await sleep(750);
		const decided = await route(card.id, { action: "choose", candidateId: candidateId(card, logins.plain.title) });
		expect(decided.card?.state).toBe("handover");
		expect((await result).outcome).toBe("handover");
		expect(argvLog().slice(argvBefore)).toEqual([]);
		expect(postsTo("/auth", start)).toEqual([]);
	});

	test("after a fill, captures stay off until the page is clean, and the check runs before every capture", async () => {
		const gate = async (): Promise<string> => {
			const checked = await currentService().captureGate(childId, desktopName);
			return checked.ok ? "ok" : checked.reason;
		};
		const signIn = async (path: string): Promise<void> => {
			const { card, result } = await openCard(path);
			await route(card.id, { action: "choose", candidateId: candidateId(card, logins.plain.title) });
			expect((await result).outcome).toBe("submitted");
			await waitFor(`submitted page ${path}`, async () => {
				const held = currentService().heldBrowser(desktopName);
				if (held === undefined) return undefined;
				const pages = await pageTargets(held.channel);
				return pages.some((target) => target.url.includes("/auth")) ? true : undefined;
			});
		};
		const rows: Array<{ page: string; gate: string }> = [];
		await signIn("/login?variant=echo");
		rows.push({ page: "password shown in page text", gate: await gate() });
		await signIn("/login?variant=canvas");
		rows.push({ page: "canvas", gate: await gate() });
		await signIn("/login?variant=keep");
		rows.push({ page: "filled username still in a field", gate: await gate() });
		await signIn("/login");
		rows.push({ page: "clean submitted page", gate: await gate() });
		const held = currentService().heldBrowser(desktopName);
		if (held === undefined) throw new Error("held sign-in browser is missing");
		const submittedPage = (await pageTargets(held.channel)).find((target) => target.url.includes("/auth"));
		if (submittedPage === undefined) throw new Error("submitted page is missing");
		const sessionId = held.requestBound.sessionFor(submittedPage.targetId);
		if (sessionId === undefined) throw new Error("submitted page is not under the sign-in lock");
		await held.channel.send("Runtime.evaluate", { expression: `document.body.append(${JSON.stringify(logins.plain.password)})` }, sessionId);
		rows.push({ page: "clean page later shows the password", gate: await gate() });
		const fetched = await openCard("/fetch-login");
		await route(fetched.card.id, { action: "choose", candidateId: candidateId(fetched.card, logins.fetch.title) });
		expect((await fetched.result).outcome).toBe("submitted");
		rows.push({ page: "fetch() sign-in stays on the form document", gate: await gate() });
		expect(rows.map((row) => row.gate.includes("captures are off") ? row.gate.replace(/^captures are off until the page is clear: /, "").replace(/\. Ask the operator to take over\.$/, "") : row.gate)).toEqual([
			"page text still shows a filled secret",
			"the page draws on a canvas the check cannot read",
			"a form field still holds a filled value",
			"ok",
			"page text still shows a filled secret",
			"the page has not left the sign-in document",
		]);
		expect((await currentService().captureGate("app/another-child", desktopName)).ok).toBe(false);
	});

	test("the session ends with the task: tabs, cookies and site storage are cleared, then other tasks may claim", async () => {
		await openCard("/login").then(async ({ card, result }) => {
			await route(card.id, { action: "choose", candidateId: candidateId(card, logins.plain.title) });
			expect((await result).outcome).toBe("submitted");
		});
		const held = currentService().heldBrowser(desktopName);
		if (held === undefined) throw new Error("held sign-in browser is missing");
		const cookiesBefore = z.object({ cookies: z.array(z.unknown()) }).parse(await held.channel.send("Storage.getCookies", {})).cookies.length;
		expect(cookiesBefore).toBeGreaterThan(0);
		await expect(currentService().claimGuard(desktopName, { kind: "conversation", id: childId })).resolves.toBeUndefined();
		await currentService().endTask(childId, desktopName);
		const after = connectChannel();
		const cookiesAfter = z.object({ cookies: z.array(z.unknown()) }).parse(await after.send("Storage.getCookies", {})).cookies.length;
		const pagesAfter = (await pageTargets(after)).map((target) => target.url);
		await closeChannel(after);
		const holds = db?.query("SELECT COUNT(*) AS n FROM browser_signin_holds").get() as { n: number } | null;
		expect({ cookiesAfter, pagesAfter, holds: holds?.n }).toEqual({ cookiesAfter: 0, pagesAfter: ["about:blank"], holds: 0 });
		await openPage(`${fixture("A").origin}/after-clear`);
		const check = connectChannel();
		const page = (await pageTargets(check)).find((target) => target.url.endsWith("/after-clear"));
		if (page === undefined) throw new Error("after-clear page is missing");
		const { sessionId } = attachResult.parse(await check.send("Target.attachToTarget", { targetId: page.targetId, flatten: true }));
		const stored = evaluateResult.parse(await check.send("Runtime.evaluate", { expression: "localStorage.getItem('goblin-live')", returnByValue: true }, sessionId));
		await check.send("Target.detachFromTarget", { sessionId });
		await closeChannel(check);
		expect(stored.result.value).toBeNull();
		await expect(currentService().claimGuard(desktopName, { kind: "conversation", id: "app/another-child" })).resolves.toBeUndefined();
		expect((await currentService().captureGate(childId, desktopName)).ok).toBe(true);
	});

	test("take control after a dropped held line leaves one blank page that survives, with the session cookie and hold row kept", async () => {
		const { card, result } = await openCard("/login");
		const decided = await route(card.id, { action: "choose", candidateId: candidateId(card, logins.plain.title) });
		expect(decided.card?.state).toBe("submitted");
		expect((await result).outcome).toBe("submitted");
		const held = currentService().heldBrowser(desktopName);
		if (held === undefined) throw new Error("held sign-in browser is missing");
		await waitFor("submitted page", async () => {
			const pages = await pageTargets(held.channel);
			return pages.some((target) => target.url.includes("/auth")) ? true : undefined;
		});
		const cookieNames = async (channel: BrowserChannel): Promise<string[]> =>
			z.object({ cookies: z.array(z.object({ name: z.string() }).passthrough()) })
				.parse(await channel.send("Storage.getCookies", {}))
				.cookies.map((cookie) => cookie.name);
		expect(await cookieNames(held.channel)).toContain("goblin-live-session");
		held.channel.close();
		await sleep(150);
		await currentService().claimGuard(desktopName, { kind: "operator" });
		expect(currentService().heldBrowser(desktopName)).toBeUndefined();
		const holds = db?.query("SELECT COUNT(*) AS n FROM browser_signin_holds").get() as { n: number } | null;
		expect(holds?.n).toBe(1);
		const probe = connectChannel();
		try {
			await waitFor("recovered blank page", async () => {
				const targets = await pageTargets(probe);
				return targets.length === 1 && targets[0]?.url === "about:blank" ? true : undefined;
			}, 10_000);
			await sleep(2_000);
			const later = await pageTargets(probe);
			expect(later.map((target) => target.url)).toEqual(["about:blank"]);
			expect(await cookieNames(probe)).toContain("goblin-live-session");
		} finally {
			await closeChannel(probe);
		}
	});

	test("a held lock loads a same-origin redirect, denies a cross-origin top-level navigation, and ends with the task", async () => {
		const startA = fixture("A").requests.length;
		const { card, result } = await openCard("/login?variant=redirect");
		const decided = await route(card.id, { action: "choose", candidateId: candidateId(card, logins.plain.title) });
		expect(decided.card?.state).toBe("submitted");
		expect((await result).outcome).toBe("submitted");
		await waitFor("same-origin redirect after submit", async () => {
			const held = currentService().heldBrowser(desktopName);
			if (held === undefined) return undefined;
			const pages = await pageTargets(held.channel);
			return pages.some((target) => target.url.endsWith("/landing")) ? true : undefined;
		}, 15_000);
		expect(fixture("A").requests.slice(startA).some((request) => request.method === "GET" && request.path === "/landing")).toBe(true);
		const gateStart = performance.now();
		const gate = await currentService().captureGate(childId, desktopName);
		expect(gate.ok).toBe(true);
		expect(performance.now() - gateStart).toBeLessThan(30_000);
		const held = currentService().heldBrowser(desktopName);
		if (held === undefined) throw new Error("held sign-in browser is missing");
		const landing = (await pageTargets(held.channel)).find((target) => target.url.endsWith("/landing"));
		if (landing === undefined) throw new Error("redirected page is missing");
		const sessionId = held.requestBound.sessionFor(landing.targetId);
		if (sessionId === undefined) throw new Error("redirected page is not under the sign-in lock");
		const startB = fixture("B").requests.length;
		await held.channel.send("Runtime.evaluate", { expression: `location.href = ${JSON.stringify(`${fixture("B").origin}/evil`)}` }, sessionId);
		await sleep(750);
		expect(fixture("B").requests.slice(startB)).toEqual([]);
		const refused = await currentService().captureGate(childId, desktopName);
		expect(refused.ok).toBe(false);
		expect(refused.ok ? "" : refused.reason).toContain(`the page tried to leave the signed-in site (${fixture("B").origin})`);
		await currentService().endTask(childId, desktopName);
		const holds = db?.query("SELECT COUNT(*) AS n FROM browser_signin_holds").get() as { n: number } | null;
		expect(holds?.n).toBe(0);
		const after = connectChannel();
		const pagesAfter = (await pageTargets(after)).map((target) => target.url);
		const cookiesAfter = z.object({ cookies: z.array(z.unknown()) }).parse(await after.send("Storage.getCookies", {})).cookies.length;
		await closeChannel(after);
		expect(pagesAfter.every((url) => url === "about:blank")).toBe(true);
		expect(cookiesAfter).toBe(0);
	});

	test("no secret reaches model results, HTTP responses, logs, the database, or any process argv", async () => {
		await sleep(200);
		const dbRows = JSON.stringify(currentService().attention()) +
			JSON.stringify(db?.query("SELECT * FROM browser_signin_requests").all() ?? []);
		const dbFiles = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
			.filter((path) => existsSync(path))
			.map((path) => readFileSync(path, "latin1"))
			.join("\n");
		const logText = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
		const views: Record<string, string> = {
			modelResults: JSON.stringify(results),
			httpResponses: httpBodies.join("\n"),
			log: logText,
			databaseRows: dbRows,
			databaseFiles: dbFiles,
			passArgv: argvLog().join("\n"),
			launcherStderr: launcherText,
		};
		scanCmdlines("final");
		const leaks: string[] = [];
		for (const [view, text] of Object.entries(views)) {
			for (const secret of secretValues) if (text.includes(secret)) leaks.push(view);
		}
		expect(results.length).toBeGreaterThanOrEqual(6);
		expect(logText).toContain("browser sign-in request settled");
		expect(leaks).toEqual([]);
		expect(cmdlineHits).toEqual([]);
		expect(proxyDenials.filter((denial) => denial.includes(" 127.0.0.1:"))).toEqual([]);
		expect(fixture("B").requests.every((request) => request.method === "GET" && request.path === "/pixel.png")).toBe(true);
	});
});
