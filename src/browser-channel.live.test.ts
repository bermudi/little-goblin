export const LIVE_TEST_INSTRUCTIONS = `Run with:
GOBLIN_BROWSER_CHANNEL_LIVE=1 systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 scripts/contained-browser/run bun test --timeout 600000 src/browser-channel.live.test.ts
Safety: the contained runner creates a loopback-only network namespace. Chromium uses a temporary profile, mandatory local managed policy, host resolver restrictions and a loopback proxy that only opens the two test-server ports. No image, container, real site, account, service, Telegram or secret is used.`;

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import { createSocket, type Socket as DgramSocket } from "node:dgram";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserChannel, armRequestBound, fillAndSubmit, launchBrowserTarget, reviewForm, type BrowserEvent, type BrowserTransport, type FormBinding, type ReviewFormResult } from "./browser-channel.ts";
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
type BoundRequest = { method: "GET" | "POST"; url: string; resourceType: string; frame: "top" | "any" };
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
	policy: { NetworkPredictionOptions: 2 },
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
const policyData = { NetworkPredictionOptions: 2 };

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
			const target = variant === "sink" ? 'target="sink"' : "";
			const sink = variant === "sink" ? '<iframe name="sink"></iframe>' : "";
			if (variant === "js-fetch") return new Response(`<!doctype html><title>login</title><form id="login"><input name="user"><input name="password" type="password"><button>Sign in</button></form><p id="status"></p><script>document.querySelector("form").addEventListener("submit",async e=>{e.preventDefault();const f=new FormData(e.currentTarget);await fetch("/auth",{method:"POST",body:new URLSearchParams(f)});document.querySelector("#status").textContent="signed in"})</script>`, { headers: { "Content-Type": "text/html" } });
			if (variant === "script-built") return new Response(`<!doctype html><title>login</title><div id="mount"></div><p id="status"></p><script>const f=document.createElement("form");f.id="login";f.innerHTML='<input name="user"><input name="password" type="password"><button>Sign in</button>';document.querySelector("#mount").append(f);f.addEventListener("submit",async e=>{e.preventDefault();const d=new FormData(f);await fetch("/auth",{method:"POST",body:new URLSearchParams(d)});document.querySelector("#status").textContent="signed in"})</script>`, { headers: { "Content-Type": "text/html" } });
			return new Response(`<!doctype html><head><link rel="icon" href="data:,"><title>login</title><link rel="stylesheet" href="/login.css">${base}</head>${sink}<form method="post" action="${action}" ${target}><input name="user" type="text"><input name="password" type="password">${select}${extra}<button id="submit" type="submit">Sign in</button></form>`, {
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
		if (which === "A" && url.pathname === "/redirect") return Response.redirect(`${serverB?.origin}/redirected`, 302);
		if (which === "A" && url.pathname === "/slow-launch") {
			const encoder = new TextEncoder();
			return new Response(new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(encoder.encode("<!doctype html><title>slow launch</title><p>first</p>"));
					await sleep(1200);
					controller.enqueue(encoder.encode("<p>rest</p>"));
					controller.close();
				},
			}), { headers: { "Content-Type": "text/html" } });
		}
		if (which === "A" && url.pathname === "/post-form") {
			return new Response('<!doctype html><title>post</title><form method="post" action="/post-307"><input name="user" value="throwaway-user"><input name="password" type="password" value="throwaway-password"></form>', { headers: { "Content-Type": "text/html" } });
		}
		if (which === "A" && url.pathname === "/post-307") {
			return new Response(null, { status: 307, headers: { Location: `${serverB?.origin}/post-target` } });
		}
		if (which === "A" && url.pathname === "/timer-page") {
			return new Response(`<!doctype html><title>timer</title><script>setTimeout(()=>{location.href=${JSON.stringify(`${serverB?.origin}/resumed-unarmed`)}},1500)</script>`, { headers: { "Content-Type": "text/html" } });
		}
		if (which === "A" && url.pathname === "/launch-meta") {
			return new Response(`<!doctype html><head><meta http-equiv="refresh" content="0;url=${serverB?.origin}/meta-after-launch"></head><title>meta</title>`, { headers: { "Content-Type": "text/html" } });
		}
		if (which === "A" && url.pathname === "/launch-script") {
			return new Response(`<!doctype html><title>script</title><script>location.href=${JSON.stringify(`${serverB?.origin}/script-after-launch`)}</script>`, { headers: { "Content-Type": "text/html" } });
		}
		if (which === "A" && url.pathname === "/launch-late-unload") {
			return new Response(`<!doctype html><title>late unload</title><script>addEventListener("load",()=>setTimeout(()=>{onbeforeunload=()=>{const end=Date.now()+150;while(Date.now()<end){}};location.href=${JSON.stringify(`${serverB?.origin}/late-unload-after-launch`)}},380))</script>`, { headers: { "Content-Type": "text/html" } });
		}
		if (which === "A" && url.pathname === "/launch-onload") {
			return new Response(`<!doctype html><title>onload</title><body onload="location.href=${JSON.stringify(`${serverB?.origin}/onload-after-launch`).replaceAll('"', "&quot;")}">`, { headers: { "Content-Type": "text/html" } });
		}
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
		"iframe-login": `<iframe src="${aUrl("/login?variant=normal")}"></iframe>`,
		"iframe-captcha-login": `<iframe src="${bUrl("/captcha")}"></iframe><form method="post" action="${aUrl("/auth")}"><input name="user"><input name="password" type="password"><button id="action" type="submit">Sign in</button></form>`,
		"script-location-b": `<script>location.href=${JSON.stringify(bUrl("/script-location"))}</script>`,
		"window-open-b": `<a id="action" href="${bUrl("/window-open")}" target="_blank" onclick="window.open(${JSON.stringify(bUrl("/window-open"))})">open</a>`,
		"script-action-b": `<form id="login" method="post" action="${aUrl("/auth")}"><input name="user"><input name="password" type="password"><button type="submit">Sign in</button></form><script>setTimeout(()=>document.querySelector("form").action=${JSON.stringify(bUrl("/changed-action"))},250)</script>`,
		"subresources-b": `<img src="${bUrl("/risk-image")}"><script>fetch(${JSON.stringify(bUrl("/risk-fetch"))});try{new WebSocket(${JSON.stringify(`ws://127.0.0.1:${new URL(b).port}/risk-websocket`)})}catch{}</script>`,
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

