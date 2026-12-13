import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

const sharedFileSchema = z.object({
	name: z.string().min(1),
	mediaType: z.string().min(1),
	base64: z.string(),
});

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

export function parseSharedPayload(value: unknown): PendingShare {
	const parsed = takeResultSchema.parse(value).share;
	if (parsed === null) {
		throw new Error("No shared item is pending");
	}
	const files = parsed.files.map(({ name, mediaType, base64 }) => {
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
		return new File([bytes], name, { type: mediaType });
	});
	return { text: parsed.text, subject: parsed.subject, files };
}

async function takePendingShare(plugin: GoblinSharePlugin): Promise<PendingShare | null> {
	const result = await plugin.take();
	const parsed = takeResultSchema.parse(result);
	return parsed.share === null ? null : parseSharedPayload(result);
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
		const take = async () => {
			try {
				const pending = await takePendingShare(plugin);
				if (live && pending !== null) {
					setUnreadable(false);
					setShare(pending);
				}
			} catch (error) {
				console.warn("Shared item dropped: unreadable", error);
				if (live) {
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
