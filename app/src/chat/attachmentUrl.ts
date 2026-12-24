import { rawRequest, statusFailure, telegramDoor } from "../api.ts";
import { isInlineImage } from "./inlineImage.ts";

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
	if (isInlineImage(bytes.type) || INLINE_AUDIO.test(bytes.type)) {
		return URL.createObjectURL(bytes);
	}
	return URL.createObjectURL(
		new Blob([bytes], { type: "application/octet-stream" }),
	);
}
