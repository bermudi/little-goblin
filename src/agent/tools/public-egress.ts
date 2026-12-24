import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { log } from "../../log.ts";
import { deadline, within } from "../../timing.ts";

export interface PinnedHop {
	url: URL;
	host: string;
	address: string;
	family: 4 | 6;
	port: number;
	protocol: string;
	path: string;
	signal?: AbortSignal;
	maxBytes?: number;
}

export interface HopResponse {
	status: number;
	headers: Record<string, string>;
	body: Uint8Array;
	remoteAddress?: string;
}

export interface PublicEgressDeps {
	blockedHosts: readonly string[];
	resolve?(host: string): Promise<{ address: string; family: 4 | 6 }[]>;
	request?(hop: PinnedHop): Promise<HopResponse>;
	maxBytes?: number;
	hopTimeoutMs?: number;
	totalTimeoutMs?: number;
	signal?: AbortSignal;
}

export type GuardedResponse = {
	ok: true;
	url: string;
	hops: string[];
	status: number;
	contentType: string;
	body: Uint8Array;
};

export type EgressFailureKind =
	| "blocked-url"
	| "blocked-address"
	| "dns"
	| "http"
	| "too-large"
	| "unsupported"
	| "timeout"
	| "redirects"
	| "cancelled";

export type EgressFailure = { ok: false; kind: EgressFailureKind; error: string };

const BLOCKED_SUFFIXES = [
	".localhost",
	".local",
	".localdomain",
	".internal",
	".lan",
	".home",
	".home.arpa",
	".corp",
	".intranet",
	".private",
	".onion",
	".test",
	".example",
	".invalid",
	".arpa",
	".ts.net",
] as const;

const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

export function checkPublicUrl(
	raw: string,
	blockedHosts: readonly string[],
): { ok: true; url: URL } | { ok: false; reason: string } {
	if (raw.length > 2048) return { ok: false, reason: "URL is longer than 2048 characters" };
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, reason: "URL is not a valid http or https URL" };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { ok: false, reason: `URL scheme ${url.protocol} is not http or https` };
	}
	if (url.username !== "" || url.password !== "") {
		return { ok: false, reason: "URL must not carry a username or password" };
	}
	if (url.port !== "") {
		const allowed = url.protocol === "http:" ? "80" : "443";
		if (url.port !== allowed) return { ok: false, reason: `URL port ${url.port} is not allowed` };
	}
	const host = url.hostname.toLowerCase();
	if (host.startsWith("[")) return { ok: false, reason: "URL host must be a public DNS name, not an IP address" };
	if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
		return { ok: false, reason: "URL host must be a public DNS name, not an IP address" };
	}
	if (!host.includes(".")) return { ok: false, reason: "URL host must be a public DNS name with a dot" };
	if (host.length > 253) return { ok: false, reason: "URL host is longer than 253 characters" };
	const labels = host.split(".");
	for (const label of labels) {
		if (label.length === 0 || label.length > 63 || !LABEL.test(label)) {
			return { ok: false, reason: `URL host label "${label}" is not a valid DNS label` };
		}
	}
	if (host === "localhost" || BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
		return { ok: false, reason: `URL host ${host} is not a public host` };
	}
	if (blockedHosts.some((blocked) => blocked.toLowerCase() === host)) {
		return { ok: false, reason: `URL host ${host} is blocked` };
	}
	return { ok: true, url };
}

function parseIpv4(ip: string): [number, number, number, number] | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	const out: number[] = [];
	for (const part of parts) {
		if (!/^(0|[1-9]\d*)$/.test(part)) return null;
		const value = Number(part);
		if (value > 255) return null;
		out.push(value);
	}
	if (out.length !== 4) return null;
	const [a, b, c, d] = out;
	if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
	return [a, b, c, d];
}

function isPublicIpv4(parts: [number, number, number, number]): boolean {
	const [a, b, c] = parts;
	if (a === 0) return false;
	if (a === 10) return false;
	if (a === 100 && b >= 64 && b <= 127) return false;
	if (a === 127) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && b === 0 && c === 0) return false;
	if (a === 192 && b === 0 && c === 2) return false;
	if (a === 192 && b === 88 && c === 99) return false;
	if (a === 192 && b === 168) return false;
	if (a === 198 && (b === 18 || b === 19)) return false;
	if (a === 198 && b === 51 && c === 100) return false;
	if (a === 203 && b === 0 && c === 113) return false;
	if (a >= 224) return false;
	return true;
}

