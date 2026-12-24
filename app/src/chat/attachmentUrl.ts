import { rawRequest, statusFailure, telegramDoor } from "../api.ts";

const INLINE_IMAGE =
	/^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)$/;
const INLINE_AUDIO = /^audio\//;

export async function fetchAttachment(
	token: string | null,
	path: string,
): Promise<Response> {
	const name = encodeURIComponent(path.split("/").pop() ?? "");
	const res = await rawRequest(
		token,
		telegramDoor() ? `/api/app/attachments/file?name=${name}` : `/api/app/attachments/${name}`,
	);
	if (!res.ok) throw new Error(statusFailure("Couldn't load this file", res.status));
	return res;
}

export async function fetchAttachmentUrl(
	token: string | null,
	path: string,
): Promise<string> {
	const res = await fetchAttachment(token, path);
	const bytes = await res.blob();
	if (INLINE_IMAGE.test(bytes.type) || INLINE_AUDIO.test(bytes.type)) {
		return URL.createObjectURL(bytes);
	}
	return URL.createObjectURL(
		new Blob([bytes], { type: "application/octet-stream" }),
	);
}
