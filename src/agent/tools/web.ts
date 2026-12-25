import type { AuthStore } from "../../auth.ts";
import type { Config } from "../../config-schema.ts";
import { log } from "../../log.ts";
import { errorMessage } from "../../narrow.ts";

export interface WebToolDeps {
	configRef: { current: Config };
	auth: AuthStore;
	canPage?: () => boolean;
	canPageWithReadFile?: () => boolean;
	canSendFile?: () => boolean;
}

export interface SearchHit {
	title: string;
	url: string;
	snippet: string;
}

export class ProviderError extends Error {
	constructor(
		public readonly provider: string,
		message: string,
		/** HTTP status when the failure is a received non-2xx response. */
		public readonly httpStatus?: number,
	) {
		super(`${provider}: ${message}`);
		this.name = "ProviderError";
	}
}

const BODY_HEAD = 300;
const ERROR_BODY_CAP = 64 * 1024;
const JSON_CAP = 8 * 1024 * 1024;

export async function readCapped(
	body: ReadableStream<Uint8Array> | null,
	cap: number,
): Promise<{ tooLarge: boolean; bytes: Uint8Array; seen: number }> {
	if (body === null) return { tooLarge: false, bytes: new Uint8Array(), seen: 0 };
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let seen = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done || !value) break;
		chunks.push(value);
		seen += value.byteLength;
		if (seen > cap) {
			await reader.cancel();
			break;
		}
	}
	const bytes = new Uint8Array(seen);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return { tooLarge: seen > cap, bytes, seen };
}

export const TEXTUAL =
	/^(text\/|application\/(json|xml|x-yaml|yaml|javascript|toml)|application\/[a-z0-9.-]+\+(json|xml)$)/;

const META_SCAN_BYTES = 4_096;
const HEADER_CHARSET = /;\s*charset\s*=\s*"?([\w.:-]+)/i;
const META_CHARSET = /<meta\s[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i;

export function decodeText(bytes: Uint8Array, contentTypeHeader: string): string {
	const label =
		HEADER_CHARSET.exec(contentTypeHeader)?.[1] ??
		META_CHARSET.exec(new TextDecoder("latin1").decode(bytes.subarray(0, META_SCAN_BYTES)))?.[1];
	return decoderFor(label).decode(bytes);
}

function decoderFor(label: string | undefined): TextDecoder {
	if (label !== undefined) {
		try {
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the constructor checks the label and throws on an unknown one
			return new TextDecoder(label.toLowerCase() as ConstructorParameters<typeof TextDecoder>[0]);
		} catch {
			log.info("unknown page charset; reading as UTF-8", { charset: label });
		}
	}
	return new TextDecoder("utf-8");
}

export const VENDOR_ERROR_LOGGED = 300;

export function abortedError(what: string): Error {
	const err = new Error(`${what} aborted`);
	err.name = "AbortError";
	return err;
}

export interface WebControl {
	signal?: AbortSignal | undefined;
	redirect?: NonNullable<RequestInit["redirect"]> | undefined;
}

function timeoutSignal(timeoutMs: number, caller: AbortSignal | undefined): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	if (caller === undefined) return timeout;
	if (typeof AbortSignal.any === "function") return AbortSignal.any([timeout, caller]);
	const controller = new AbortController();
	for (const signal of [timeout, caller]) {
		if (signal.aborted) controller.abort(signal.reason);
		else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
	}
	return controller.signal;
}

export async function fetchOk(
	provider: string,
	url: string,
	init: RequestInit,
	timeoutMs: number,
	control?: WebControl,
): Promise<Response> {
	let res: Response;
	try {
		res = await fetch(url, {
			...init,
			...(control?.redirect === undefined ? {} : { redirect: control.redirect }),
			signal: timeoutSignal(timeoutMs, control?.signal),
		});
	} catch (err) {
		throw new ProviderError(provider, `request failed — ${errorMessage(err)}`);
	}
	if (!res.ok) {
		let text = "";
		try {
			({ text } = await readTextCapped(res, ERROR_BODY_CAP));
		} catch {
			// A swallowed error body must not mask the HTTP status.
			text = "";
		}
		const body = text.replace(/\s+/g, " ").trim();
		log.warn("web provider HTTP error", {
			provider,
			status: res.status,
			bodyHead: body.slice(0, BODY_HEAD),
		});
		throw new ProviderError(provider, `HTTP ${res.status}`, res.status);
	}
	return res;
}

export interface HttpMeta {
	status: number;
	contentType: string;
	bytes: number;
}

export function resMeta(res: Response, bytes = 0): HttpMeta {
	return {
		status: res.status,
		contentType: (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "",
		bytes,
	};
}

export async function readTextCapped(
	res: Response,
	cap: number,
): Promise<{ tooLarge: boolean; text: string }> {
	const { tooLarge, bytes } = await readCapped(res.body, cap);
	return { tooLarge, text: new TextDecoder("utf-8", { fatal: false }).decode(bytes) };
}

export async function readJson(
	provider: string,
	res: Response,
	opts: { logBody?: boolean } = {},
): Promise<{ data: unknown; bytes: number }> {
	const { tooLarge, text } = await readTextCapped(res, JSON_CAP);
	if (tooLarge) {
		throw new ProviderError(
			provider,
			`response exceeds the ${JSON_CAP / 1024 / 1024} MiB read cap`,
		);
	}
	let data: unknown;
	try {
		data = JSON.parse(text) as unknown;
	} catch (err) {
		log.warn("web provider sent a non-JSON response", {
			provider,
			chars: text.length,
			...(opts.logBody === true
				? { error: errorMessage(err).slice(0, BODY_HEAD), bodyHead: text.slice(0, BODY_HEAD) }
				: {}),
		});
		throw new ProviderError(provider, "non-JSON response");
	}
	return { data, bytes: Buffer.byteLength(text) };
}

export async function postJson(
	provider: string,
	url: string,
	headers: Record<string, string>,
	body: unknown,
	timeoutMs: number,
	control?: WebControl,
): Promise<{ data: unknown; status: number; meta: HttpMeta }> {
	const res = await fetchOk(
		provider,
		url,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		},
		timeoutMs,
		control,
	);
	const { data, bytes } = await readJson(provider, res, { logBody: true });
	return { data, status: res.status, meta: resMeta(res, bytes) };
}

export function clampChars(text: string, max: number): string {
	const chars = [...text.trim()];
	return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
}

export function renderHits(hits: SearchHit[]): string {
	if (hits.length === 0) return "No matches.";
	return hits
		.map((hit, i) => {
			const snippet = clampChars(hit.snippet.replace(/\s+/g, " "), 300);
			const line = `${i + 1}. ${clampChars(hit.title, 200)} — ${hit.url}`;
			return snippet === "" ? line : `${line}\n   ${snippet}`;
		})
		.join("\n");
}

export function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function fenceUntrusted(tag: string, note: string, body: string): string {
	const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const safe = body.replace(new RegExp(`</${esc}`, "gi"), `<\\/${esc}`);
	return `<${tag}>\n${safe}\n</${tag}>\n${note}`;
}

const BINARY_SAMPLE_CHARS = 4_096;

export function looksBinary(bytes: Uint8Array, text: string): boolean {
	if (bytes.includes(0)) return true;
	const sample = text.slice(0, BINARY_SAMPLE_CHARS);
	const unreadable = sample.match(/[^\P{Cc}\t\n\r]|\uFFFD/gu)?.length ?? 0;
	return unreadable * 5 > sample.length;
}
