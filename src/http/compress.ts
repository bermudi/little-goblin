import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { log } from "../log.ts";
import { negotiateEncoding } from "./app-dist.ts";

const MIN_BYTES = 1_024;
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

function isDynamicJson(res: Response): boolean {
	return (
		res.status === 200 &&
		res.body !== null &&
		(res.headers.get("content-type") ?? "").startsWith("application/json") &&
		(res.headers.get("cache-control") ?? "").includes("no-store") &&
		!res.headers.has("content-encoding") &&
		!res.headers.has("content-disposition")
	);
}

export async function compressJson(acceptEncoding: string | null, res: Response): Promise<Response> {
	if (!isDynamicJson(res)) return res;
	const headers = new Headers(res.headers);
	headers.set("vary", "accept-encoding");
	const encoding = negotiateEncoding(acceptEncoding);
	const raw = new Uint8Array(await res.arrayBuffer());
	if (encoding === null || raw.byteLength < MIN_BYTES) return new Response(raw, { status: res.status, headers });
	try {
		const sent =
			encoding === "br"
				? await brotliAsync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
				: await gzipAsync(raw, { level: 5 });
		headers.set("content-encoding", encoding);
		headers.delete("content-length");
		return new Response(sent, { status: res.status, headers });
	} catch (err) {
		log.warn("answer sent uncompressed", err, { encoding, bytes: raw.byteLength });
		return new Response(raw, { status: res.status, headers });
	}
}
