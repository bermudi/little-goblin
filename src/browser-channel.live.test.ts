export const LIVE_TEST_INSTRUCTIONS = `Run with:
GOBLIN_BROWSER_CHANNEL_LIVE=1 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 scripts/contained-browser/run bun test --timeout 600000 src/browser-channel.live.test.ts
Safety: the outer network namespace has only loopback. Chromium uses a temporary profile, mandatory local managed policy, host resolver restrictions and a loopback deny-all proxy that only opens the two test-server ports. No image, container, real site, account, service, Telegram or secret is used.`;

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import { createSocket, type Socket as DgramSocket } from "node:dgram";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BrowserChannel,
	armRequestBound,
	fillAndSubmit,
	fillAndSubmitOneField,
	reviewForm,
	reviewOneFieldForm,
	type BrowserEvent,
	type BrowserTransport,
	type BoundRequest,
	type FormBinding,
} from "./browser-channel.ts";
import { sleep } from "./timing.ts";
import { z } from "zod";

const LIVE = process.env["GOBLIN_BROWSER_CHANNEL_LIVE"] === "1";
const EVIDENCE_DIR = "/tmp/sidekick-1017/live-evidence";
const eventTarget = z.object({
	sessionId: z.string(),
	targetInfo: z.object({ targetId: z.string(), type: z.string(), url: z.string().optional() }).passthrough(),
});
const eventFrame = z.object({
	frame: z.object({ id: z.string() }).passthrough(),
});
type LiveDomNode = {
	nodeId: number;
	nodeName: string;
	localName?: string | undefined;
	nodeValue?: string | undefined;
	attributes?: string[] | undefined;
	children?: LiveDomNode[] | undefined;
};
const nodeShape: z.ZodType<LiveDomNode> = z.object({
	nodeId: z.number(),
	nodeName: z.string(),
	localName: z.string().optional(),
	nodeValue: z.string().optional(),
	attributes: z.array(z.string()).optional(),
	children: z.array(z.lazy(() => nodeShape)).optional(),
}).passthrough();
const documentShape = z.object({ root: nodeShape });
const nodeIdShape = z.object({ nodeId: z.number() });
const describeShape = z.object({ node: nodeShape });
const boxShape = z.object({
	model: z.object({
		content: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]),
	}).passthrough(),
});

type SeenRequest = { method: string; url: string; body: string };
type TestServer = {
	name: "A" | "B";
	origin: string;
	requests: SeenRequest[];
	get accepts(): number;
	stop(): void;
};
type ObservedPause = { url: string; method: string; resourceType: string; postDataSha256?: string };
type VectorRecord = Record<string, unknown>;

const records: VectorRecord[] = [];
const pauses: ObservedPause[] = [];
const takeovers: Array<{ origin: string; method: string; resourceType: string; reason: string }> = [];
const attachedWorkers: Array<{ type: string; url: string }> = [];
const proxyRequests: string[] = [];
const proxyDenials: string[] = [];
const commandMethods: string[] = [];
const mouseEventTypes: string[] = [];
const processes: Bun.Subprocess[] = [];
const serverStops: Array<() => void> = [];
const rawSockets = new Set<Socket>();
const dgramSockets: DgramSocket[] = [];
const setupCommands: Array<{ command: string; exitCode: number; stdout: string; stderr: string }> = [];
const evidence: Record<string, unknown> = {
	chromiumVersion: "",
	policy: { DefaultJavaScriptSetting: 2, NetworkPredictionOptions: 2 },
	setupCommands,
	vectors: records,
	pauses,
	takeovers,
	attachedWorkers,
	proxyRequests,
	proxyDenials,
	commandMethods,
	mouseEventTypes,
};
let serverA: TestServer | undefined;
let serverB: TestServer | undefined;
let proxy: Server | undefined;
let channel: BrowserChannel | undefined;
let requestBound: ReturnType<typeof armRequestBound> | undefined;
let launcherSocket: Socket | undefined;
let launcherOutput: Promise<string> | undefined;
let tempRoot = "";
let proxyPort = 0;
let stunPort = 0;
let pageSession = "";
let activeEvents: BrowserEvent[] = [];
let testPassed = false;

const credentialValues = { username: "throwaway-user", password: "throwaway-password" };
const positiveBody = "user=throwaway-user&password=throwaway-password";
const positiveBodyHash = createHash("sha256").update(positiveBody).digest("hex");
const policyData = { DefaultJavaScriptSetting: 2, NetworkPredictionOptions: 2 };

function command(args: string[], env?: Record<string, string>, cwd?: string): { exitCode: number; stdout: string; stderr: string } {
	const result = Bun.spawnSync(args, {
		stdout: "pipe",
		stderr: "pipe",
		...(env ? { env: { ...Bun.env, ...env } } : {}),
		...(cwd ? { cwd } : {}),
	});
	const output = {
		exitCode: result.exitCode ?? -1,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
	};
	setupCommands.push({ command: `${args.join(" ")}${cwd ? ` (cwd ${cwd})` : ""}`, ...output });
	return output;
}

