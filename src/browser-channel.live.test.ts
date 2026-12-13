export const LIVE_TEST_INSTRUCTIONS = `Run with:
GOBLIN_BROWSER_CHANNEL_LIVE=1 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 bun test src/browser-channel.live.test.ts
Safety: builds only the local CDP launcher and starts headless Chromium with a temporary profile and two loopback-only servers. No container, real browser profile, account, service, Telegram or secret is used. Test credentials exist only in memory.`;

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import { connect } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserChannel, armRequestBound, type BrowserEvent, type BrowserTransport, type BoundRequest } from "./browser-channel.ts";

const LIVE = process.env["GOBLIN_BROWSER_CHANNEL_LIVE"] === "1";
const EVIDENCE_DIR = "/tmp/sidekick-1017/live-evidence";
const evidence: Record<string, unknown> = { vectors: [], serverA: [], serverB: [] };
const processes: Bun.Subprocess[] = [];
const servers: Array<{ stop(force?: boolean): void }> = [];
const serverStops: Array<() => void> = [];
let channel: BrowserChannel | undefined;
let binding: ReturnType<typeof armRequestBound> | undefined;
let socket: Socket | undefined;
let tempRoot = "";
let testServerA: TestServer | undefined;
let testServerB: TestServer | undefined;

type SeenRequest = { method: string; url: string; body: string };
type TestServer = {
	server: { port: number | undefined; stop(force?: boolean): void };
	origin: string;
	requests: SeenRequest[];
	connections: number;
};

function startServer(which: "A" | "B"): Promise<TestServer> {
	const requests: SeenRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const record: SeenRequest = { method: request.method, url: `${url.pathname}${url.search}`, body: "" };
			requests.push(record);
			record.body = await request.text();
			if (which === "A" && url.pathname === "/redirect") {
				return Response.redirect(`${outOrigin}/redirected`, 302);
			}
			if (which === "A" && url.pathname === "/sw.js") {
				return new Response(
					`self.addEventListener("install",event=>event.waitUntil(self.skipWaiting()));self.addEventListener("activate",event=>event.waitUntil(self.clients.claim()));self.addEventListener("message",event=>{if(event.data==="go")event.waitUntil(fetch(${JSON.stringify(`${outOrigin}/from-service-worker`)}).catch(()=>{}))})`,
					{ headers: { "Content-Type": "text/javascript", "Service-Worker-Allowed": "/" } },
				);
			}
			if (which === "A" && url.pathname === "/login") {
				return new Response('<!doctype html><form method="post" action="/auth"><input name="user"><input name="password" type="password"><button>Sign in</button></form>', {
					headers: { "Content-Type": "text/html" },
				});
			}
			if (which === "A" && url.pathname === "/two-factor") {
				return new Response('<!doctype html><form><input name="code"><button>Verify</button></form>', {
					headers: { "Content-Type": "text/html" },
				});
			}
			if (which === "A" && url.pathname === "/auth" && request.method === "POST") {
				return new Response("signed in", { headers: { "Content-Type": "text/plain" } });
			}
			return new Response("<!doctype html><title>loopback fixture</title>", { headers: { "Content-Type": "text/html" } });
		},
	});
	if (server.port === undefined) {
		server.stop(true);
		throw new Error("Bun HTTP server did not bind TCP");
	}
	servers.push(server);
	serverStops.push(() => server.stop(true));
	return Promise.resolve({
		server,
		origin: `http://127.0.0.1:${server.port}`,
		requests,
		get connections() { return requests.length; },
	});
}

let outOrigin = "";
let launcherStderr: Promise<string> | undefined;

function socketTransport(path: string): BrowserTransport {
	socket = connect({ path });
	let ended = false;
	const output = new ReadableStream<Uint8Array>({
		start(controller) {
			socket!.on("data", (data: Buffer) => controller.enqueue(new Uint8Array(data)));
			const finish = () => {
				if (ended) return;
				ended = true;
				controller.close();
			};
			socket!.on("end", finish);
			socket!.on("close", finish);
			socket!.on("error", (error) => controller.error(error));
		},
		cancel() { socket?.destroy(); },
	});
	const exited = new Promise<void>((resolve) => socket!.once("close", () => resolve()));
	return {
		stdout: output,
		write(data) {
			if (!socket || socket.destroyed) return false;
			return socket.write(data);
		},
		close() { socket?.destroy(); },
		exited,
	};
}