function parseIpv6(ip: string): number[] | null {
	if (ip.includes("%")) return null;
	let addresses = ip;
	let embedded: [number, number] | null = null;
	if (addresses.includes(".")) {
		const cut = addresses.lastIndexOf(":");
		if (cut === -1) return null;
		const v4 = parseIpv4(addresses.slice(cut + 1));
		if (v4 === null) return null;
		embedded = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
		addresses = addresses.slice(0, cut);
		if (addresses.endsWith(":")) addresses = `${addresses}:`;
	}
	const halves = addresses.split("::");
	if (halves.length > 2) return null;
	const parseSide = (side: string): number[] | null => {
		if (side === "") return [];
		const groups = side.split(":");
		const out: number[] = [];
		for (const group of groups) {
			if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
			out.push(parseInt(group, 16));
		}
		return out;
	};
	const tail = embedded === null ? [] : embedded;
	if (halves.length === 1) {
		const onlyHalf = halves[0];
		if (onlyHalf === undefined) return null;
		const groups = parseSide(onlyHalf);
		if (groups === null) return null;
		const all = [...groups, ...tail];
		return all.length === 8 ? all : null;
	}
	const leftHalf = halves[0];
	const rightHalf = halves[1];
	if (leftHalf === undefined || rightHalf === undefined) return null;
	const left = parseSide(leftHalf);
	const right = parseSide(rightHalf);
	if (left === null || right === null) return null;
	const present = left.length + right.length + tail.length;
	if (present > 7) return null;
	return [...left, ...new Array<number>(8 - present).fill(0), ...right, ...tail];
}

function isAllowedProtocolAssignment(groups: number[]): boolean {
	const [, prefix, subnet, , , , , last = 0] = groups;
	if (prefix === 1) {
		return groups.slice(2, 7).every((group) => group === 0) && last >= 1 && last <= 3;
	}
	if (prefix === 3) return true;
	if (prefix === 4) return subnet === 0x0112;
	return prefix !== undefined && prefix >= 0x0030 && prefix <= 0x003f;
}

function isPublicIpv6(groups: number[]): boolean {
	const [g0 = 0, g1 = 0] = groups;
	if ((g0 & 0xe000) !== 0x2000) return false;
	if (g0 === 0x2001 && g1 < 0x0200) return isAllowedProtocolAssignment(groups);
	if (g0 === 0x2001 && g1 === 0x0db8) return false;
	if (g0 === 0x2002) return false;
	if (g0 === 0x3fff && g1 < 0x1000) return false;
	return true;
}

export function isPublicAddress(ip: string): boolean {
	if (ip.includes(".")) {
		const v4 = parseIpv4(ip);
		if (v4 !== null) return isPublicIpv4(v4);
	}
	const v6 = parseIpv6(ip);
	if (v6 === null) return false;
	return isPublicIpv6(v6);
}

function normalizeAddress(address: string): string {
	const lower = address.toLowerCase();
	return lower.startsWith("::ffff:") ? lower.slice("::ffff:".length) : lower;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
	const wanted = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === wanted) return value;
	}
	return undefined;
}

function decompress(
	body: Uint8Array,
	encoding: string,
	maxBytes: number,
): { ok: true; body: Uint8Array } | { ok: false; kind: EgressFailureKind; error: string } {
	const enc = encoding.trim().toLowerCase();
	if (enc === "" || enc === "identity") {
		return body.byteLength > maxBytes
			? { ok: false, kind: "too-large", error: `response is larger than ${maxBytes} bytes` }
			: { ok: true, body };
	}
	const options = { maxOutputLength: maxBytes + 1 };
	try {
		if (enc === "gzip" || enc === "x-gzip") return { ok: true, body: gunzipSync(body, options) };
		if (enc === "deflate") {
			try {
				return { ok: true, body: inflateSync(body, options) };
			} catch {
				return { ok: true, body: inflateRawSync(body, options) };
			}
		}
		if (enc === "br") return { ok: true, body: brotliDecompressSync(body, options) };
	} catch (err) {
		const code = err !== null && typeof err === "object" && "code" in err ? String(err.code) : "";
		if (code === "ERR_BUFFER_TOO_LARGE") {
			return { ok: false, kind: "too-large", error: `response is larger than ${maxBytes} bytes` };
		}
		return {
			ok: false,
			kind: "unsupported",
			error: `response could not be decompressed (${enc})`,
		};
	}
	return { ok: false, kind: "unsupported", error: `unsupported content-encoding "${encoding.trim()}"` };
}

class TooLargeError extends Error {
	constructor() {
		super("response is too large");
		this.name = "PublicEgressTooLarge";
	}
}