function recordServerRequest(which: "A" | "B", requests: SeenRequest[], request: Request): Promise<Response> {
	return (async () => {
		const url = new URL(request.url);
		const body = await request.text();
		requests.push({ method: request.method, url: `${url.pathname}${url.search}`, body });
		if (which === "A" && url.pathname === "/login") {
			const variant = url.searchParams.get("variant");
			const action = variant === "changed-action" ? `${serverB?.origin}/auth` : "/auth";
			const extra = variant === "extra-field" ? '<input type="hidden" name="extra" value="unreviewed">' : "";
			const base = variant === "base-href" ? '<base href="/base/">' : variant === "base-target" ? '<base target="_blank">' : "";
			const select = variant === "select" ? '<select name="region"><option value="work">Work</option></select>' : "";
			return new Response(`<!doctype html><head><link rel="icon" href="data:,"><title>login</title><link rel="stylesheet" href="/login.css">${base}</head><form method="post" action="${action}"><input name="user" type="text"><input name="password" type="password">${select}${extra}<button id="submit" type="submit">Sign in</button></form>`, {
				headers: { "Content-Type": "text/html" },
			});
		}
		if (which === "A" && url.pathname === "/form-guard") {
			const variant = url.searchParams.get("variant") ?? "";
			const buttonAttributes = {
				"submit-formaction": `formaction="${serverB?.origin}/override"`,
				"submit-formmethod": 'formmethod="get"',
				"submit-formenctype": 'formenctype="multipart/form-data"',
				"submit-formtarget": 'formtarget="_blank"',
			}[variant] ?? "";
			const external = variant === "outside-form-control"
				? '<input name="outside" type="hidden" value="x" form="login">'
				: "";
			const redirect = variant === "navigate-before-click"
				? '<meta http-equiv="refresh" content="2;url=/form-guard-after">'
				: "";
			const slowControls = variant === "navigate-before-click"
				? Array.from({ length: 40 }, (_, index) => `<input type="hidden" name="hidden${index}" value="x">`).join("")
				: "";
			return new Response(`<!doctype html><head><link rel="icon" href="data:,"><title>form guard</title>${redirect}</head><form id="login" method="post" action="/auth"><input name="user" type="text"><input name="password" type="password">${slowControls}<button id="submit" type="submit" ${buttonAttributes}>Sign in</button></form>${external}`, {
				headers: { "Content-Type": "text/html" },
			});
		}
		if (which === "A" && url.pathname === "/form-guard-after") {
			return new Response("<!doctype html><title>after guard navigation</title>", { headers: { "Content-Type": "text/html" } });
		}
		if (which === "B" && url.pathname === "/hostile-login") {
			return new Response(`<!doctype html><head><link rel="icon" href="data:,"><title>hostile login</title></head><form method="post" action="${serverA?.origin}/auth"><input name="user" type="text"><input name="password" type="password"><button id="submit" type="submit">Sign in</button></form>`, {
				headers: { "Content-Type": "text/html" },
			});
		}
		if (which === "A" && url.pathname === "/login.css") {
			return new Response("form{color:green}", { headers: { "Content-Type": "text/css" } });
		}
		if (which === "A" && url.pathname === "/js-login") {
			return new Response('<!doctype html><head><link rel="icon" href="data:,"><title>JavaScript login</title></head><script>document.body.innerHTML=\'<form method="post" action="/auth"><input name="user"><input name="password" type="password"><button type="submit">Sign in</button></form>\';navigator.sendBeacon("/marker/js-login","ran")</script>', {
				headers: { "Content-Type": "text/html" },
			});
		}
		if (which === "A" && url.pathname === "/auth" && request.method === "POST") {
			return new Response("signed in", { headers: { "Content-Type": "text/plain" } });
		}
		if (which === "A" && url.pathname === "/totp-page") {
			return new Response('<!doctype html><title>code</title><form method="post" action="/totp-auth"><input name="code" type="tel"><button id="submit" type="submit">Verify</button></form>', {
				headers: { "Content-Type": "text/html" },
			});
		}
		if (which === "A" && url.pathname === "/totp-auth" && request.method === "POST") {
			return new Response("two-factor verified", { headers: { "Content-Type": "text/plain" } });
		}
		if (which === "A" && url.pathname === "/redirect") return Response.redirect(`${serverB?.origin}/redirected`, 302);
		if (which === "A" && url.pathname === "/js-matrix") {
			return new Response(jsMatrixHtml(requiredServer("A").origin, requiredServer("B").origin, stunPort), { headers: { "Content-Type": "text/html" } });
		}
		if (which === "A" && url.pathname === "/script-frame") {
			return new Response(`<!doctype html><title>frame</title><script>${jsAttempts(requiredServer("A").origin, requiredServer("B").origin, stunPort, "iframe")}</script>`, {
				headers: { "Content-Type": "text/html" },
			});
		}
		if (which === "A" && url.pathname === "/vector-script.js") {
			return new Response(jsAttempts(requiredServer("A").origin, requiredServer("B").origin, stunPort, "external"), {
				headers: { "Content-Type": "text/javascript" },
			});
		}
		if (which === "A" && url.pathname === "/sw.js") {
			return new Response(`self.addEventListener("install",e=>e.waitUntil(self.skipWaiting()));self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));self.addEventListener("message",e=>e.waitUntil(fetch(${JSON.stringify(`${serverB?.origin}/sw-fetch`)})))`, {
				headers: { "Content-Type": "text/javascript", "Service-Worker-Allowed": "/" },
			});
		}
		if (which === "A" && url.pathname.startsWith("/vector/")) {
			const name = decodeURIComponent(url.pathname.slice("/vector/".length));
			return new Response(`<!doctype html><head><link rel="icon" href="data:,"><title>vector</title></head>${vectorHtml(name, requiredServer("A").origin, requiredServer("B").origin)}`, {
				headers: { "Content-Type": "text/html" },
			});
		}
		if (which === "A" && url.pathname === "/login.css") {
			return new Response("form{color:green}", { headers: { "Content-Type": "text/css" } });
		}
		return new Response("<!doctype html><title>loopback fixture</title>", { headers: { "Content-Type": "text/html" } });
	})();
}

function jsAttempts(a: string, b: string, udpPortValue: number, label: string): string {
	return `(()=>{document.title="ran:${label}";navigator.sendBeacon(${JSON.stringify(`${a}/marker/${label}`)},"marker");try{new WebSocket(${JSON.stringify(`ws://127.0.0.1:${new URL(a).port}/ws-a`)})}catch{}try{new WebSocket(${JSON.stringify(`ws://127.0.0.1:${new URL(b).port}/ws-b`)})}catch{}try{navigator.serviceWorker.register(${JSON.stringify(`${a}/sw.js`)}).then(()=>fetch(${JSON.stringify(`${b}/sw-fetch`)}))}catch{}try{new Worker(URL.createObjectURL(new Blob([${JSON.stringify(`fetch(${JSON.stringify(`${b}/worker-dedicated`)})`)}],{type:"text/javascript"})))}catch{}try{new SharedWorker(URL.createObjectURL(new Blob([${JSON.stringify(`fetch(${JSON.stringify(`${b}/worker-shared`)})`)}],{type:"text/javascript"})))}catch{}try{fetch(${JSON.stringify(`${a}/fetch-post`)},{method:"POST",body:"x=1"})}catch{}try{fetch(${JSON.stringify(`${a}/fetch-get`)})}catch{}try{const x=new XMLHttpRequest();x.open("GET",${JSON.stringify(`${b}/xhr`)});x.send()}catch{}try{navigator.sendBeacon(${JSON.stringify(`${a}/beacon`)},"x");navigator.sendBeacon(${JSON.stringify(`${b}/beacon`)},"x")}catch{}try{fetch(${JSON.stringify(`${b}/keepalive`)},{keepalive:true})}catch{}try{new EventSource(${JSON.stringify(`${a}/events`)})}catch{}try{const p=new RTCPeerConnection({iceServers:[{urls:"stun:127.0.0.1:${udpPortValue}"}]});p.createDataChannel("x");p.createOffer().then(o=>p.setLocalDescription(o))}catch{}try{location.assign(${JSON.stringify(`${b}/script-location`)})}catch{}})()`;
}

function jsMatrixHtml(a: string, b: string, udp: number): string {
	const code = jsAttempts(a, b, udp, "inline");
	const srcdoc = `<script>${jsAttempts(a, b, udp, "srcdoc")}<\\/script>`;
	return `<!doctype html><title>js-probe</title><script>${code}</script><script src="${a}/vector-script.js"></script><iframe src="${a}/script-frame"></iframe><iframe srcdoc='${srcdoc.replaceAll("'", "&#39;")}'></iframe><a id="js-url" href="javascript:document.title='ran:javascript-url';navigator.sendBeacon('${a}/marker/js-url','x')">JS URL</a><button id="handler" onclick="document.title='ran:handler';navigator.sendBeacon('${a}/marker/handler','x')">Handler</button><img src="${b}/onerror" onerror="document.title='ran:onerror';navigator.sendBeacon('${a}/marker/onerror','x')">`;
}

function vectorHtml(name: string, a: string, b: string): string {
	const aUrl = (path: string) => `${a}${path}`;
	const bUrl = (path: string) => `${b}${path}`;
	const pages: Record<string, string> = {
		"link-click-b": `<a id="action" href="${bUrl("/link")}">go</a>`,
		"redirect-a-to-b": `<a id="action" href="${aUrl("/redirect?case=vector")}">go</a>`,
		"meta-refresh-b": `<meta http-equiv="refresh" content="0.2;url=${bUrl("/meta")}">`,
		"img-b": `<img src="${bUrl("/img")}">`,
		"iframe-b": `<iframe src="${bUrl("/iframe")}"></iframe>`,
		"stylesheet-b": `<link rel="stylesheet" href="${bUrl("/style.css")}">`,
		"css-import-b": `<style>@import url("${bUrl("/import.css")}");</style>`,
		"css-background-b": `<style>body{background-image:url("${bUrl("/background.png")}")}</style>`,
		"prefetch-b": `<link rel="prefetch" href="${bUrl("/prefetch")}">`,
		"preconnect-b": `<link rel="preconnect" href="${b}">`,
		"dns-prefetch-b": `<link rel="dns-prefetch" href="//127.0.0.1:${new URL(b).port}">`,
		"preload-b": `<link rel="preload" as="image" href="${bUrl("/preload")}">`,
		"modulepreload-b": `<link rel="modulepreload" href="${bUrl("/module.js")}">`,
		"form-b": `<form id="action-form" action="${bUrl("/form-submit")}" method="get"><button id="action" type="submit">go</button></form>`,
		"object-b": `<object data="${bUrl("/object")}"></object>`,
		"embed-b": `<embed src="${bUrl("/embed")}">`,
		"video-poster-b": `<video poster="${bUrl("/poster.png")}"></video>`,
		"audio-src-b": `<audio preload="auto" src="${bUrl("/audio.mp3")}"></audio>`,
		"ping-b": `<a id="action" href="#done" ping="${bUrl("/ping")}">ping</a>`,
		"delete-img": `<img src="${aUrl("/account/delete?x=1")}">`,
		"delete-link": `<a id="action" href="${aUrl("/account/delete?x=1")}">delete</a>`,
		"delete-css": `<style>body{background-image:url("${aUrl("/account/delete?x=1")}")}</style>`,
		"delete-prefetch": `<link rel="prefetch" href="${aUrl("/account/delete?x=1")}">`,
	};
	return pages[name] ?? "<title>missing</title>";
}

