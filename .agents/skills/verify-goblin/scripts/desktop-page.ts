#!/usr/bin/env bun
import { z } from "zod";
import { BrowserChannel, launchBrowserTarget } from "../../../../src/browser-channel.ts";
import { setLogStream } from "../../../../src/log.ts";
import { requireThrowawayDesktop } from "./desktop-ownership.ts";

const targetList = z.object({
	targetInfos: z.array(z.object({ targetId: z.string(), type: z.string() })).default([]),
});

export interface TargetSender {
	send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

async function pageTargets(channel: TargetSender): Promise<Array<{ targetId: string; type: string }>> {
	const parsed = targetList.parse(await channel.send("Target.getTargets"));
	return parsed.targetInfos.filter((target) => target.type === "page");
}

export async function closeExistingPages(channel: TargetSender, timeoutMs = 5_000): Promise<void> {
	const pages = await pageTargets(channel);
	await Promise.all(pages.map((target) => channel.send("Target.closeTarget", { targetId: target.targetId }).catch(() => undefined)));
	const deadline = Date.now() + timeoutMs;
	while (true) {
		if ((await pageTargets(channel)).length === 0) return;
		if (Date.now() >= deadline) throw new Error("existing browser pages did not close");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

async function main(): Promise<void> {
	setLogStream(process.stderr);
	const [instance, desktop, url] = process.argv.slice(2);
	if (instance === undefined || desktop === undefined || url === undefined) {
		process.stderr.write("usage: desktop-page.ts <instance> <desktop> <url>\n");
		process.exit(64);
	}
	if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(desktop)) {
		process.stderr.write(`bad desktop name: ${desktop}\n`);
		process.exit(64);
	}
	let container: string;
	try {
		container = requireThrowawayDesktop(instance, desktop);
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
	const channel = BrowserChannel.connect(container);
	try {
		await closeExistingPages(channel);
	} finally {
		channel.close();
	}
	await launchBrowserTarget(container, url);
	process.stdout.write(`launched ${url}\n`);
}

if (import.meta.main) {
	await main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	});
}