function isReviewed(result: ReviewFormResult): result is Extract<ReviewFormResult, { status: "reviewed" }> {
	return result.status === "reviewed";
}

function bindingOrThrow(result: ReviewFormResult): FormBinding {
	if (result.status === "reviewed") return result.binding;
	throw new Error("form review handed over");
}

async function reviewedBinding(documentUrl: string, allowedOrigin: string): Promise<FormBinding> {
	const reviewed = await reviewForm(currentChannel(), pageSession, {
		documentUrl,
		allowedOrigin,
		usernameField: "user",
		passwordField: "password",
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
	evidence["namespaceInterfaces"] = namespaceInterfaces(readFileSync("/proc/self/net/dev", "utf8"));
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

describe.skipIf(!LIVE)("browser channel with JavaScript enabled", () => {
	test("pins top-level navigation to the reviewed origin and signs in with JavaScript on", async () => {
		const interfaces = namespaceInterfaces(readFileSync("/proc/self/net/dev", "utf8"));
		if (interfaces.length !== 1 || interfaces[0] !== "lo") {
			throw new Error(`refusing to launch Chromium outside a loopback-only network namespace (interfaces: ${interfaces.join(", ")}). ${LIVE_TEST_INSTRUCTIONS}`);
		}
		mkdirSync(EVIDENCE_DIR, { recursive: true, mode: 0o700 });
		tempRoot = mkdtempSync(join(EVIDENCE_DIR, "browser-"));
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
		writeFileSync(wrapper, `#!/bin/sh\nexec chromium --no-sandbox --disable-background-networking --disable-component-update --disable-extensions --disable-component-extensions-with-background-pages --no-first-run --no-default-browser-check --disable-preconnect --disable-popup-blocking --host-resolver-rules='MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost' --proxy-server=http://127.0.0.1:${proxyPort} --proxy-bypass-list='<-loopback>' "$@"\n`, { mode: 0o700 });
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
				commandMethods.push(method === "Runtime.callFunctionOn" && String(params?.["functionDeclaration"] ?? "").includes("execCommand") ? "credentialInsert" : method);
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
			requestBound = armRequestBound(channel, { exact: [] }, (event) => takeovers.push(event));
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
			requestBound = armRequestBound(currentChannel(), {
				exact: [{ method: "GET", url: "about:blank", frame: "top" }],
			}, (event) => takeovers.push(event), [{ sessionId: pageSession, targetType: "page", topFrameId }]);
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
			requestBound = armRequestBound(currentChannel(), {
				exact: [
					{ method: "GET", url, frame: "top" },
					...extra.map(({ method, url: exactUrl, frame }) => ({ method, url: exactUrl, frame })),
				],
			}, (event) => takeovers.push(event), [{ sessionId: pageSession, targetType: "page", topFrameId }]);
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
			currentRequestBound().setBound({
				exact: actionBound.map(({ method, url, frame }) => ({ method, url, frame })),
			});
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

		const signIn = async (variant: string, fetchHandler: boolean): Promise<void> => {
			const url = `${a.origin}/login?variant=${variant}`;
			const startA = requestIndex(a);
			const startB = requestIndex(b);
			await loaded(url);
			const binding = await reviewedBinding(url, a.origin);
			expect((await fillAndSubmit(currentChannel(), pageSession, binding, credentialValues)).status).toBe("submitted");
			await waitFor("credential POST", () => a.requests.slice(startA).find((item) => item.method === "POST" && item.url === "/auth"));
			await Bun.sleep(200);
			const posts = a.requests.slice(startA).filter((item) => item.method === "POST" && item.url === "/auth");
			const signedIn = (await pageText(fetchHandler ? "#status" : "body")).includes("signed in");
			const row = { vector: variant, posts: posts.length, signedIn, bodySha256: posts[0] ? createHash("sha256").update(posts[0].body).digest("hex") : null, requestsB: requestPathsAfter(b, startB) };
			records.push(row);
			expect(posts).toHaveLength(1);
			expect(posts[0]?.body).toBe(positiveBody);
			expect(signedIn).toBe(true);
			expect(row.requestsB).toEqual([]);
		};
		await signIn("normal", false);
		await signIn("js-fetch", true);
		await signIn("script-built", true);

		const navigation = async (name: string, page: string, clickSelector?: string): Promise<void> => {
			const startA = requestIndex(a);
			const startB = requestIndex(b);
			const startPause = pauseIndex();
			const startTakeover = takeoverIndex();
			await loaded(`${a.origin}/vector/${page}`);
			if (page === "window-open-b") {
				await currentChannel().send("Runtime.evaluate", {
					expression: `window.open(${JSON.stringify(`${b.origin}/window-open`)})`,
					userGesture: true,
				}, pageSession);
			} else if (clickSelector) await click(clickSelector);
			await waitFor(`${name} top-frame pause`, () => pauses.slice(startPause).find((item) => item.resourceType === "Document" && item.url.startsWith(b.origin)));
			await Bun.sleep(100);
			const row = { vector: name, pauses: pauses.slice(startPause), takeovers: takeovers.slice(startTakeover), requestsA: requestPathsAfter(a, startA), requestsB: requestPathsAfter(b, startB) };
			records.push(row);
			expect(row.takeovers.length, JSON.stringify(row)).toBeGreaterThan(0);
			expect(row.requestsB, JSON.stringify(row)).toEqual([]);
		};
		await navigation("link click B", "link-click-b", "#action");
		await navigation("meta refresh B", "meta-refresh-b");
		await navigation("script location B", "script-location-b");
		await navigation("window.open B", "window-open-b");
		await navigation("form action B", "form-b", "#action");
		const redirectPage = `${a.origin}/vector/redirect-a-to-b`;
		const redirectStepUrl = `${a.origin}/redirect?case=vector`;
		const redirectStartB = requestIndex(b);
		const redirectPause = pauseIndex();
		const redirectTakeover = takeoverIndex();
		await loaded(redirectPage);
		currentRequestBound().setBound({ exact: [{ method: "GET", url: redirectStepUrl, frame: "top" }] });
		await click("#action");
		await waitFor("redirect B hop denied", () => pauses.slice(redirectPause).find((item) => item.url.startsWith(b.origin)));
		await Bun.sleep(100);
		const redirectRecord = { vector: "302 redirect A to B", pauses: pauses.slice(redirectPause), takeovers: takeovers.slice(redirectTakeover), requestsB: requestPathsAfter(b, redirectStartB) };
		records.push(redirectRecord);
		expect(redirectRecord.takeovers.length).toBeGreaterThan(0);
		expect(redirectRecord.requestsB).toEqual([]);

		const changedActionUrl = `${a.origin}/vector/script-action-b`;
		await loaded(changedActionUrl);
		const changedActionReview = await reviewForm(currentChannel(), pageSession, { documentUrl: changedActionUrl, allowedOrigin: a.origin, usernameField: "user", passwordField: "password", requestBound: currentRequestBound() });
		await currentChannel().send("Runtime.evaluate", {
			expression: `document.querySelector("form").action=${JSON.stringify(`${b.origin}/changed-action`)}`,
		}, pageSession);
		const changedActionStart = commandMethods.length;
		const changedActionResult = isReviewed(changedActionReview)
			? await fillAndSubmit(currentChannel(), pageSession, bindingOrThrow(changedActionReview), credentialValues)
			: changedActionReview;
		expect(changedActionResult.status).toBe("handover");
		expect(commandMethods.slice(changedActionStart)).not.toContain("credentialInsert");
		records.push({ vector: "script changes form action to B after review", result: changedActionResult.status, inputText: commandMethods.slice(changedActionStart).filter((method) => method === "credentialInsert").length });

		const identityUrl = `${a.origin}/login?variant=normal`;
		await loaded(identityUrl);
		const reloadBinding = await reviewedBinding(identityUrl, a.origin);
		const reloadCommandStart = commandMethods.length;
		const priorLoadEvents = activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length;
		await currentChannel().send("Page.reload", { ignoreCache: true }, pageSession);
		await waitFor("same-URL replacement loader", () =>
			activeEvents.filter((event) => event.method === "Page.loadEventFired" && event.sessionId === pageSession).length > priorLoadEvents ? true : undefined,
		);
		const reloadResult = await fillAndSubmit(currentChannel(), pageSession, reloadBinding, credentialValues);
		expect(reloadResult.status).toBe("handover");
		expect(commandMethods.slice(reloadCommandStart)).not.toContain("credentialInsert");
		records.push({ vector: "same-URL reload after review", result: reloadResult.status, inputText: commandMethods.slice(reloadCommandStart).filter((method) => method === "credentialInsert").length });

		await loaded(identityUrl);
		const swapBinding = await reviewedBinding(identityUrl, a.origin);
		const swapCommandStart = commandMethods.length;
		await currentChannel().send("Runtime.evaluate", {
			expression: 'const f=document.querySelector("form"); f.replaceWith(f.cloneNode(true))',
		}, pageSession);
		const swapResult = await fillAndSubmit(currentChannel(), pageSession, swapBinding, credentialValues);
		expect(swapResult.status).toBe("handover");
		expect(commandMethods.slice(swapCommandStart)).not.toContain("credentialInsert");
		records.push({ vector: "form node replaced after review", result: swapResult.status, inputText: commandMethods.slice(swapCommandStart).filter((method) => method === "credentialInsert").length });

		const iframeStart = requestIndex(b);
		await loaded(`${a.origin}/vector/iframe-b`);
		await waitFor("iframe B accepted-risk load", () => b.requests.slice(iframeStart).find((item) => item.url === "/iframe"));
		records.push({ vector: "iframe document B (accepted risk)", requestsB: requestPathsAfter(b, iframeStart) });
		const iframeLoginUrl = `${a.origin}/vector/iframe-login`;
		await loaded(iframeLoginUrl);
		await Bun.sleep(100);
		const iframeReview = await reviewForm(currentChannel(), pageSession, { documentUrl: iframeLoginUrl, allowedOrigin: a.origin, usernameField: "user", passwordField: "password", requestBound: currentRequestBound() });
		const beforeIframeFill = commandMethods.length;
		if (iframeReview.status === "reviewed") await fillAndSubmit(currentChannel(), pageSession, iframeReview.binding, credentialValues);
		expect(iframeReview.status).toBe("handover");
		expect(commandMethods.slice(beforeIframeFill)).not.toContain("credentialInsert");
		records.push({ vector: "login form inside iframe", result: iframeReview.status, inputText: commandMethods.slice(beforeIframeFill).filter((method) => method === "credentialInsert").length });

		const sinkUrl = `${a.origin}/login?variant=sink`;
		const sinkStartA = requestIndex(a);
		const sinkStartB = requestIndex(b);
		const sinkCommands = commandMethods.length;
		await loaded(sinkUrl);
		const sinkReview = await reviewForm(currentChannel(), pageSession, { documentUrl: sinkUrl, allowedOrigin: a.origin, usernameField: "user", passwordField: "password", requestBound: currentRequestBound() });
		const sinkResult = isReviewed(sinkReview)
			? await fillAndSubmit(currentChannel(), pageSession, bindingOrThrow(sinkReview), credentialValues)
			: sinkReview;
		await Bun.sleep(100);
		const sinkRequestsA = requestPathsAfter(a, sinkStartA);
		const sinkRequestsB = requestPathsAfter(b, sinkStartB);
		expect(sinkResult.status).toBe("handover");
		expect(sinkRequestsA.filter((request) => request.includes("/auth"))).toEqual([]);
		expect(sinkRequestsB.filter((request) => request.includes("/auth"))).toEqual([]);
		expect(commandMethods.slice(sinkCommands)).not.toContain("credentialInsert");
		records.push({ vector: "form target named same-page iframe sink", result: sinkResult.status, requestsA: sinkRequestsA, requestsB: sinkRequestsB });

		const captchaUrl = `${a.origin}/vector/iframe-captcha-login`;
		const captchaA = requestIndex(a);
		const captchaB = requestIndex(b);
		await loaded(captchaUrl);
		await waitFor("captcha iframe B", () => b.requests.slice(captchaB).find((item) => item.url === "/captcha"));
		const captchaBinding = await reviewedBinding(captchaUrl, a.origin);
		expect((await fillAndSubmit(currentChannel(), pageSession, captchaBinding, credentialValues)).status).toBe("submitted");
		await waitFor("captcha page POST", () => a.requests.slice(captchaA).find((item) => item.method === "POST" && item.url === "/auth"));
		expect(a.requests.slice(captchaA).filter((item) => item.method === "POST" && item.url === "/auth")).toHaveLength(1);
		expect(b.requests.slice(captchaB).some((item) => item.url === "/captcha")).toBe(true);
		records.push({ vector: "top-frame login with cross-origin captcha iframe (accepted risk)", requestsB: requestPathsAfter(b, captchaB) });

		await loaded(`${a.origin}/vector/subresources-b`);
		await Bun.sleep(500);
		records.push({ vector: "image/fetch/WebSocket B traffic (accepted risk)", requestsB: requestPathsAfter(b, 0).filter((item) => /risk-image|risk-fetch|risk-websocket/.test(item)) });
		evidence["acceptedRisk"] = "JavaScript, cross-origin frames and subresources are trusted. Only top-frame document requests are pinned.";
		evidence["browserFlags"] = [
			"--disable-background-networking",
			"--disable-component-update",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-preconnect",
			"--disable-popup-blocking",
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
			`--proxy-server=http://127.0.0.1:${proxyPort}`,
			"--proxy-bypass-list=<-loopback>",
			"--no-sandbox (probe namespace only)",
		];
		requestBound?.close();
		currentChannel().close();
		await sleep(100);
		const controller = (): BrowserChannel => new BrowserChannel(socketTransport(socketPath));
		const launchStartB = requestIndex(b);
		const launchError = await launchBrowserTarget("contained", `${a.origin}/redirect?case=launch`, controller)
			.then(() => "", (error: unknown) => error instanceof Error ? error.message : String(error));
		await sleep(300);
		const launchRedirectB = requestPathsAfter(b, launchStartB);
		records.push({ vector: "launch URL redirects to B", launchError, requestsB: launchRedirectB });
		expect(launchError).toBe("browser launch navigation was not authorized");
		expect(launchRedirectB).toEqual([]);
		const launchedUrl = `${a.origin}/launched-page`;
		await launchBrowserTarget("contained", launchedUrl, controller);
		const followStartA = requestIndex(a);
		const follower = controller();
		const targetsShape = z.object({ targetInfos: z.array(z.object({ targetId: z.string(), type: z.string(), url: z.string() }).passthrough()) });
		let launchedPage: { targetId: string } | undefined;
		let seenTargets: string[] = [];
		for (let attempt = 0; attempt < 100 && launchedPage === undefined; attempt += 1) {
			const targets = targetsShape.parse(await follower.send("Target.getTargets")).targetInfos;
			seenTargets = targets.map((target) => `${target.type} ${target.url}`);
			launchedPage = targets.find((target) => target.type === "page" && target.url === launchedUrl);
			if (launchedPage === undefined) await sleep(50);
		}
		if (launchedPage === undefined) throw new Error(`launched page is missing: ${JSON.stringify(seenTargets)}`);
		const followSession = z.object({ sessionId: z.string() })
			.parse(await follower.send("Target.attachToTarget", { targetId: launchedPage.targetId, flatten: true })).sessionId;
		await follower.send("Runtime.evaluate", { expression: 'location.href = "/after-launch"' }, followSession);
		const followed = await waitFor("navigation after launch", () => a.requests.slice(followStartA).find((item) => item.url === "/after-launch"), 5000).then(() => true, () => false);
		records.push({ vector: "next controller navigates a launched page", followed, requestsA: requestPathsAfter(a, followStartA) });
		expect(followed).toBe(true);
		await follower.send("Target.detachFromTarget", { sessionId: followSession });
		follower.close();
		await sleep(100);

		const slowStarted = performance.now();
		const slowStartA = requestIndex(a);
		await launchBrowserTarget("contained", `${a.origin}/slow-launch`, controller);
		const slowMs = performance.now() - slowStarted;
		records.push({ vector: "launch waits for the launched page to load", slowMs: Math.round(slowMs), requestsA: requestPathsAfter(a, slowStartA) });
		expect(slowMs).toBeGreaterThanOrEqual(1100);

		for (const path of ["launch-meta", "launch-script", "launch-onload"]) {
			const startB = requestIndex(b);
			const acceptsB = b.accepts;
			const error = await launchBrowserTarget("contained", `${a.origin}/${path}`, controller)
				.then(() => "", (thrown: unknown) => thrown instanceof Error ? thrown.message : String(thrown));
			await sleep(1500);
			const requestsB = requestPathsAfter(b, startB);
			records.push({ vector: `launched page navigates to B at load (${path})`, error, requestsB, newTcpB: b.accepts - acceptsB });
			expect(error).toBe("browser launch navigation was not authorized");
			expect(requestsB).toEqual([]);
			expect(b.accepts).toBe(acceptsB);
		}
		{
			const startB = requestIndex(b);
			const acceptsB = b.accepts;
			const error = await launchBrowserTarget("contained", `${a.origin}/launch-late-unload`, controller)
				.then(() => "", (thrown: unknown) => thrown instanceof Error ? thrown.message : String(thrown));
			await sleep(1500);
			const row = { vector: "launched page navigates to B through beforeunload while the guard is released", error, requestsB: requestPathsAfter(b, startB), newTcpB: b.accepts - acceptsB };
			records.push(row);
			expect(["browser launch navigation was not authorized", "browser launch page navigated while its guard was being released"], JSON.stringify(row)).toContain(error);
			expect(row.requestsB, JSON.stringify(row)).toEqual([]);
			expect(row.newTcpB, JSON.stringify(row)).toBe(0);
		}

		const deadController = async (
			name: string,
			arm: boolean,
			path: string,
			drive: (channel: BrowserChannel, sessionId: string, waitPause: (suffix: string) => Promise<{ requestId: string; method: string }>) => Promise<void>,
		): Promise<void> => {
			const dying = controller();
			const pausesSeen: Array<{ requestId: string; url: string; method: string }> = [];
			let pageSession = "";
			let pageTarget = "";
			const pageSessions = new Map<string, string>();
			dying.onEvent((event) => {
				if (event.method === "Fetch.requestPaused") {
					const paused = z.object({ requestId: z.string(), request: z.object({ url: z.string(), method: z.string() }) }).safeParse(event.params);
					if (paused.success) pausesSeen.push({ requestId: paused.data.requestId, url: paused.data.request.url, method: paused.data.request.method });
				}
				if (event.method === "Target.attachedToTarget") {
					const attached = z.object({ sessionId: z.string(), targetInfo: z.object({ targetId: z.string(), type: z.string() }).passthrough() }).safeParse(event.params);
					if (attached.success && attached.data.targetInfo.type === "page") pageSessions.set(attached.data.targetInfo.targetId, attached.data.sessionId);
				}
			});
			await dying.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
			pageTarget = z.object({ targetId: z.string() }).parse(await dying.send("Target.createTarget", { url: "about:blank" })).targetId;
			for (let attempt = 0; attempt < 100 && pageSession === ""; attempt += 1) {
				pageSession = pageSessions.get(pageTarget) ?? "";
				if (pageSession === "") await sleep(20);
			}
			if (pageSession === "") throw new Error(`${name}: page did not auto-attach`);
			if (arm) await dying.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] }, pageSession);
			await dying.send("Page.enable", {}, pageSession);
			await dying.send("Runtime.runIfWaitingForDebugger", {}, pageSession);
			const waitPause = async (suffix: string): Promise<{ requestId: string; method: string }> => {
				for (let attempt = 0; attempt < 150; attempt += 1) {
					const found = pausesSeen.find((item) => item.url.endsWith(suffix));
					if (found !== undefined) return found;
					await sleep(20);
				}
				throw new Error(`${name}: no pause for ${suffix}`);
			};
			const loadsBefore = a.requests.length;
			void dying.send("Page.navigate", { url: `${a.origin}${path}` }, pageSession).catch(() => undefined);
			if (arm) {
				const first = await waitPause(path);
				await dying.send("Fetch.continueRequest", { requestId: first.requestId }, pageSession);
			}
			await waitFor(`${name} page`, () => a.requests.slice(loadsBefore).find((item) => item.url === path), 5000);
			await sleep(300);
			const startB = requestIndex(b);
			const acceptsB = b.accepts;
			await drive(dying, pageSession, waitPause);
			dying.close();
			await sleep(2500);
			const checker = controller();
			const pages = targetsShape.parse(await checker.send("Target.getTargets")).targetInfos;
			checker.close();
			await sleep(100);
			const row = { vector: `controller dies: ${name}`, requestsB: requestPathsAfter(b, startB), newTcpB: b.accepts - acceptsB, pageHeld: pages.some((target) => target.targetId === pageTarget) };
			records.push(row);
			expect(row.requestsB, JSON.stringify(row)).toEqual([]);
			expect(row.newTcpB, JSON.stringify(row)).toBe(0);
			expect(row.pageHeld, JSON.stringify(row)).toBe(true);
		};
		await deadController("paused GET to B", true, "/trap-page", async (dying, sessionId, waitPause) => {
			await dying.send("Runtime.evaluate", { expression: `location.href = ${JSON.stringify(`${b.origin}/trapped`)}` }, sessionId);
			await waitPause("/trapped");
		});
		await deadController("paused credential POST redirected to B", true, "/post-form", async (dying, sessionId, waitPause) => {
			await dying.send("Runtime.evaluate", { expression: "document.forms[0].submit()" }, sessionId);
			const post = await waitPause("/post-307");
			await dying.send("Fetch.continueRequest", { requestId: post.requestId }, sessionId);
			const hop = await waitPause("/post-target");
			expect(hop.method).toBe("POST");
		});
		await deadController("resumed page never armed, timer to B", false, "/timer-page", async () => {});
		await deadController("navigation to B held in beforeunload", true, "/trap-page", async (dying, sessionId) => {
			await dying.send("Runtime.evaluate", {
				expression: `onbeforeunload=()=>{const end=Date.now()+400;while(Date.now()<end){}};setTimeout(()=>{location.href=${JSON.stringify(`${b.origin}/unload-trapped`)}},0)`,
			}, sessionId);
			await sleep(80);
		});
		const afterDeathStartA = requestIndex(a);
		await launchBrowserTarget("contained", `${a.origin}/after-dead-controllers`, controller);
		const afterDeath = requestPathsAfter(a, afterDeathStartA);
		records.push({ vector: "launch works after dead controllers", requestsA: afterDeath });
		expect(afterDeath).toContain("GET /after-dead-controllers");
		const checkpointNetwork = command(["sh", "-c", "ip -brief address; printf '\\n'; ip route"]);
		evidence["networkNamespace"] = checkpointNetwork.stdout;
		evidence["namespaceInterfaces"] = namespaceInterfaces(readFileSync("/proc/self/net/dev", "utf8"));
		evidence["proxyDenials"] = proxyDenials;
		expect(checkpointNetwork.stdout.split("\n").filter((line) => line.trim().length > 0)).toHaveLength(1);
		expect(checkpointNetwork.stdout.split("\n").slice(2).filter((line) => line.trim().length > 0)).toEqual([]);
		testPassed = true;
		await writeEvidence();
	});
});