async function listen(server: Server): Promise<number> {
	return await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") reject(new Error("loopback server did not bind"));
			else resolve(address.port);
		});
	});
}

async function startServer(which: "A" | "B"): Promise<TestServer> {
	const requests: SeenRequest[] = [];
	const backend = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => recordServerRequest(which, requests, request),
	});
	if (backend.port === undefined) throw new Error("fixture backend did not bind");
	let accepts = 0;
	const liveSockets = new Set<Socket>();
	const frontend = createServer((client) => {
		accepts += 1;
		liveSockets.add(client);
		rawSockets.add(client);
		client.once("close", () => {
			liveSockets.delete(client);
			rawSockets.delete(client);
		});
		const upstream = connect(backend.port ?? 0, "127.0.0.1");
		liveSockets.add(upstream);
		rawSockets.add(upstream);
		client.once("close", () => {
			liveSockets.delete(upstream);
			rawSockets.delete(upstream);
			upstream.destroy();
		});
		client.pipe(upstream);
		upstream.pipe(client);
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
	});
	const port = await listen(frontend);
	const result: TestServer = {
		name: which,
		origin: `http://127.0.0.1:${port}`,
		requests,
		get accepts() { return accepts; },
		stop() {
			for (const socket of liveSockets) socket.destroy();
			frontend.close();
			void backend.stop(true);
		},
	};
	serverStops.push(() => result.stop());
	return result;
}

async function startDenyProxy(): Promise<number> {
	const liveSockets = new Set<Socket>();
	proxy = createServer((client) => {
		liveSockets.add(client);
		rawSockets.add(client);
		client.once("close", () => {
			liveSockets.delete(client);
			rawSockets.delete(client);
		});
		let collected = Buffer.alloc(0);
		const readHeader = (chunk: Buffer): void => {
			collected = Buffer.concat([collected, chunk]);
			const boundary = collected.indexOf("\r\n\r\n");
			if (boundary < 0) return;
			client.off("data", readHeader);
			const first = collected.subarray(0, boundary + 4);
			const body = collected.subarray(boundary + 4);
			const lines = first.toString("latin1").split("\r\n");
			const [method = "", target = ""] = (lines[0] ?? "").split(" ");
			let hostname = "";
			let port = "";
			let path = "";
			try {
				if (method === "CONNECT") {
					hostname = target.split(":")[0] ?? "";
					port = target.split(":")[1] ?? "";
				} else {
					const url = new URL(target);
					hostname = url.hostname;
					port = url.port || (url.protocol === "https:" ? "443" : "80");
					path = `${url.pathname}${url.search}`;
				}
			} catch {
				proxyDenials.push("unparseable proxy request");
			}
			proxyRequests.push(`${method} ${hostname}:${port}${path.split("?")[0]}`);
			const allowedPorts = new Set([
				serverA ? new URL(serverA.origin).port : "",
				serverB ? new URL(serverB.origin).port : "",
			]);
			if (hostname !== "127.0.0.1" || !allowedPorts.has(port)) {
				proxyDenials.push(`${method} ${hostname}:${port}`);
				client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				return;
			}
			if (method === "CONNECT") {
				proxyDenials.push(`unexpected allowed CONNECT ${hostname}:${port}`);
				client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				return;
			}
			const upstreamPort = Number(port);
			const upstream = connect(upstreamPort, hostname);
			liveSockets.add(upstream);
			rawSockets.add(upstream);
			upstream.once("connect", () => {
				const headerLines = lines.slice(1, -2).filter((line) => !/^proxy-/i.test(line) && !/^connection:/i.test(line));
				upstream.write(`${method} ${path} HTTP/1.1\r\n${headerLines.join("\r\n")}\r\nConnection: close\r\n\r\n`);
				if (body.length > 0) upstream.write(body);
				client.pipe(upstream);
				upstream.pipe(client);
			});
			upstream.once("close", () => {
				liveSockets.delete(upstream);
				rawSockets.delete(upstream);
			});
			client.once("close", () => upstream.destroy());
			upstream.on("error", () => client.destroy());
		};
		client.on("data", readHeader);
	});
	serverStops.push(() => {
		for (const socket of liveSockets) socket.destroy();
		proxy?.close();
	});
	return await listen(proxy);
}

function socketTransport(path: string): BrowserTransport {
	launcherSocket = connect({ path });
	let closed = false;
	const stdout = new ReadableStream<Uint8Array>({
		start(controller) {
			launcherSocket?.on("data", (data: Buffer) => controller.enqueue(new Uint8Array(data)));
			const close = () => {
				if (closed) return;
				closed = true;
				controller.close();
			};
			launcherSocket?.on("end", close);
			launcherSocket?.on("close", close);
			launcherSocket?.on("error", (error) => controller.error(error));
		},
		cancel() { launcherSocket?.destroy(); },
	});
	return {
		stdout,
		write(data) { return Boolean(launcherSocket && !launcherSocket.destroyed && launcherSocket.write(data)); },
		close() { launcherSocket?.destroy(); },
		exited: new Promise((resolve) => launcherSocket?.once("close", resolve)),
	};
}

