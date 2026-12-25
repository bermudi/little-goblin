import { z } from "zod";
import { NOTICE_MS, newNoticeId, showNotice } from "./notice.tsx";

const CHUNK_BYTES = 512 * 1024;
const beginSchema = z.object({ id: z.string().min(1) });
const finishSchema = z.object({ name: z.string().min(1) });

export interface GoblinFilesPlugin {
	begin(options: { name: string }): Promise<unknown>;
	write(options: { id: string; base64: string }): Promise<unknown>;
	finish(options: { id: string }): Promise<unknown>;
	cancel(options: { id: string }): Promise<unknown>;
}

declare global {
	interface GoblinCapacitorPlugins {
		GoblinFiles?: GoblinFilesPlugin;
	}
	interface Window {
		Capacitor?: { Plugins?: GoblinCapacitorPlugins };
	}
}

type Source = () => Promise<Blob | Response>;

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
}

async function* pieces(source: Blob | Response): AsyncGenerator<Uint8Array> {
	const reader = source instanceof Blob ? null : source.body?.getReader();
	if (reader === null || reader === undefined) {
		const blob = source instanceof Blob ? source : await source.blob();
		for (let at = 0; at < blob.size; at += CHUNK_BYTES)
			yield new Uint8Array(await blob.slice(at, at + CHUNK_BYTES).arrayBuffer());
		return;
	}
	const held = new Uint8Array(CHUNK_BYTES);
	let filled = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		for (let at = 0; at < value.length; ) {
			const take = Math.min(CHUNK_BYTES - filled, value.length - at);
			held.set(value.subarray(at, at + take), filled);
			filled += take;
			at += take;
			if (filled === CHUNK_BYTES) {
				yield held;
				filled = 0;
			}
		}
	}
	if (filled > 0) yield held.subarray(0, filled);
}

async function save(plugin: GoblinFilesPlugin | undefined, name: string, load: Source): Promise<void> {
	const notice = newNoticeId();
	showNotice(notice, `Saving ${name}…`, Number.POSITIVE_INFINITY);
	let id: string | null = null;
	try {
		if (plugin === undefined) throw new Error("this version of the app can't save files. Install the newest app.");
		const source = await load();
		id = beginSchema.parse(await plugin.begin({ name })).id;
		for await (const piece of pieces(source)) await plugin.write({ id, base64: base64(piece) });
		const saved = finishSchema.parse(await plugin.finish({ id })).name;
		showNotice(notice, `Saved ${saved} to Downloads`, NOTICE_MS);
	} catch (error) {
		console.warn("Could not save a download", error);
		if (plugin !== undefined && id !== null)
			await plugin.cancel({ id }).catch((failed: unknown) => console.warn("Could not remove a half-saved download", failed));
		showNotice(
			notice,
			`Couldn't save ${name}: ${error instanceof Error ? error.message : String(error)}`,
			Number.POSITIVE_INFINITY,
		);
	}
}

export function downloadInApp(name: string, load: Source): boolean {
	if (typeof window === "undefined" || window.Capacitor === undefined) return false;
	void save(window.Capacitor.Plugins?.GoblinFiles, name, load);
	return true;
}

export function downloadBlob(name: string, blob: Blob): void {
	if (downloadInApp(name, () => Promise.resolve(blob))) return;
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	a.click();
	URL.revokeObjectURL(url);
}
