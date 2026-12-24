import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

const fileNameSchema = z.object({
	name: z.string().min(1),
	mediaType: z.string().min(1),
});

const inlineFileSchema = fileNameSchema.extend({ base64: z.string() });

const storedFileSchema = fileNameSchema.extend({ id: z.string().min(1), size: z.number().int().nonnegative() });

const sharedFileSchema = z.union([inlineFileSchema, storedFileSchema]);

const chunkSchema = z.object({ base64: z.string() });

const sharedPayloadSchema = z.object({
	text: z.string().nullable().default(null),
	subject: z.string().nullable().default(null),
	files: z.array(sharedFileSchema),
});

const takeResultSchema = z.object({ share: sharedPayloadSchema.nullable().default(null) });

export interface ShareListener {
	remove(): Promise<void>;
}

export interface GoblinSharePlugin {
	take(): Promise<unknown>;
	readChunk?(options: { id: string; offset: number }): Promise<unknown>;
	addListener(event: "share", listener: () => void): ShareListener | Promise<ShareListener>;
}

export const ALWAYS_ROLLING_SHARE_KEY = "goblin.share.always-rolling";

export function goblinSharePlugin(): GoblinSharePlugin | undefined {
	return typeof window === "undefined" ? undefined : window.Capacitor?.Plugins?.GoblinShare;
}

export function loadAlwaysRollingShare(): boolean {
	try {
		return localStorage.getItem(ALWAYS_ROLLING_SHARE_KEY) === "true";
	} catch {
		return false;
	}
}

export function saveAlwaysRollingShare(value: boolean): void {
	try {
		localStorage.setItem(ALWAYS_ROLLING_SHARE_KEY, String(value));
	} catch {
		return;
	}
}

declare global {
	interface GoblinCapacitorPlugins {
		GoblinShare?: GoblinSharePlugin;
	}
	interface Window {
		Capacitor?: { Plugins?: GoblinCapacitorPlugins };
	}
}

export interface PendingShare {
	text: string | null;
	subject: string | null;
	files: File[];
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
	let binary: string;
	try {
		binary = atob(base64);
	} catch {
		throw new Error("Shared file has invalid base64 data");
	}
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	return bytes;
}

function inlineFile({ name, mediaType, base64 }: z.infer<typeof inlineFileSchema>): File {
	return new File([decodeBase64(base64)], name, { type: mediaType });
}

async function storedFile(plugin: GoblinSharePlugin, { name, mediaType, id, size }: z.infer<typeof storedFileSchema>): Promise<File> {
	const parts: Uint8Array<ArrayBuffer>[] = [];
	let offset = 0;
	while (offset < size) {
		const bytes = decodeBase64(chunkSchema.parse(await plugin.readChunk?.({ id, offset })).base64);
		if (bytes.length === 0) throw new Error("Shared file ended early");
		parts.push(bytes);
		offset += bytes.length;
	}
	return new File(parts, name, { type: mediaType });
}

export function parseSharedPayload(value: unknown): PendingShare {
	const parsed = takeResultSchema.parse(value).share;
	if (parsed === null) {
		throw new Error("No shared item is pending");
	}
	const files = parsed.files.map((file) => inlineFile(inlineFileSchema.parse(file)));
	return { text: parsed.text, subject: parsed.subject, files };
}

async function readShare(plugin: GoblinSharePlugin, share: z.infer<typeof sharedPayloadSchema>): Promise<PendingShare> {
	const files: File[] = [];
	for (const file of share.files) {
		files.push("base64" in file ? inlineFile(file) : await storedFile(plugin, file));
	}
	return { text: share.text, subject: share.subject, files };
}

export function usePendingShare(): {
	share: PendingShare | null;
	unreadable: boolean;
	clear(): void;
	dismissUnreadable: () => void;
} {
	const [share, setShare] = useState<PendingShare | null>(null);
	const [unreadable, setUnreadable] = useState(false);
	const clear = useCallback(() => setShare(null), []);
	const dismissUnreadable = useCallback(() => setUnreadable(false), []);
	useEffect(() => {
		const plugin = goblinSharePlugin();
		if (plugin === undefined) return;
		let live = true;
		let listener: ShareListener | null = null;
		let newest = 0;
		const take = async () => {
			let mine = newest;
			try {
				const taken = takeResultSchema.parse(await plugin.take()).share;
				if (taken === null) return;
				mine = ++newest;
				const pending = await readShare(plugin, taken);
				if (live && mine === newest) {
					setUnreadable(false);
					setShare(pending);
				}
			} catch (error) {
				console.warn("Shared item dropped: unreadable", error);
				if (live && mine === newest) {
					setShare(null);
					setUnreadable(true);
				}
			}
		};
		void Promise.resolve()
			.then(() => plugin.addListener("share", () => void take()))
			.then(
				(value) => {
					if (!live) {
						void value.remove();
						return;
					}
					listener = value;
					void take();
				},
				() => void take(),
			);
		return () => {
			live = false;
			void listener?.remove();
		};
	}, []);
	return { share, unreadable, clear, dismissUnreadable };
}