export function pinnedRequest(hop: PinnedHop): Promise<HopResponse> {
	const maxBytes = hop.maxBytes ?? 2 * 1024 * 1024;
	return new Promise<HopResponse>((resolve, reject) => {
		let settled = false;
		const fail = (err: unknown): void => {
			if (settled) return;
			settled = true;
			reject(err instanceof Error ? err : new Error(String(err)));
		};
		const transport = hop.protocol === "https:" ? httpsRequest : httpRequest;
		const req = transport(
			{
				protocol: hop.protocol,
				hostname: hop.host,
				port: hop.port,
				path: hop.path,
				method: "GET",
				headers: {
					host: hop.url.host,
					"user-agent": "GoblinPublicLookup/1.0",
					accept:
						"text/html,application/xhtml+xml,text/plain;q=0.9,text/markdown;q=0.9,application/json;q=0.8,application/pdf;q=0.5,*/*;q=0.1",
					"accept-encoding": "identity",
				},
				agent: false,
				servername: hop.host,
				...(hop.signal === undefined ? {} : { signal: hop.signal }),
				lookup: (_hostname, options, callback) => {
					if (options?.all === true) {
						callback(null, [{ address: hop.address, family: hop.family }]);
					} else {
						callback(null, hop.address, hop.family);
					}
				},
			},
			(res: IncomingMessage) => {
				const chunks: Buffer[] = [];
				let seen = 0;
				res.on("data", (chunk: Buffer | string) => {
					const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
					seen += buf.byteLength;
					if (seen > maxBytes) {
						const tooLarge = new TooLargeError();
						fail(tooLarge);
						req.destroy(tooLarge);
						return;
					}
					chunks.push(buf);
				});
				res.on("end", () => {
					if (settled) return;
					settled = true;
					const headers: Record<string, string> = {};
					for (const [key, value] of Object.entries(res.headers)) {
						if (value === undefined) continue;
						headers[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
					}
					const remote = res.socket?.remoteAddress;
					resolve({
						status: res.statusCode ?? 0,
						headers,
						body: Buffer.concat(chunks, seen),
						...(remote === undefined ? {} : { remoteAddress: remote }),
					});
				});
				res.on("error", fail);
			},
		);
		req.on("error", fail);
		req.end();
	});
}

export const realPinnedRequest = pinnedRequest;

async function defaultResolve(host: string): Promise<{ address: string; family: 4 | 6 }[]> {
	const rows = await new Promise<{ address: string; family: number }[]>((resolve, reject) => {
		dnsLookup(host, { all: true, verbatim: true }, (err, addresses) => {
			if (err !== null) reject(err);
			else resolve(addresses);
		});
	});
	const out: { address: string; family: 4 | 6 }[] = [];
	for (const row of rows) {
		if (row.family === 4) out.push({ address: row.address, family: 4 });
		else if (row.family === 6) out.push({ address: row.address, family: 6 });
		else throw new Error(`DNS returned an unknown address family for ${host}`);
	}
	return out;
}

function refused(kind: EgressFailureKind, error: string, fields: Record<string, unknown>): EgressFailure {
	log.warn("public egress refused", { kind, ...fields });
	return { ok: false, kind, error };
}

function isAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

function combineSignals(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
	const present = signals.filter((s): s is AbortSignal => s !== undefined);
	if (present.length === 0) return undefined;
	if (present.length === 1) return present[0];
	if (typeof AbortSignal.any === "function") return AbortSignal.any(present);
	const controller = new AbortController();
	for (const signal of present) {
		if (signal.aborted) controller.abort(signal.reason);
		else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
	}
	return controller.signal;
}

export async function guardedGet(raw: string, deps: PublicEgressDeps, signal?: AbortSignal): Promise<GuardedResponse | EgressFailure> {
	const callerSignal = signal ?? deps.signal;
	const maxBytes = deps.maxBytes ?? 2 * 1024 * 1024;
	const hopTimeoutMs = deps.hopTimeoutMs ?? 15_000;
	const totalTimeoutMs = deps.totalTimeoutMs ?? 30_000;
	const resolve = deps.resolve?.bind(deps) ?? defaultResolve;
	const request = deps.request?.bind(deps) ?? pinnedRequest;
	using total = deadline(totalTimeoutMs);
	const hops: string[] = [];
	let current = raw;
	let redirects = 0;
	for (;;) {
		if (isAborted(callerSignal)) return refused("cancelled", "the lookup was cancelled", {});
		const checked = checkPublicUrl(current, deps.blockedHosts);
		if (!checked.ok) return refused("blocked-url", checked.reason, { url: current });
		const url = checked.url;
		hops.push(url.href);
		const started = performance.now();
		let addresses: { address: string; family: 4 | 6 }[];
		try {
			const resolved = await within(resolve(url.hostname), Math.min(hopTimeoutMs, totalTimeoutMs), combineSignals([total.signal, callerSignal]));
			if (resolved.kind === "timeout" || resolved.kind === "aborted") {
				if (isAborted(callerSignal)) return refused("cancelled", "the lookup was cancelled", { host: url.hostname });
				return refused("timeout", `timed out resolving ${url.hostname}`, { host: url.hostname });
			}
			addresses = resolved.value;
		} catch (err) {
			if (isAborted(callerSignal)) return refused("cancelled", "the lookup was cancelled", { host: url.hostname });
			return refused("dns", `could not resolve ${url.hostname}: ${err instanceof Error ? err.message : String(err)}`, {
				host: url.hostname,
			});
		}
		if (addresses.length === 0) {
			return refused("blocked-address", `${url.hostname} resolved to no addresses`, { host: url.hostname });
		}
		if (!addresses.every((row) => isPublicAddress(row.address))) {
			return refused("blocked-address", `${url.hostname} resolved to a non-public address`, {
				host: url.hostname,
				addresses: addresses.map((row) => row.address),
			});
		}
		const pinned = addresses[0];
		if (pinned === undefined) {
			return refused("blocked-address", `${url.hostname} resolved to no addresses`, { host: url.hostname });
		}
		if (isAborted(callerSignal)) return refused("cancelled", "the lookup was cancelled", { host: url.hostname });
		using hopLimit = deadline(Math.min(hopTimeoutMs, Math.max(1, totalTimeoutMs - (performance.now() - started))), combineSignals([total.signal, callerSignal]));
		const hop: PinnedHop = {
			url,
			host: url.hostname,
			address: pinned.address,
			family: pinned.family,
			port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
			protocol: url.protocol,
			path: `${url.pathname}${url.search}`,
			signal: hopLimit.signal,
			maxBytes,
		};
		let response: HopResponse;
		try {
			const outcome = await within(request(hop), hopTimeoutMs, combineSignals([total.signal, callerSignal]));
			if (outcome.kind === "timeout" || outcome.kind === "aborted") {
				if (isAborted(callerSignal)) return refused("cancelled", "the lookup was cancelled", { host: url.hostname });
				return refused("timeout", `timed out fetching ${url.hostname}`, { host: url.hostname });
			}
			response = outcome.value;
		} catch (err) {
			if (isAborted(callerSignal)) return refused("cancelled", "the lookup was cancelled", { host: url.hostname });
			if (err instanceof TooLargeError || (err instanceof Error && err.name === "PublicEgressTooLarge")) {
				return refused("too-large", `response is larger than ${maxBytes} bytes`, { host: url.hostname });
			}
			if (hopLimit.expired() || total.expired()) {
				return refused("timeout", `timed out fetching ${url.hostname}`, { host: url.hostname });
			}
			return refused("http", `request to ${url.hostname} failed: ${err instanceof Error ? err.message : String(err)}`, {
				host: url.hostname,
			});
		}
		if (
			response.remoteAddress !== undefined &&
			normalizeAddress(response.remoteAddress) !== normalizeAddress(pinned.address)
		) {
			return refused(
				"blocked-address",
				`connected address for ${url.hostname} does not match the validated address`,
				{ host: url.hostname, address: pinned.address, remoteAddress: response.remoteAddress },
			);
		}
		log.info("public egress hop", {
			host: url.hostname,
			address: pinned.address,
			status: response.status,
			bytes: response.body.byteLength,
			ms: Math.round(performance.now() - started),
		});
		if (response.status >= 300 && response.status < 400) {
			const location = headerValue(response.headers, "location");
			if (location === undefined || location === "") {
				return refused("http", `HTTP ${response.status} redirect without a Location header`, {
					host: url.hostname,
					status: response.status,
				});
			}
			if (redirects >= 5) {
				return refused("redirects", "too many redirects", { host: url.hostname, status: response.status });
			}
			redirects++;
			try {
				current = new URL(location, url).href;
			} catch {
				return refused("blocked-url", `redirect target is not a valid URL`, { host: url.hostname });
			}
			continue;
		}
		if (response.status < 200 || response.status >= 300) {
			return refused("http", `HTTP ${response.status} from ${url.hostname}`, {
				host: url.hostname,
				status: response.status,
			});
		}
		if (response.body.byteLength > maxBytes && headerValue(response.headers, "content-encoding") === undefined) {
			return refused("too-large", `response is larger than ${maxBytes} bytes`, { host: url.hostname });
		}
		const encoding = headerValue(response.headers, "content-encoding") ?? "";
		const decoded = decompress(response.body, encoding, maxBytes);
		if (!decoded.ok) return refused(decoded.kind, decoded.error, { host: url.hostname });
		if (decoded.body.byteLength > maxBytes) {
			return refused("too-large", `response is larger than ${maxBytes} bytes`, { host: url.hostname });
		}
		return {
			ok: true,
			url: url.href,
			hops: [...hops],
			status: response.status,
			contentType: headerValue(response.headers, "content-type") ?? "",
			body: decoded.body,
		};
	}
}
