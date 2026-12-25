import { describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { compressJson } from "./compress.ts";

const big = { text: "the same words again ".repeat(200) };
const answer = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json;charset=utf-8", "cache-control": "no-store", ...headers },
	});
const bytes = async (res: Response) => new Uint8Array(await res.arrayBuffer());

describe("compressJson", () => {
	test("sends a large JSON answer as brotli or gzip and keeps its headers", async () => {
		for (const [accept, encoding, open] of [
			["gzip, deflate, br", "br", brotliDecompressSync],
			["gzip", "gzip", gunzipSync],
		] as const) {
			const res = await compressJson(accept, answer(big, { "x-live-version": "7" }));
			expect(res.headers.get("content-encoding")).toBe(encoding);
			expect(res.headers.get("vary")).toBe("accept-encoding");
			expect(res.headers.get("cache-control")).toBe("no-store");
			expect(res.headers.get("x-live-version")).toBe("7");
			const sent = await bytes(res);
			expect(sent.byteLength).toBeLessThan(500);
			expect(JSON.parse(open(sent).toString())).toEqual(big);
		}
	});

	test("sends plain bytes to a client that asks for none, and for a small answer", async () => {
		for (const [accept, body] of [
			[null, big],
			["br;q=0, gzip;q=0", big],
			["br", { ok: true }],
		] as const) {
			const res = await compressJson(accept, answer(body));
			expect(res.headers.has("content-encoding")).toBe(false);
			expect(await res.json()).toEqual(body);
		}
	});

	test("leaves streams, files, errors and encoded answers alone", async () => {
		const untouched = [
			new Response("data: 1\n\n", { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } }),
			answer(big, { "content-disposition": "attachment" }),
			answer(big, { "content-encoding": "gzip" }),
			answer(big, { "cache-control": "public, max-age=60" }),
			answer(big, {}, 409),
			new Response(null, { status: 204 }),
		];
		for (const res of untouched) expect(await compressJson("br", res)).toBe(res);
	});
});
