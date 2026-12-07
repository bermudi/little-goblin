import { z } from "zod";
import { writeAndroidPush } from "./api.ts";

const registrationSchema = z.object({
	installationId: z.uuidv4(),
	token: z.string().min(1),
});
const bindingSchema = z.object({ installationId: z.uuidv4().nullish() });
const statusSchema = bindingSchema.extend({ available: z.boolean(), allowed: z.boolean() });

interface AndroidPushBridge {
	status(): Promise<unknown>;
	enable(): Promise<unknown>;
	registration(): Promise<unknown>;
	disable(): Promise<unknown>;
}

declare global {
	interface GoblinCapacitorPlugins {
		GoblinPush?: AndroidPushBridge;
	}
	interface Window {
		Capacitor?: { Plugins?: GoblinCapacitorPlugins };
	}
}

export function androidPushBridge(): AndroidPushBridge | undefined {
	return typeof window === "undefined" ? undefined : window.Capacitor?.Plugins?.GoblinPush;
}

let pending: Promise<void> = Promise.resolve();

function change(action: () => Promise<void>): Promise<void> {
	const work = pending.then(action);
	pending = work.catch(() => undefined);
	return work;
}

export async function androidPushState(bridge: AndroidPushBridge) {
	const state = statusSchema.safeParse(await bridge.status());
	if (!state.success) throw new Error("Could not read Android notifications status.");
	return state.data;
}

export function enableAndroidPush(bridge: AndroidPushBridge, appToken: string | null) {
	return change(async () => {
		const registration = registrationSchema.safeParse(await bridge.enable());
		if (!registration.success) throw new Error("Android did not return a notification registration.");
		await writeAndroidPush(appToken, registration.data);
	});
}

export function disableAndroidPush(bridge: AndroidPushBridge, appToken: string | null) {
	return change(async () => {
		const { installationId } = await androidPushState(bridge);
		if (installationId != null) await writeAndroidPush(appToken, { installationId });
		await bridge.disable();
	});
}

export function startAndroidPushSync(appToken: string | null): (() => void) | undefined {
	const bridge = androidPushBridge();
	if (bridge === undefined) return;
	let active = true;
	const refresh = () => {
		if (document.visibilityState === "hidden") return;
		void change(async () => {
			if (!active) return;
			const raw = await bridge.registration();
			if (!active || raw == null) return;
			const registration = registrationSchema.safeParse(raw);
			if (!registration.success) throw new Error("Android returned an invalid notification registration.");
			await writeAndroidPush(appToken, registration.data);
		}).catch(() => {
			globalThis.console.warn("Could not refresh the Android notification registration.");
		});
	};
	refresh();
	document.addEventListener("visibilitychange", refresh);
	window.addEventListener("online", refresh);
	return () => {
		active = false;
		document.removeEventListener("visibilitychange", refresh);
		window.removeEventListener("online", refresh);
	};
}
