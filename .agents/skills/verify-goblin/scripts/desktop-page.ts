#!/usr/bin/env bun
import { z } from "zod";
import { BrowserChannel, launchBrowserTarget } from "../../../../src/browser-channel.ts";
import { containerNameForDesktop } from "../../../../src/desktops.ts";
import { setLogStream } from "../../../../src/log.ts";

setLogStream(process.stderr);

const [desktop, url] = process.argv.slice(2);
if (desktop === undefined || url === undefined) {
	process.stderr.write("usage: desktop-page.ts <desktop> <url>\n");
	process.exit(64);
}
if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(desktop)) {
	process.stderr.write(`bad desktop name: ${desktop}\n`);
	process.exit(64);
}

const container = containerNameForDesktop(desktop);
const targetList = z.object({
	targetInfos: z.array(z.object({ targetId: z.string(), type: z.string() })).default([]),
});

async function pageTargets(channel: BrowserChannel): Promise<Array<{ targetId: string; type: string }>> {
	const parsed = targetList.parse(await channel.send("Target.getTargets"));
	return parsed.targetInfos.filter((target) => target.type === "page");
}

const channel = BrowserChannel.connect(container);
try {
	const pages = await pageTargets(channel);
	await Promise.all(pages.map((target) => channel.send("Target.closeTarget", { targetId: target.targetId }).catch(() => undefined)));
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		if ((await pageTargets(channel)).length === 0) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
} finally {
	channel.close();
}
await launchBrowserTarget(container, url);
process.stdout.write(`launched ${url}\n`);
