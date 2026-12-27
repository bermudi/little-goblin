import { rm } from "node:fs/promises";
import type { BrowserSignins } from "../../browser-signins.ts";
import { log } from "../../log.ts";

export interface CaptureGateDeps {
	conversation: string;
	desktop: string;
	browserSignins?: Pick<BrowserSignins, "captureGate"> | undefined;
}

type Refusal = { error: string };

async function captureRefusal(deps: CaptureGateDeps): Promise<Refusal | null> {
	const gate = await deps.browserSignins?.captureGate(deps.conversation, deps.desktop);
	return gate === undefined || gate.ok ? null : { error: gate.reason };
}

export async function gatedCapture<T extends object>(
	deps: CaptureGateDeps,
	capture: () => Promise<T>,
	discard?: (captured: T) => Promise<void>,
): Promise<T | Refusal> {
	const refusal = await captureRefusal(deps);
	if (refusal !== null) return refusal;
	const captured = await capture();
	let allowed = false;
	try {
		const settled = await captureRefusal(deps);
		allowed = settled === null;
		return settled ?? captured;
	} finally {
		if (!allowed) await discard?.(captured);
	}
}

export async function discardFrame(frame: { id: string; path: string }): Promise<void> {
	try {
		await rm(frame.path, { force: true });
		log.info("refused desktop frame deleted", { observation: frame.id });
	} catch (err) {
		log.error("refused desktop frame could not be deleted", err, { observation: frame.id, path: frame.path });
	}
}