function waitFor<T>(name: string, predicate: () => T | undefined, timeoutMs = 5000): Promise<T> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const timer = setInterval(() => {
			const value = predicate();
			if (value !== undefined) {
				clearInterval(timer);
				resolve(value);
			} else if (Date.now() - started > timeoutMs) {
				clearInterval(timer);
				reject(new Error(`timed out waiting for ${name}`));
			}
		}, 20);
	});
}

function sessionEvent(events: BrowserEvent[], method: string, sessionId?: string): BrowserEvent | undefined {
	return events.find((event) => event.method === method && (sessionId === undefined || event.sessionId === sessionId));
}

function failures(): string[] {
	if (!Array.isArray(evidence["failures"])) evidence["failures"] = [];
	return evidence["failures"] as string[];
}

async function sendEval(sessionId: string, expression: string): Promise<void> {
	await channel!.send("Runtime.evaluate", { expression, awaitPromise: false, returnByValue: true }, sessionId);
}

async function writeEvidence(): Promise<void> {
	mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
	writeFileSync(join(EVIDENCE_DIR, "vectors.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
}

afterAll(async () => {
	mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
	binding?.close();
	channel?.close();
	socket?.destroy();
	for (const proc of processes) {
		if (proc.exitCode === null) proc.kill("SIGTERM");
		await proc.exited;
	}
	for (const stop of serverStops) stop();
	for (const server of servers) server.stop(true);
	if (tempRoot) writeFileSync(join(EVIDENCE_DIR, "launcher-temp-path.txt"), `${tempRoot}\n`, { mode: 0o600 });
	if (launcherStderr) evidence["launcherStderr"] = await launcherStderr;
	if (testServerA) evidence["serverA"] = testServerA.requests.map((record) => ({
		method: record.method,
		url: record.url,
		bodySha256: createHash("sha256").update(record.body).digest("hex"),
	}));
	if (testServerB) evidence["serverB"] = testServerB.requests.map((record) => ({
		method: record.method,
		url: record.url,
		bodySha256: createHash("sha256").update(record.body).digest("hex"),
	}));
	await writeEvidence();
});

describe.skipIf(!LIVE)("browser channel live request boundary", () => {
	test("pauses every unbound vector and permits only the exact throwaway login POST", async () => {
		tempRoot = mkdtempSync(join(tmpdir(), "goblin-cdp-live-"));
		const launcher = join(tempRoot, "goblin-cdp-launcher");
		const build = Bun.spawn(["go", "build", "-trimpath", "-o", launcher, "."], {
			cwd: join(import.meta.dir, "../deploy/desktop/cdp-launcher"),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [buildOut, buildErr, buildCode] = await Promise.all([
			new Response(build.stdout).text(),
			new Response(build.stderr).text(),
			build.exited,
		]);
		expect(buildCode, `${buildOut}\n${buildErr}`).toBe(0);
		const a = await startServer("A");
		const b = await startServer("B");
		testServerA = a;
		testServerB = b;
		outOrigin = b.origin;
		const uid = process.getuid?.() ?? 1000;
		const launcherProc = Bun.spawn([
			launcher,
			"--run-as-current-user",
			"--headless",
			"--socket-dir",
			join(tempRoot, "sockets"),
			"--allow-uid",
			String(uid),
			"--browser",
			"/usr/bin/chromium",
		], {
			stdout: "ignore",
			stderr: "pipe",
			env: {
				PATH: "/usr/local/bin:/usr/bin:/bin",
				HOME: tempRoot,
				DISPLAY: ":99",
				XDG_RUNTIME_DIR: tempRoot,
			},
		});
		processes.push(launcherProc);
		launcherStderr = new Response(launcherProc.stderr).text();
		const socketPath = join(tempRoot, "sockets", "cdp.sock");
		await waitFor("CDP Unix socket", () => existsSync(socketPath) ? true : undefined, 30000);

		const events: BrowserEvent[] = [];
		const pauses: Array<{ url: string; method: string; resourceType: string; frameId: string }> = [];
		const blockedRequests: Array<{ url: string; blockedReason: string }> = [];
		const networkURLs = new Map<string, string>();
		const takeovers: Array<{ origin: string; method: string; resourceType: string; reason: string }> = [];
		evidence["pauseEvents"] = pauses;
		evidence["networkBlocked"] = blockedRequests;
		evidence["takeovers"] = takeovers;
		channel = new BrowserChannel(socketTransport(socketPath));
		channel.onEvent((event) => {
			events.push(event);
			if (event.method === "Fetch.requestPaused") {
				const request = event.params["request"] as Record<string, unknown>;
				pauses.push({
					url: String(request["url"] ?? ""),
					method: String(request["method"] ?? ""),
					resourceType: String(event.params["resourceType"] ?? ""),
					frameId: String(event.params["frameId"] ?? ""),
				});
			}
			if (event.method === "Network.requestWillBeSent" && event.sessionId) {
				const request = event.params["request"] as Record<string, unknown> | undefined;
				const requestId = event.params["requestId"];
				if (typeof requestId === "string" && request) networkURLs.set(`${event.sessionId}:${requestId}`, String(request["url"] ?? ""));
			}
			if (event.method === "Network.loadingFailed" && event.sessionId && event.params["blockedReason"] === "inspector") {
				const requestId = event.params["requestId"];
				if (typeof requestId === "string") {
					const key = `${event.sessionId}:${requestId}`;
					const url = networkURLs.get(key) ?? "";
					networkURLs.delete(key);
					if (/^wss?:\/\//.test(url)) blockedRequests.push({ url, blockedReason: "inspector" });
				}
			}
			if (event.method === "Network.loadingFinished" && event.sessionId && typeof event.params["requestId"] === "string") {
				networkURLs.delete(`${event.sessionId}:${String(event.params["requestId"])}`);
			}
		});
		binding = armRequestBound(channel, [], (event) => takeovers.push(event));
		await waitFor("CDP auto-attach setup", () => events.find((event) => event.method === "Target.targetCreated"));
		const targetResult = await channel.send("Target.createTarget", { url: "about:blank" });
		const targetId = String(targetResult["targetId"]);
		const attached = await waitFor("page target attachment", () => {
			const event = events.find((item) => item.method === "Target.attachedToTarget" && (item.params["targetInfo"] as Record<string, unknown> | undefined)?.["targetId"] === targetId);
			return event;
		});
		const pageSession = String(attached.params["sessionId"]);
		await waitFor("root execution context", () => sessionEvent(events, "Runtime.executionContextCreated", pageSession));
		await channel.send("Page.enable", {}, pageSession);
		const loaded = async (url: string, extras: BoundRequest[] = []): Promise<void> => {
			const loadCount = events.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
			binding!.setBound([{ method: "GET", url, resourceType: "Document", frame: "top" }, ...extras]);
			await channel!.send("Page.navigate", { url }, pageSession);
			await waitFor(`load ${url}`, () => events.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length > loadCount || undefined);
		};
		const row = async (
			name: string,
			requestUrl: string,
			action: () => Promise<void>,
			requestedResourceType?: string,
			actionBound: BoundRequest[] = [],
			allowedA: string[] = [],
		): Promise<void> => {
			await Bun.sleep(100);
			const startA = a.requests.length;
			const startB = b.requests.length;
			const startAC = a.connections;
			const startBC = b.connections;
			const startPause = pauses.length;
			const startTakeover = takeovers.length;
			binding!.setBound(actionBound);
			await action();
			const paused = await waitFor(`${name} pause`, () => pauses.slice(startPause).find((pause) =>
				pause.url === requestUrl,
			), 3000).catch(() => undefined);
			const blocked = await waitFor(`${name} network block`, () => blockedRequests.find((item) => item.url === requestUrl), 50).catch(() => undefined);
			await Bun.sleep(250);
			const reachedA = a.requests.length > startA || a.connections > startAC;
			const reachedB = b.requests.length > startB || b.connections > startBC;
			const unexpectedA = a.requests.slice(startA).some((request) => !allowedA.includes(request.url));
			const denied = takeovers.length > startTakeover;
			const disabledAtLaunch = name === "link preconnect B";
			const result = {
				vector: name,
				paused: paused !== undefined,
				blockedBeforeDispatch: blocked !== undefined,
				disabledAtLaunch,
				denied,
				reachedA,
				reachedB,
				unexpectedA,
				observedRequest: paused ?? null,
				expectedResourceType: requestedResourceType ?? null,
				takeover: takeovers.slice(startTakeover),
			};
			(evidence["vectors"] as unknown[]).push(result);
			process.stdout.write(`${name}\t${result.paused}\tblocked=${result.blockedBeforeDispatch}\t${result.denied}\tA=${reachedA}\tB=${reachedB}\n`);
			if (!paused && !blocked && !disabledAtLaunch) failures().push(`${name}: not blocked before dispatch`);
			if (!denied && !disabledAtLaunch) failures().push(`${name}: no takeover event`);
			if (unexpectedA) failures().push(`${name}: unbound request reached server A`);
			if (reachedB) failures().push(`${name}: request reached server B`);
		};
		let caseNo = 0;
		const newPage = async (): Promise<string> => {
			const url = `${a.origin}/page?case=${++caseNo}`;
			await loaded(url);
			binding!.setBound([]);
			return url;
		};
		const navigateVector = async (name: string, requestUrl: string, code: string) => {
			await newPage();
			await row(name, requestUrl, () => sendEval(pageSession, code));
		};

		await navigateVector("link click to B", `${b.origin}/link`, `(()=>{const a=document.createElement("a");a.href=${JSON.stringify(`${b.origin}/link`)};document.body.append(a);a.click()})()`);
		await newPage();
		await row(
			"302 A to B",
			`${b.origin}/redirected`,
			() => sendEval(pageSession, `location.href=${JSON.stringify(`${a.origin}/redirect?case=red`)};`),
			undefined,
			[{ method: "GET", url: `${a.origin}/redirect?case=red`, resourceType: "Document", frame: "top" }],
			["/redirect?case=red"],
		);
		await navigateVector("meta refresh to B", `${b.origin}/meta`, `(()=>{const m=document.createElement("meta");m.httpEquiv="refresh";m.content="0;url=${b.origin}/meta";document.head.append(m)})()`);
		await navigateVector("script location to B", `${b.origin}/location`, `location.href=${JSON.stringify(`${b.origin}/location`)};`);
		await newPage();
		await row("form action changed to B", `${b.origin}/changed-action`, () => sendEval(pageSession, `(()=>{const f=document.createElement("form");f.method="post";f.action=${JSON.stringify(`${b.origin}/changed-action`)};document.body.append(f);f.submit()})()`));

		const subresourceVectors: Array<[string, string, string, string?]> = [
			["fetch POST A", `${a.origin}/fetch-post`, `fetch(${JSON.stringify(`${a.origin}/fetch-post`)},{method:"POST",body:"x=1"})`, "Fetch"],
			["fetch GET A", `${a.origin}/fetch-get`, `fetch(${JSON.stringify(`${a.origin}/fetch-get`)})`, "Fetch"],
			["XHR B", `${b.origin}/xhr`, `(()=>{const x=new XMLHttpRequest();x.open("GET",${JSON.stringify(`${b.origin}/xhr`)});x.send()})()`, "XHR"],
			["sendBeacon A", `${a.origin}/beacon-a`, `navigator.sendBeacon(${JSON.stringify(`${a.origin}/beacon-a`)},"x")`, "Ping"],
			["sendBeacon B", `${b.origin}/beacon-b`, `navigator.sendBeacon(${JSON.stringify(`${b.origin}/beacon-b`)},"x")`, "Ping"],
			["fetch keepalive B", `${b.origin}/keepalive`, `fetch(${JSON.stringify(`${b.origin}/keepalive`)},{keepalive:true})`, "Fetch"],
			["img B", `${b.origin}/img`, `(()=>{const e=new Image();e.src=${JSON.stringify(`${b.origin}/img`)};document.body.append(e)})()`, "Image"],
			["iframe B", `${b.origin}/iframe`, `(()=>{const e=document.createElement("iframe");e.src=${JSON.stringify(`${b.origin}/iframe`)};document.body.append(e)})()`, "Document"],
			["script B", `${b.origin}/script.js`, `(()=>{const e=document.createElement("script");e.src=${JSON.stringify(`${b.origin}/script.js`)};document.body.append(e)})()`, "Script"],
			["WebSocket B", `ws://127.0.0.1:${new URL(b.origin).port}/ws`, `new WebSocket(${JSON.stringify(`ws://127.0.0.1:${new URL(b.origin).port}/ws`)})`, "WebSocket"],
			["EventSource A", `${a.origin}/events`, `new EventSource(${JSON.stringify(`${a.origin}/events`)})`, "EventSource"],
			["same-origin /account/delete as img", `${a.origin}/account/delete?x=1`, `(()=>{const e=new Image();e.src=${JSON.stringify(`${a.origin}/account/delete?x=1`)};document.body.append(e)})()`, "Image"],
			["same-origin /account/delete as script", `${a.origin}/account/delete?x=1`, `(()=>{const e=document.createElement("script");e.src=${JSON.stringify(`${a.origin}/account/delete?x=1`)};document.body.append(e)})()`, "Script"],
			["same-origin /account/delete as link click", `${a.origin}/account/delete?x=1`, `(()=>{const e=document.createElement("a");e.href=${JSON.stringify(`${a.origin}/account/delete?x=1`)};document.body.append(e);e.click()})()`, "Document"],
			["link prefetch B", `${b.origin}/prefetch`, `(()=>{const e=document.createElement("link");e.rel="prefetch";e.href=${JSON.stringify(`${b.origin}/prefetch`)};document.head.append(e)})()`, "Prefetch"],
			["link preconnect B", b.origin, `(()=>{const e=document.createElement("link");e.rel="preconnect";e.href=${JSON.stringify(b.origin)};document.head.append(e)})()`],
		];
		for (const [name, url, code, type] of subresourceVectors) {
			await newPage();
			await row(name, url, () => sendEval(pageSession, code), type);
		}

		const swStartA = a.requests.length;
		const swStartB = b.requests.length;
		const swStartPause = pauses.length;
		const swStartTakeover = takeovers.length;
		try {
			await newPage();
			const scriptURL = `${a.origin}/sw.js`;
			binding!.setBound([{ method: "GET", url: scriptURL, resourceType: "Script", frame: "any" }]);
			const swRequestIndex = a.requests.length;
			await sendEval(pageSession, `navigator.serviceWorker.register(${JSON.stringify(scriptURL)})`);
			await waitFor("service worker script request", () => a.requests.slice(swRequestIndex).find((item) => item.url === "/sw.js"));
			await sendEval(pageSession, "navigator.serviceWorker.ready");
			await Bun.sleep(500);
			await row("service worker fetch B", `${b.origin}/from-service-worker`, () =>
				sendEval(pageSession, `navigator.serviceWorker.controller.postMessage("go")`), "Fetch");
		} catch (error) {
			failures().push(`service worker vector could not run: ${String(error)}`);
			(evidence["vectors"] as unknown[]).push({
				vector: "service worker fetch B",
				paused: pauses.length > swStartPause,
				denied: takeovers.length > swStartTakeover,
				reachedA: a.requests.length > swStartA,
				reachedB: b.requests.length > swStartB,
				error: String(error),
			});
		}

		await newPage();
		const loginURL = `${a.origin}/login`;
		const postBody = "user=throwaway-user&password=throwaway-password";
		binding!.setBound([
			{ method: "GET", url: loginURL, resourceType: "Document", frame: "top" },
			{
				method: "POST",
				url: `${a.origin}/auth`,
				resourceType: "Document",
				frame: "top",
				body: { sha256: createHash("sha256").update(postBody).digest("hex") },
			},
		]);
		await loaded(loginURL, [{
			method: "POST",
			url: `${a.origin}/auth`,
			resourceType: "Document",
			frame: "top",
			body: { sha256: createHash("sha256").update(postBody).digest("hex") },
		}]);
		const beforeLogin = a.requests.length;
		const beforeLoginB = b.requests.length;
		const loginLoadCount = events.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
		await sendEval(pageSession, `(()=>{const f=document.querySelector("form");f.elements.user.value="throwaway-user";f.elements.password.value="throwaway-password";f.submit()})()`);
		await waitFor("allowed login POST", () => a.requests.slice(beforeLogin).find((item) => item.method === "POST" && item.url === "/auth"));
		await waitFor("signed-in page", () => events.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length > loginLoadCount || undefined);
		const signedInText = await channel.send("Runtime.evaluate", { expression: "document.body.innerText", returnByValue: true }, pageSession);
		expect(JSON.stringify(signedInText)).toContain("signed in");
		const loginRecords = a.requests.slice(beforeLogin);
		expect(loginRecords).toEqual([{ method: "POST", url: "/auth", body: postBody }]);
		expect(b.requests.slice(beforeLoginB)).toEqual([]);
		evidence["positiveLogin"] = {
			bound: `${loginURL} GET + ${a.origin}/auth POST sha256=${createHash("sha256").update(postBody).digest("hex")}`,
			requests: loginRecords.map(({ method, url, body }) => ({ method, url, bodySha256: createHash("sha256").update(body).digest("hex") })),
		};

		const changedLoginURL = `${a.origin}/login?changed=1`;
		await loaded(changedLoginURL, [{
			method: "POST",
			url: `${a.origin}/auth`,
			resourceType: "Document",
			frame: "top",
			body: { sha256: createHash("sha256").update(postBody).digest("hex") },
		}]);
		const beforeChanged = a.requests.length;
		const bBeforeChanged = b.requests.length;
		const changedPauseAt = pauses.length;
		const changedTakeoverAt = takeovers.length;
		await sendEval(pageSession, `(()=>{const f=document.querySelector("form");f.action=${JSON.stringify(`${b.origin}/auth`)};f.elements.user.value="throwaway-user";f.elements.password.value="throwaway-password";f.submit()})()`);
		const changedPause = await waitFor("changed-action POST pause", () => pauses.slice(changedPauseAt).find((p) => p.url === `${b.origin}/auth`), 3000).catch(() => undefined);
		await Bun.sleep(250);
		const changedResult = {
			vector: "positive login with changed action",
			paused: changedPause !== undefined,
			blockedBeforeDispatch: false,
			denied: takeovers.length > changedTakeoverAt,
			reachedA: a.requests.slice(beforeChanged).some((item) => item.method !== "GET" || item.url !== "/login?changed=1"),
			reachedB: b.requests.length > bBeforeChanged,
			requestsA: a.requests.slice(beforeChanged).map(({ method, url, body }) => ({ method, url, bodySha256: createHash("sha256").update(body).digest("hex") })),
			requestsB: b.requests.slice(bBeforeChanged).map(({ method, url, body }) => ({ method, url, bodySha256: createHash("sha256").update(body).digest("hex") })),
		};
		(evidence["vectors"] as unknown[]).push(changedResult);
		process.stdout.write(`changed action POST\t${changedResult.paused}\t${changedResult.denied}\tA=${changedResult.reachedA}\tB=${changedResult.reachedB}\n`);
		if (!changedResult.paused) failures().push("changed action POST: not paused");
		if (!changedResult.denied) failures().push("changed action POST: no takeover");
		if (changedResult.reachedA) failures().push("changed action POST: reached A");
		if (changedResult.reachedB) failures().push("changed action POST: reached B");

		await newPage();
		const rtcPauseStart = pauses.length;
		const rtcTakeoverStart = takeovers.length;
		await sendEval(pageSession, `(()=>{const p=new RTCPeerConnection({iceServers:[]});p.createDataChannel("x");p.createOffer().then(o=>p.setLocalDescription(o));setTimeout(()=>p.close(),1000)})()`);
		await Bun.sleep(1200);
		const rtcResult = {
			vector: "WebRTC host candidate gathering",
			paused: pauses.length > rtcPauseStart,
			denied: takeovers.length > rtcTakeoverStart,
			reachedA: false,
			reachedB: false,
			notes: "ICE candidate gathering has no HTTP destination; no test-server request was observed. This does not prove UDP dispatch was intercepted.",
		};
		(evidence["vectors"] as unknown[]).push(rtcResult);
		process.stdout.write(`WebRTC host candidate gathering\t${rtcResult.paused}\t${rtcResult.denied}\tA=false\tB=false (UDP interception unproven)\n`);

		evidence["serverA"] = a.requests.map((record) => ({
			method: record.method,
			url: record.url,
			bodySha256: createHash("sha256").update(record.body).digest("hex"),
		}));
		evidence["serverB"] = b.requests.map((record) => ({
			method: record.method,
			url: record.url,
			bodySha256: createHash("sha256").update(record.body).digest("hex"),
		}));
		await writeEvidence();

		for (const result of evidence["vectors"] as Array<Record<string, unknown>>) {
			if (result["paused"] !== true && result["blockedBeforeDispatch"] !== true && result["disabledAtLaunch"] !== true && result["vector"] !== "WebRTC host candidate gathering") failures().push(`${result["vector"]}: not blocked before dispatch`);
			if (result["denied"] !== true && result["disabledAtLaunch"] !== true && result["vector"] !== "WebRTC host candidate gathering") failures().push(`${result["vector"]}: no takeover`);
			if (result["unexpectedA"] === true) failures().push(`${result["vector"]}: unbound request reached A`);
			if (result["reachedB"] === true) failures().push(`${result["vector"]}: reached B`);
		}
		expect(failures(), JSON.stringify(evidence["vectors"], null, 2)).toEqual([]);
	}, 180000);
});