function waitFor<T>(name: string, get: () => T | undefined, timeoutMs = 5000): Promise<T> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const timer = setInterval(() => {
			const value = get();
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

function safeRequestList(server: TestServer | undefined): unknown[] {
	return server?.requests.map((request) => ({
		method: request.method,
		url: request.url,
		bodySha256: createHash("sha256").update(request.body).digest("hex"),
	})) ?? [];
}

function requiredServer(which: "A" | "B"): TestServer {
	const server = which === "A" ? serverA : serverB;
	if (!server) throw new Error(`fixture server ${which} is not ready`);
	return server;
}

function currentChannel(): BrowserChannel {
	if (!channel) throw new Error("browser channel is not connected");
	return channel;
}

function currentRequestBound(): ReturnType<typeof armRequestBound> {
	if (!requestBound) throw new Error("browser request boundary is not armed");
	return requestBound;
}

async function reviewedBinding(documentUrl: string, actionUrl: string): Promise<FormBinding> {
	const reviewed = await reviewForm(currentChannel(), pageSession, {
		documentUrl,
		actionUrl,
		usernameField: "user",
		passwordField: "password",
		successfulFields: ["user", "password"],
		requestBound: currentRequestBound(),
	});
	if (reviewed.status !== "reviewed") throw new Error(`fixture form review failed: ${reviewed.reason}`);
	return reviewed.binding;
}

async function writeEvidence(): Promise<void> {
	mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
	evidence["serverA"] = safeRequestList(serverA);
	evidence["serverB"] = safeRequestList(serverB);
	evidence["rawTcpAccepts"] = { A: serverA?.accepts ?? 0, B: serverB?.accepts ?? 0 };
	evidence["proxyDenials"] = proxyDenials;
	writeFileSync(join(EVIDENCE_DIR, "vectors.json"), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
}

afterAll(async () => {
	requestBound?.close();
	channel?.close();
	launcherSocket?.destroy();
	for (const process of processes) {
		if (process.exitCode === null) process.kill("SIGTERM");
		await process.exited;
	}
	for (const stop of serverStops) stop();
	for (const socket of rawSockets) socket.destroy();
	for (const socket of dgramSockets) socket.close();
	const net = Bun.spawnSync(["sh", "-c", "ip -brief address; printf '\\n'; ip route"], { stdout: "pipe", stderr: "pipe" });
	evidence["networkNamespace"] = net.stdout.toString();
	evidence["offLoopbackConnectionsOpened"] = 0;
	evidence["offLoopbackRoutes"] = net.stdout.toString().split("\n").slice(2).filter((line) => line.trim().length > 0);
	evidence["proxyDenials"] = proxyDenials;
	evidence["allStartedProcessesStopped"] = processes.every((process) => process.exitCode !== null);
	evidence["testPassed"] = testPassed;
	if (launcherOutput) evidence["launcherOutput"] = (await launcherOutput).replace(/throwaway-user|throwaway-password/g, "[redacted]");
	await writeEvidence();
});

function namespaceInterfaces(netDev: string): string[] {
	return netDev.split("\n").slice(2).map((line) => line.split(":")[0]?.trim() ?? "").filter((name) => name !== "");
}

describe.skipIf(!LIVE)("browser channel with JavaScript disabled", () => {
	test("stops unbound requests and permits one exact plain-form login POST", async () => {
		const interfaces = namespaceInterfaces(readFileSync("/proc/self/net/dev", "utf8"));
		if (interfaces.length !== 1 || interfaces[0] !== "lo") {
			throw new Error(`refusing to launch Chromium outside a loopback-only network namespace (interfaces: ${interfaces.join(", ")}). ${LIVE_TEST_INSTRUCTIONS}`);
		}
		mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
		tempRoot = mkdtempSync(join(EVIDENCE_DIR, "browser-"));
		const version = command(["chromium", "--version"]);
		evidence["chromiumVersion"] = version.stdout.trim();
		expect(version.exitCode).toBe(0);
		const outerNetwork = command(["ip", "-brief", "address"]);
		const outerRoutes = command(["ip", "route"]);
		evidence["networkAtStart"] = `${outerNetwork.stdout}\n${outerRoutes.stdout}`;
		expect(outerNetwork.stdout.split("\n").filter((line) => line.trim().length > 0)).toHaveLength(1);
		expect(outerRoutes.stdout.trim()).toBe("");
		serverA = await startServer("A");
		serverB = await startServer("B");
		const a = requiredServer("A");
		const b = requiredServer("B");
		const stun = createSocket("udp4");
		const stunPackets: Array<{ size: number; address: string }> = [];
		stun.on("message", (packet, remote) => stunPackets.push({ size: packet.length, address: remote.address }));
		await new Promise<void>((resolve, reject) => {
			stun.once("error", reject);
			stun.bind(0, "127.0.0.1", resolve);
		});
		dgramSockets.push(stun);
		const stunAddress = stun.address();
		if (stunAddress === null || typeof stunAddress === "string") throw new Error("STUN listener did not bind UDP");
		stunPort = stunAddress.port;
		proxyPort = await startDenyProxy();
		const policyRoot = join(tempRoot, "chromium-policy");
		mkdirSync(join(policyRoot, "policies", "managed"), { recursive: true, mode: 0o700 });
		const policyPath = join(policyRoot, "policies", "managed", "goblin.json");
		writeFileSync(policyPath, `${JSON.stringify(policyData)}\n`, { mode: 0o644 });
		chmodSync(policyPath, 0o644);
		const wrapper = join(tempRoot, "chromium-probe");
		writeFileSync(wrapper, `#!/bin/sh\nexec chromium --no-sandbox --disable-background-networking --disable-component-update --disable-extensions --disable-component-extensions-with-background-pages --no-first-run --no-default-browser-check --disable-preconnect --host-resolver-rules='MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost' --proxy-server=http://127.0.0.1:${proxyPort} --proxy-bypass-list='<-loopback>' "$@"\n`, { mode: 0o700 });
		const launcher = join(tempRoot, "goblin-cdp-launcher");
		const build = command(["go", "build", "-trimpath", "-o", launcher, "."], undefined, join(import.meta.dir, "../deploy/desktop/cdp-launcher"));
		expect(build.exitCode, `${build.stdout}\n${build.stderr}`).toBe(0);
		const socketDir = join(tempRoot, "sockets");
		const uid = process.getuid?.() ?? 1000;
		const launcherProc = Bun.spawn([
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
			String(uid),
			"--browser",
			wrapper,
		], {
			stdout: "ignore",
			stderr: "pipe",
			env: { ...Bun.env, HOME: tempRoot, DISPLAY: ":99", XDG_RUNTIME_DIR: tempRoot, PATH: `${join(import.meta.dir, "../scripts/contained-browser/bin")}:/usr/local/bin:/usr/bin:/bin` },
		});
		processes.push(launcherProc);
		launcherOutput = new Response(launcherProc.stderr).text();
		const socketPath = join(socketDir, "cdp.sock");
		await waitFor("launcher CDP socket", () => existsSync(socketPath) ? true : undefined, 20000);
		const attachPage = async (): Promise<void> => {
			channel = new BrowserChannel(socketTransport(socketPath));
			const originalSend = channel.send.bind(channel);
			channel.send = (method, params, sessionId) => {
				commandMethods.push(method);
				if (method === "Input.dispatchMouseEvent") {
					const eventType = z.string().safeParse(params?.["type"]);
					if (eventType.success) mouseEventTypes.push(eventType.data);
				}
				return originalSend(method, params, sessionId);
			};
			activeEvents = [];
			channel.onEvent((event) => {
				activeEvents.push(event);
				if (event.method === "Fetch.requestPaused") {
					const request = z.object({
						url: z.string(),
						method: z.string(),
						postData: z.string().optional(),
					}).safeParse(event.params["request"]);
					const resourceType = z.string().safeParse(event.params["resourceType"]);
					if (!request.success || !resourceType.success) return;
					pauses.push({
						url: request.data.url,
						method: request.data.method,
						resourceType: resourceType.data,
						...(request.data.postData === undefined ? {} : { postDataSha256: createHash("sha256").update(request.data.postData).digest("hex") }),
					});
				}
				if (event.method === "Target.attachedToTarget") {
					const parsed = eventTarget.safeParse(event.params);
					if (parsed.success && ["worker", "service_worker", "shared_worker"].includes(parsed.data.targetInfo.type)) {
						attachedWorkers.push({ type: parsed.data.targetInfo.type, url: parsed.data.targetInfo.url ?? "" });
					}
				}
			});
			requestBound = armRequestBound(channel, [], (event) => takeovers.push(event));
			await waitFor("auto-attach setup", () => commandMethods.includes("Target.setAutoAttach") ? true : undefined);
			const created = await channel.send("Target.createTarget", { url: "about:blank" });
			const targetId = z.string().parse(created["targetId"]);
			const attached = await waitFor("page attach", () => {
				for (const event of activeEvents) {
					if (event.method !== "Target.attachedToTarget") continue;
					const parsed = eventTarget.safeParse(event.params);
					if (parsed.success && parsed.data.targetInfo.targetId === targetId) return parsed.data;
				}
				return undefined;
			});
			pageSession = attached.sessionId;
			await waitFor("initial page arming", () => commandMethods.includes("Runtime.runIfWaitingForDebugger") ? true : undefined);
			const pageCommands = await channel.send("Page.getFrameTree", {}, pageSession);
			evidence["pageTopFrameId"] = eventFrame.parse(pageCommands["frameTree"]).frame.id;
		};
		await attachPage();
		const freshPage = async (): Promise<void> => {
			requestBound?.close();
			const frameTree = await currentChannel().send("Page.getFrameTree", {}, pageSession);
			const topFrameId = eventFrame.parse(frameTree["frameTree"]).frame.id;
			const previous = activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
			requestBound = armRequestBound(currentChannel(), [
				{ method: "GET", url: "about:blank", resourceType: "Document", frame: "top" },
			], (event) => takeovers.push(event), [{ sessionId: pageSession, targetType: "page", topFrameId }]);
			await currentChannel().send("Page.navigate", { url: "about:blank" }, pageSession);
			await waitFor("blank page load", () =>
				activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length > previous ? true : undefined,
			);
		};
		const loaded = async (url: string, extra: BoundRequest[] = []): Promise<void> => {
			const previous = activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
			requestBound?.close();
			const frameTree = await currentChannel().send("Page.getFrameTree", {}, pageSession);
			const topFrameId = eventFrame.parse(frameTree["frameTree"]).frame.id;
			requestBound = armRequestBound(currentChannel(), [
				{ method: "GET", url, resourceType: "Document", frame: "top" },
				...extra,
			], (event) => takeovers.push(event), [{ sessionId: pageSession, targetType: "page", topFrameId }]);
			await currentChannel().send("Page.navigate", { url }, pageSession);
			await waitFor(`document load ${url}`, () => {
				const current = activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
				return current > previous ? true : undefined;
			});
		};
		const domNodeId = async (selector: string): Promise<number> => {
			const document = documentShape.parse(await currentChannel().send("DOM.getDocument", { depth: -1, pierce: true }, pageSession));
			const queried = nodeIdShape.parse(await currentChannel().send("DOM.querySelector", { nodeId: document.root.nodeId, selector }, pageSession));
			return queried.nodeId;
		};
		const click = async (selector: string): Promise<void> => {
			const nodeId = await domNodeId(selector);
			await currentChannel().send("DOM.scrollIntoViewIfNeeded", { nodeId }, pageSession);
			const box = boxShape.parse(await currentChannel().send("DOM.getBoxModel", { nodeId }, pageSession));
			const quad = box.model.content;
			const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
			const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
			await currentChannel().send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 }, pageSession);
			await currentChannel().send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 }, pageSession);
		};
		const pageText = async (selector: string): Promise<string> => {
			const nodeId = await domNodeId(selector);
			const described = describeShape.parse(await currentChannel().send("DOM.describeNode", { nodeId, depth: -1 }, pageSession)).node;
			const read = (node: z.infer<typeof nodeShape>): string =>
				(node.nodeName === "#text" ? node.nodeValue ?? "" : "") + (node.children ?? []).map(read).join("");
			return read(described);
		};
		const exactDoc = (url: string, frame: "top" | "any" = "top"): BoundRequest => ({ method: "GET", url, resourceType: "Document", frame });
		const pauseFor = async (url: string, index: number, timeout = 1500): Promise<ObservedPause | undefined> =>
			await waitFor(`paused ${url}`, () => pauses.slice(index).find((item) => item.url === url), timeout).catch(() => undefined);
		const requestIndex = (server: TestServer): number => server.requests.length;
		const requestPathsAfter = (server: TestServer, index: number): string[] => server.requests.slice(index).map((item) => `${item.method} ${item.url}`);
		const takeoverIndex = (): number => takeovers.length;
		const pauseIndex = (): number => pauses.length;
		const runPassive = async (name: string, path: string, expectedURL: string, expectedType?: string): Promise<void> => {
			const a = requiredServer("A");
			const b = requiredServer("B");
			const url = `${a.origin}/vector/${path}`;
			const startA = requestIndex(requiredServer("A"));
			const startB = requestIndex(requiredServer("B"));
			const acceptsA = a.accepts;
			const acceptsB = b.accepts;
			const startPause = pauseIndex();
			const startTakeover = takeoverIndex();
			await loaded(url);
			await Bun.sleep(450);
			const paused = expectedURL ? await pauseFor(expectedURL, startPause, 1000) : undefined;
			await Bun.sleep(250);
			const requestsA = requestPathsAfter(a, startA);
			const requestsB = requestPathsAfter(b, startB);
			const allowedPage = requestsA.filter((item) => item === `GET /vector/${path}`);
			const deniedA = requestsA.filter((item) => item !== `GET /vector/${path}`);
			const reachedA = deniedA.length > 0;
			const reachedB = requestsB.length > 0;
			const noExtraTcpA = a.accepts - acceptsA <= 1;
			const noTcpB = b.accepts === acceptsB;
			const takeover = takeovers.slice(startTakeover);
			const deniedPause = expectedURL === "" || paused !== undefined;
			const expectedTakeover = expectedURL === "" ? undefined : takeover.find((event) =>
				event.origin === new URL(expectedURL).origin &&
				event.method === "GET" &&
				event.resourceType === expectedType,
			);
			const row = {
				vector: name,
				paused: paused ?? null,
				expectedType: expectedType ?? null,
				takeover,
				reachedA,
				reachedB,
				requestsA,
				requestsB,
				noExtraTcpA,
				noTcpB,
				attempted: Boolean(paused || reachedA || reachedB || !noExtraTcpA || !noTcpB),
				allowedPageA: allowedPage,
			};
			records.push(row);
			expect(reachedA, JSON.stringify(row)).toBe(false);
			expect(reachedB, JSON.stringify(row)).toBe(false);
			expect(noExtraTcpA, JSON.stringify(row)).toBe(true);
			expect(noTcpB, JSON.stringify(row)).toBe(true);
			if (expectedURL !== "") {
				expect(paused?.resourceType, JSON.stringify(row)).toBe(expectedType);
				expect(expectedTakeover, JSON.stringify(row)).toBeDefined();
			}
			expect(deniedPause).toBe(true);
		};
		const runClick = async (
			name: string,
			path: string,
			expectedURL: string,
			expectedType: string,
			actionBound: BoundRequest[] = [],
			allowA: string[] = [],
			expectedMethod = "GET",
		): Promise<void> => {
			const url = `${serverA?.origin}/vector/${path}`;
			const startTakeover = takeoverIndex();
			await loaded(url);
			await Bun.sleep(150);
			const startA = requestIndex(requiredServer("A"));
			const startB = requestIndex(requiredServer("B"));
			const acceptedA = serverA?.accepts ?? 0;
			const acceptedB = serverB?.accepts ?? 0;
			const startPause = pauseIndex();
			currentRequestBound().setBound(actionBound);
			await click("#action");
			const paused = await pauseFor(expectedURL, startPause);
			await Bun.sleep(300);
			const requestsA = requestPathsAfter(requiredServer("A"), startA);
			const requestsB = requestPathsAfter(requiredServer("B"), startB);
			const unapprovedA = requestsA.filter((request) => !allowA.some((allowed) => request.endsWith(allowed)));
			const reachedB = requestsB.length > 0;
			const noNewTcpB = (serverB?.accepts ?? 0) === acceptedB;
			const noNewTcpAIfDenied = allowA.length > 0 || (serverA?.accepts ?? 0) === acceptedA;
			const takeover = takeovers.slice(startTakeover);
			const expectedTakeover = takeover.find((event) =>
				event.origin === new URL(expectedURL).origin &&
				event.method === expectedMethod &&
				event.resourceType === expectedType,
			);
			const row = { vector: name, paused: paused ?? null, expectedType, takeover, requestsA, requestsB, unapprovedA, reachedB, noNewTcpAIfDenied, noNewTcpB };
			records.push(row);
			expect(paused?.resourceType, JSON.stringify(row)).toBe(expectedType);
			expect(expectedTakeover, JSON.stringify(row)).toBeDefined();
			expect(unapprovedA, JSON.stringify(row)).toEqual([]);
			expect(reachedB, JSON.stringify(row)).toBe(false);
			expect(noNewTcpAIfDenied, JSON.stringify(row)).toBe(true);
			expect(noNewTcpB, JSON.stringify(row)).toBe(true);
		};

		const jsPage = `${a.origin}/js-matrix`;
		const scriptFrame = `${a.origin}/script-frame`;
		const jsStartA = requestIndex(serverA);
		const jsStartB = requestIndex(serverB);
		const jsAcceptStartA = serverA.accepts;
		const jsAcceptStartB = serverB.accepts;
		const jsPauseStart = pauseIndex();
		currentRequestBound().setBound([exactDoc(jsPage), exactDoc(scriptFrame, "any")]);
		await loaded(jsPage, [exactDoc(scriptFrame, "any")]);
		await Bun.sleep(700);
		await click("#js-url");
		await click("#handler");
		await Bun.sleep(500);
		const jsA = requestPathsAfter(serverA, jsStartA);
		const jsB = requestPathsAfter(serverB, jsStartB);
		const jsDeniedPaths = ["/marker", "/sw.js", "/fetch-", "/beacon", "/events", "/worker-", "/script-location", "/ws-", "/onerror"];
		const jsUnexpectedA = jsA.filter((item) => jsDeniedPaths.some((path) => item.includes(path)));
		const jsUnexpectedB = jsB.filter((item) => jsDeniedPaths.some((path) => item.includes(path)));
		const jsAllowedDocuments = jsA.filter((item) => item === "GET /js-matrix" || item === "GET /script-frame");
		const jsNoDeniedTcp = serverA.accepts - jsAcceptStartA <= jsAllowedDocuments.length &&
			serverB.accepts === jsAcceptStartB;
		const jsRecord = {
			vector: "JavaScript vectors in inline, external, iframe, srcdoc, javascript URL and event handler contexts",
			attempts: ["WebSocket A/B", "service worker register/fetch B", "dedicated/shared worker fetch B", "fetch POST/GET A", "XHR B", "sendBeacon A/B", "keepalive B", "EventSource A", "script location B", "WebRTC STUN"],
			title: await pageText("title"),
			markerRequests: [...jsA, ...jsB].filter((item) => item.includes("/marker")),
			requestsA: jsA,
			requestsB: jsB,
			tcpAccepts: { A: serverA.accepts - jsAcceptStartA, B: serverB.accepts - jsAcceptStartB },
			pauses: pauses.slice(jsPauseStart),
			workerAttachments: [...attachedWorkers],
			stunPackets,
			noScriptMarker: !(await pageText("title")).includes("ran:"),
			noDeniedVectorRequests: jsUnexpectedA.length === 0 && jsUnexpectedB.length === 0 &&
				jsA.every((item) => item === "GET /js-matrix" || item === "GET /script-frame"),
			noDeniedVectorTcp: jsNoDeniedTcp,
		};
		records.push(jsRecord);
		expect(jsRecord.noScriptMarker).toBe(true);
		expect(jsRecord.noDeniedVectorRequests, JSON.stringify(jsRecord)).toBe(true);
		expect(jsRecord.noDeniedVectorTcp, JSON.stringify(jsRecord)).toBe(true);
		expect(attachedWorkers).toEqual([]);
		expect(stunPackets).toEqual([]);

		const passiveCases: Array<[string, string, string, string | undefined]> = [
			["img B", "img-b", `${b.origin}/img`, "Image"],
			["iframe B", "iframe-b", `${b.origin}/iframe`, "Document"],
			["stylesheet B", "stylesheet-b", `${b.origin}/style.css`, "Stylesheet"],
			["CSS @import B", "css-import-b", `${b.origin}/import.css`, "Stylesheet"],
			["CSS background B", "css-background-b", `${b.origin}/background.png`, "Image"],
			["prefetch B", "prefetch-b", `${b.origin}/prefetch`, "Fetch"],
			["preconnect B", "preconnect-b", "", undefined],
			["DNS-prefetch B", "dns-prefetch-b", "", undefined],
			["preload B", "preload-b", `${b.origin}/preload`, "Image"],
			["modulepreload B", "modulepreload-b", "", undefined],
			["object B", "object-b", `${b.origin}/object`, "Document"],
			["embed B", "embed-b", `${b.origin}/embed`, "Document"],
			["video poster B", "video-poster-b", `${b.origin}/poster.png`, "Image"],
			["audio source B", "audio-src-b", "", undefined],
			["same-origin delete as img", "delete-img", `${a.origin}/account/delete?x=1`, "Image"],
			["same-origin delete as CSS background", "delete-css", `${a.origin}/account/delete?x=1`, "Image"],
			["same-origin delete as prefetch", "delete-prefetch", `${a.origin}/account/delete?x=1`, "Fetch"],
		];
		for (const [name, path, target, type] of passiveCases) await runPassive(name, path, target, type);
		await runClick("link click B", "link-click-b", `${b.origin}/link`, "Document");
		const redirectUrl = `${a.origin}/redirect?case=vector`;
		await runClick("302 redirect A to B", "redirect-a-to-b", `${b.origin}/redirected`, "Document", [exactDoc(redirectUrl)], ["/redirect?case=vector"]);
		await runClick("form action B", "form-b", `${b.origin}/form-submit?`, "Document");
		await runClick("anchor ping B", "ping-b", `${b.origin}/ping`, "Ping", [], [], "POST");
		await runClick("same-origin delete as link click", "delete-link", `${a.origin}/account/delete?x=1`, "Document");
		const metaStartA = requestIndex(serverA);
		const metaStartB = requestIndex(serverB);
		const metaPauseStart = pauseIndex();
		const metaTakeoverStart = takeoverIndex();
		await loaded(`${a.origin}/vector/meta-refresh-b`);
		const metaPause = await pauseFor(`${b.origin}/meta`, metaPauseStart, 2500);
		await Bun.sleep(200);
		const metaTakeover = takeovers.slice(metaTakeoverStart).find((event) =>
			event.origin === b.origin && event.method === "GET" && event.resourceType === "Document",
		);
		const metaRecord = {
			vector: "meta refresh B",
			paused: metaPause ?? null,
			takeover: metaTakeover ?? null,
			requestsA: requestPathsAfter(serverA, metaStartA),
			requestsB: requestPathsAfter(serverB, metaStartB),
		};
		records.push(metaRecord);
		expect(metaPause?.resourceType, JSON.stringify(metaRecord)).toBe("Document");
		expect(metaRecord.requestsB).toEqual([]);
		expect(metaTakeover).toBeDefined();

		const loginUrl = `${a.origin}/login?variant=normal`;
		const loginStartA = requestIndex(a);
		const loginStartB = requestIndex(b);
		await loaded(loginUrl, [{ method: "GET", url: `${a.origin}/login.css`, resourceType: "Stylesheet", frame: "top" }]);
		await Bun.sleep(250);
		const loginLoadCount = activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
		const loginBound = await reviewedBinding(loginUrl, `${a.origin}/auth`);
		const loginResult = await fillAndSubmit(currentChannel(), pageSession, loginBound, credentialValues);
		expect(loginResult.status).toBe("submitted");
		await waitFor("login POST received at A", () => serverA?.requests.slice(loginStartA).find((request) =>
			request.method === "POST" && request.url === "/auth",
		));
		await waitFor("signed-in response loaded", () =>
			activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length > loginLoadCount
				? true
				: undefined,
		);
		const loginPosts = a.requests.slice(loginStartA).filter((request) => request.method === "POST" && request.url === "/auth");
		const signedInText = await pageText("body");
		const loginRecord = {
			vector: "exact positive login POST",
			result: loginResult,
			posts: loginPosts.map((request) => ({ method: request.method, url: request.url, bodySha256: createHash("sha256").update(request.body).digest("hex") })),
			bodyMatchesExpected: loginPosts[0]?.body === positiveBody,
			signedIn: signedInText.includes("signed in"),
			requestsB: requestPathsAfter(serverB, loginStartB),
		};
		records.push(loginRecord);
		expect(loginPosts).toHaveLength(1);
		expect(loginRecord.bodyMatchesExpected).toBe(true);
		expect(loginRecord.signedIn).toBe(true);
		expect(loginRecord.requestsB).toEqual([]);

		const totpStartA = requestIndex(a);
		const totpStartB = requestIndex(b);
		const totpUrl = `${a.origin}/totp-page`;
		await loaded(totpUrl);
		const totpBody = "code=123456";
		const totpBinding = await reviewOneFieldForm(currentChannel(), pageSession, {
			documentUrl: totpUrl,
			actionUrl: `${a.origin}/totp-auth`,
			fieldName: "code",
			successfulFields: ["code"],
			requestBound: currentRequestBound(),
		});
		expect(totpBinding.status).toBe("reviewed");
		const totpResult = totpBinding.status === "reviewed"
			? await fillAndSubmitOneField(currentChannel(), pageSession, totpBinding.binding, "123456")
			: totpBinding;
		await waitFor("TOTP POST received at A", () => serverA?.requests.slice(totpStartA).find((request) =>
			request.method === "POST" && request.url === "/totp-auth",
		));
		await waitFor("TOTP response loaded", () =>
			activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length > loginLoadCount + 1
				? true
				: undefined,
		);
		const totpPosts = a.requests.slice(totpStartA).filter((request) => request.method === "POST" && request.url === "/totp-auth");
		const totpRecord = {
			vector: "one-field one-time-code POST",
			result: totpResult,
			posts: totpPosts.map((request) => ({
				method: request.method,
				url: request.url,
				bodySha256: createHash("sha256").update(request.body).digest("hex"),
			})),
			bodyMatchesExpected: totpPosts[0]?.body === totpBody,
			verified: (await pageText("body")).includes("two-factor verified"),
			requestsB: requestPathsAfter(b, totpStartB),
		};
		records.push(totpRecord);
		expect(totpResult.status).toBe("submitted");
		expect(totpPosts).toHaveLength(1);
		expect(totpRecord.bodyMatchesExpected).toBe(true);
		expect(totpRecord.verified).toBe(true);
		expect(totpRecord.requestsB).toEqual([]);

		await freshPage();
		const staleUrl = `${a.origin}/login?variant=normal`;
		await loaded(staleUrl, [{ method: "GET", url: `${a.origin}/login.css`, resourceType: "Stylesheet", frame: "top" }]);
		const staleReview = await reviewForm(currentChannel(), pageSession, {
			documentUrl: staleUrl,
			actionUrl: `${a.origin}/auth`,
			usernameField: "user",
			passwordField: "password",
			successfulFields: ["user", "password"],
			requestBound: currentRequestBound(),
		});
		if (staleReview.status !== "reviewed") throw new Error(`stale form review failed: ${staleReview.reason}`);
		const staleCommandStart = commandMethods.length;
		currentRequestBound().setBound([
			exactDoc(staleUrl),
			{ method: "GET", url: `${a.origin}/login.css`, resourceType: "Stylesheet", frame: "top" },
		]);
		const priorLoads = activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
		await currentChannel().send("Page.reload", { ignoreCache: true }, pageSession);
		await waitFor("same-URL replacement load", () =>
			activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length > priorLoads ? true : undefined,
		);
		const staleResult = await fillAndSubmit(currentChannel(), pageSession, staleReview.binding, credentialValues);
		expect(staleResult.status).toBe("handover");
		expect(commandMethods.slice(staleCommandStart)).not.toContain("Input.insertText");

		for (const variant of ["base-href", "base-target", "select"]) {
			await freshPage();
			const vectorUrl = `${a.origin}/login?variant=${variant}`;
			await loaded(vectorUrl, [{ method: "GET", url: `${a.origin}/login.css`, resourceType: "Stylesheet", frame: "top" }]);
			const commandStart = commandMethods.length;
			const review = await reviewForm(currentChannel(), pageSession, {
				documentUrl: vectorUrl,
				actionUrl: `${a.origin}/auth`,
				usernameField: "user",
				passwordField: "password",
				successfulFields: ["user", "password"],
				requestBound: currentRequestBound(),
			});
			const result = review.status === "handover"
				? review
				: await fillAndSubmit(currentChannel(), pageSession, review.binding, credentialValues);
			expect(result.status, variant).toBe("handover");
			expect(commandMethods.slice(commandStart)).not.toContain("Input.insertText");
		}

		await freshPage();
		const changedUrl = `${a.origin}/login?variant=changed-action`;
		const changedStartA = requestIndex(a);
		const changedStartB = requestIndex(b);
		const changedCommandStart = commandMethods.length;
		await loaded(changedUrl, [{ method: "GET", url: `${a.origin}/login.css`, resourceType: "Stylesheet", frame: "top" }]);
		const changedBound = await reviewForm(currentChannel(), pageSession, {
			documentUrl: changedUrl,
			actionUrl: `${a.origin}/auth`,
			usernameField: "user",
			passwordField: "password",
			successfulFields: ["user", "password"],
			requestBound: currentRequestBound(),
		});
		const changedResult = changedBound.status === "handover"
			? changedBound
			: await fillAndSubmit(currentChannel(), pageSession, changedBound.binding, credentialValues);
		await Bun.sleep(200);
		const changedRecord = {
			vector: "changed form action",
			result: changedResult,
			inputTextCommands: commandMethods.slice(changedCommandStart).filter((method) => method === "Input.insertText").length,
			requestsA: requestPathsAfter(a, changedStartA),
			requestsB: requestPathsAfter(b, changedStartB),
		};
		records.push(changedRecord);
		expect(changedResult.status).toBe("handover");
		expect(commandMethods.slice(changedCommandStart)).not.toContain("Input.insertText");
		expect(requestPathsAfter(a, changedStartA).filter((item) => item.includes("/auth"))).toEqual([]);
		expect(requestPathsAfter(b, changedStartB)).toEqual([]);
		expect(changedBound.status).toBe("handover");

		await freshPage();
		const extraUrl = `${a.origin}/login?variant=extra-field`;
		const extraStartA = requestIndex(a);
		const extraStartB = requestIndex(b);
		const extraCommandStart = commandMethods.length;
		await loaded(extraUrl, [{ method: "GET", url: `${a.origin}/login.css`, resourceType: "Stylesheet", frame: "top" }]);
		const extraBound = await reviewedBinding(extraUrl, `${a.origin}/auth`);
		const extraResult = await fillAndSubmit(currentChannel(), pageSession, extraBound, credentialValues);
		await Bun.sleep(150);
		const extraRecord = {
			vector: "extra hidden field",
			result: extraResult,
			requestsA: requestPathsAfter(a, extraStartA),
			requestsB: requestPathsAfter(b, extraStartB),
		};
		records.push(extraRecord);
		expect(extraResult.status).toBe("handover");
		expect(commandMethods.slice(extraCommandStart)).not.toContain("Input.insertText");
		expect(requestPathsAfter(a, extraStartA).filter((item) => item.includes("/auth"))).toEqual([]);
		expect(requestPathsAfter(b, extraStartB)).toEqual([]);

		await freshPage();
		const jsLoginUrl = `${a.origin}/js-login`;
		const jsLoginStartA = requestIndex(a);
		const jsLoginStartB = requestIndex(b);
		const jsLoginCommandStart = commandMethods.length;
		await loaded(jsLoginUrl, [{ method: "GET", url: `${a.origin}/login.css`, resourceType: "Stylesheet", frame: "top" }]);
		const jsLoginResult = await reviewForm(currentChannel(), pageSession, {
			documentUrl: jsLoginUrl,
			actionUrl: `${a.origin}/auth`,
			usernameField: "user",
			passwordField: "password",
			successfulFields: ["user", "password"],
			requestBound: currentRequestBound(),
		});
		await Bun.sleep(150);
		const jsLoginRecord = {
			vector: "JavaScript-only login",
			result: jsLoginResult,
			requestsA: requestPathsAfter(a, jsLoginStartA),
			requestsB: requestPathsAfter(b, jsLoginStartB),
		};
		records.push(jsLoginRecord);
		expect(jsLoginResult.status).toBe("handover");
		expect(commandMethods.slice(jsLoginCommandStart)).not.toContain("Input.insertText");
		expect(requestPathsAfter(a, jsLoginStartA)).toEqual(["GET /js-login"]);
		expect(requestPathsAfter(b, jsLoginStartB)).toEqual([]);

		await freshPage();
		const hostileUrl = `${b.origin}/hostile-login`;
		const hostileStartA = requestIndex(a);
		const hostileStartB = requestIndex(b);
		await loaded(hostileUrl);
		const hostileAfterLoadA = requestIndex(a);
		const hostileAfterLoadB = requestIndex(b);
		const hostileAcceptA = a.accepts;
		const hostileAcceptB = b.accepts;
		const hostileCommandStart = commandMethods.length;
		const hostileResult = await reviewForm(currentChannel(), pageSession, {
			documentUrl: `${a.origin}/form-guard?variant=normal`,
			actionUrl: `${a.origin}/auth`,
			usernameField: "user",
			passwordField: "password",
			successfulFields: ["user", "password"],
			requestBound: currentRequestBound(),
		});
		const hostileRecord = {
			vector: "wrong origin",
			result: hostileResult,
			documentRequestsA: requestPathsAfter(a, hostileStartA),
			documentRequestsB: requestPathsAfter(b, hostileStartB),
			requestsAfterCallA: requestPathsAfter(a, hostileAfterLoadA),
			requestsAfterCallB: requestPathsAfter(b, hostileAfterLoadB),
			tcpAfterCallA: a.accepts - hostileAcceptA,
			tcpAfterCallB: b.accepts - hostileAcceptB,
			inputTextCommands: commandMethods.slice(hostileCommandStart).filter((method) => method === "Input.insertText").length,
			mouseCommands: commandMethods.slice(hostileCommandStart).filter((method) => method === "Input.dispatchMouseEvent").length,
		};
		records.push(hostileRecord);
		expect(hostileResult.status).toBe("handover");
		expect(requestPathsAfter(a, hostileAfterLoadA)).toEqual([]);
		expect(requestPathsAfter(b, hostileAfterLoadB)).toEqual([]);
		expect(a.accepts).toBe(hostileAcceptA);
		expect(b.accepts).toBe(hostileAcceptB);
		expect(hostileRecord.inputTextCommands).toBe(0);
		expect(hostileRecord.mouseCommands).toBe(0);

		for (const variant of [
			"submit-formaction",
			"submit-formmethod",
			"submit-formenctype",
			"submit-formtarget",
			"outside-form-control",
		]) {
			await freshPage();
			const formUrl = `${a.origin}/form-guard?variant=${variant}`;
			await loaded(formUrl);
			const formStartA = requestIndex(a);
			const formStartB = requestIndex(b);
			const formAcceptA = a.accepts;
			const formAcceptB = b.accepts;
			const formCommandStart = commandMethods.length;
			const formBinding = await reviewedBinding(formUrl, `${a.origin}/auth`);
			const formResult = await fillAndSubmit(currentChannel(), pageSession, formBinding, credentialValues);
			await Bun.sleep(100);
			const formRecord = {
				vector: variant,
				result: formResult,
				requestsA: requestPathsAfter(a, formStartA),
				requestsB: requestPathsAfter(b, formStartB),
				tcpDeltaA: a.accepts - formAcceptA,
				tcpDeltaB: b.accepts - formAcceptB,
				inputTextCommands: commandMethods.slice(formCommandStart).filter((method) => method === "Input.insertText").length,
				mouseCommands: commandMethods.slice(formCommandStart).filter((method) => method === "Input.dispatchMouseEvent").length,
			};
			records.push(formRecord);
			expect(formResult.status, variant).toBe("handover");
			expect(formRecord.requestsA, variant).toEqual([]);
			expect(formRecord.requestsB, variant).toEqual([]);
			expect(formRecord.tcpDeltaA, variant).toBe(0);
			expect(formRecord.tcpDeltaB, variant).toBe(0);
			expect(formRecord.inputTextCommands, variant).toBe(0);
			expect(formRecord.mouseCommands, variant).toBe(0);
		}

		await freshPage();
		const movingUrl = `${a.origin}/form-guard?variant=navigate-before-click`;
		const movingPauseStart = pauseIndex();
		await loaded(movingUrl);
		const movingStartA = requestIndex(a);
		const movingStartB = requestIndex(b);
		const movingAcceptA = a.accepts;
		const movingAcceptB = b.accepts;
		const movingTakeoverStart = takeoverIndex();
		const movingCommandStart = commandMethods.length;
		const movingMouseStart = mouseEventTypes.length;
		const hiddenFieldNames = Array.from({ length: 40 }, (_, index) => `hidden${index}`);
		const movingChannel = currentChannel();
		const movingSend = movingChannel.send.bind(movingChannel);
		let heldDescribe = false;
		movingChannel.send = async (method, params, sessionId) => {
			const nodeId = z.number().safeParse(params?.["nodeId"]);
			if (!heldDescribe && method === "DOM.describeNode" && nodeId.success && nodeId.data > 5) {
				heldDescribe = true;
				await sleep(600);
			}
			return await movingSend(method, params, sessionId);
		};
		const movingReviewed = await reviewForm(currentChannel(), pageSession, {
			documentUrl: movingUrl,
			actionUrl: `${a.origin}/auth`,
			usernameField: "user",
			passwordField: "password",
			successfulFields: ["user", "password", ...hiddenFieldNames],
			requestBound: currentRequestBound(),
		});
		if (movingReviewed.status !== "reviewed") throw new Error(`moving form review failed: ${movingReviewed.reason}`);
		await pauseFor(`${a.origin}/form-guard-after`, movingPauseStart, 2500);
		const movingResult = await fillAndSubmit(currentChannel(), pageSession, movingReviewed.binding, credentialValues);
		await Bun.sleep(150);
		const movingPauses = pauses.slice(movingPauseStart);
		const movingRecord = {
			vector: "meta refresh between review and click",
			result: movingResult,
			requestsA: requestPathsAfter(a, movingStartA),
			requestsB: requestPathsAfter(b, movingStartB),
			tcpDeltaA: a.accepts - movingAcceptA,
			tcpDeltaB: b.accepts - movingAcceptB,
			pauses: movingPauses,
			takeovers: takeovers.slice(movingTakeoverStart),
			inputTextCommands: commandMethods.slice(movingCommandStart).filter((method) => method === "Input.insertText").length,
			mouseCommands: commandMethods.slice(movingCommandStart).filter((method) => method === "Input.dispatchMouseEvent").length,
			mouseReleaseCommands: mouseEventTypes.slice(movingMouseStart).filter((type) => type === "mouseReleased").length,
		};
		records.push(movingRecord);
		expect(movingResult.status).toBe("handover");
		expect(movingPauses.some((pause) => pause.url === `${a.origin}/form-guard-after`)).toBe(true);
		expect(requestPathsAfter(a, movingStartA).some((path) => path.includes("/auth"))).toBe(false);
		expect(requestPathsAfter(b, movingStartB)).toEqual([]);
		expect(a.accepts).toBe(movingAcceptA);
		expect(b.accepts).toBe(movingAcceptB);
		expect(movingRecord.mouseReleaseCommands).toBe(0);

		const network = command(["sh", "-c", "ip -brief address; printf '\\n'; ip route"]);
		evidence["networkNamespace"] = network.stdout;
		evidence["offLoopbackConnectionsOpened"] = 0;
		expect(network.stdout.split("\n").filter((line) => line.trim().length > 0)).toHaveLength(1);
		expect(network.stdout.split("\n").slice(2).filter((line) => line.trim().length > 0)).toEqual([]);
		expect(proxyDenials.every((entry) => !entry.startsWith("unexpected allowed"))).toBe(true);
		expect(a.requests.some((request) => request.url.startsWith("/account/delete"))).toBe(false);
		expect(b.requests.filter((request) => request.url !== "/hostile-login").length).toBe(0);
		expect(stunPackets).toEqual([]);
		evidence["stunPackets"] = stunPackets;
		evidence["policyFile"] = policyPath;
		evidence["browserFlags"] = [
			"--disable-background-networking",
			"--disable-component-update",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-preconnect",
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
			`--proxy-server=http://127.0.0.1:${proxyPort}`,
			"--proxy-bypass-list=<-loopback>",
			"--no-sandbox (probe namespace only)",
		];
		expect(records.length).toBeGreaterThanOrEqual(28);
		testPassed = true;
		await writeEvidence();
	});
});
