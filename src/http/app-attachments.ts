import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { isStoredAttachmentPath, persistAttachment } from '../agent/attachments.ts';
import type { AttachmentRef } from '../agent/attachments.ts';
import { normalizeRecordedAudio } from "../agent/recording.ts";
import { paths } from "../home-layout.ts";
import { log } from "../log.ts";
import { NO_STORE } from './app-shared.ts';
import type { AppChannelDeps } from './app-shared.ts';
import type { AppAttachmentResponse } from "./app-wire.ts";
import { readBodyBytesCapped } from "./check.ts";

const UPLOAD_CAP = 32 * 1024 * 1024;

export async function handleAttachmentsRoute(
	req: Request,
	url: URL,
	deps: AppChannelDeps,
): Promise<Response | null> {
	const path = url.pathname;

	if (path === "/api/app/attachments") {
		if (req.method !== "POST") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		const bytes = await readBodyBytesCapped(req, UPLOAD_CAP);
		if (bytes === null) {
			return Response.json({ error: "attachment too large" }, { status: 413, headers: NO_STORE });
		}
		const headers = new Headers(req.headers);
		headers.delete("content-length");
		let form: Awaited<ReturnType<Request["formData"]>>;
		try {
			form = await new Request(req.url, { method: "POST", headers, body: bytes }).formData();
		} catch {
			return Response.json(
				{ error: "expected multipart form" },
				{ status: 400, headers: NO_STORE },
			);
		}
		const file = form.get("file");
		if (typeof file !== "object" || file === null) {
			return Response.json({ error: "no file in upload" }, { status: 400, headers: NO_STORE });
		}
		if (file.size === 0) {
			return Response.json({ error: "the file is empty" }, { status: 400, headers: NO_STORE });
		}
		if (file.size > UPLOAD_CAP) {
			return Response.json({ error: "attachment too large" }, { status: 413, headers: NO_STORE });
		}
		let mediaType = file.type || "application/octet-stream";
		const saved = await persistAttachment(
			`app-${randomUUID()}`,
			file.name || "upload",
			"app",
			async (temp) => {
				await Bun.write(temp, file);
				try {
					mediaType = (await normalizeRecordedAudio(temp, mediaType)).mediaType;
				} catch (err) {
					log.warn("app audio normalize failed — upload kept verbatim", err, {
						filename: file.name,
						mediaType: file.type,
					});
				}
			},
			undefined,
			() => mediaType,
		);
		const ref: AttachmentRef = {
			path: saved.path,
			mediaType,
			filename: file.name || "upload",
			size: saved.size,
			...(saved.sha256 !== undefined ? { sha256: saved.sha256 } : {}),
		};
		log.info("app attachment uploaded", {
			filename: ref.filename,
			mediaType: ref.mediaType,
			size: ref.size,
		});
		const body: AppAttachmentResponse = { ref };
		return Response.json(body, { status: 201, headers: NO_STORE });
	}

	if (path.startsWith("/api/app/attachments/")) {
		if (req.method !== "GET") {
			return Response.json({ error: "method" }, { status: 405, headers: NO_STORE });
		}
		let name: string;
		try {
			name = decodeURIComponent(path.slice("/api/app/attachments/".length));
		} catch {
			return Response.json({ error: "bad name" }, { status: 400, headers: NO_STORE });
		}
		const file = join(paths.attachments(), name);
		if (
			name === "" ||
			name.startsWith(".") ||
			basename(name) !== name ||
			!isStoredAttachmentPath(file)
		) {
			return Response.json({ error: "bad name" }, { status: 400, headers: NO_STORE });
		}
		const blob = Bun.file(file);
		if (!(await blob.exists())) {
			return Response.json({ error: "not found" }, { status: 404, headers: NO_STORE });
		}
		const type =
			blob.type === "" || blob.type.startsWith("image/svg") ? "application/octet-stream" : blob.type;
		return new Response(blob, {
			headers: {
				"content-type": type,
				"cache-control": "private, max-age=31536000, immutable",
				"x-content-type-options": "nosniff",
				"content-security-policy": "sandbox",
				...(/^(image|audio|video)\//.test(type) ? {} : { "content-disposition": "attachment" }),
			},
		});
	}

	return null;
}
