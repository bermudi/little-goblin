import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "../../../../src/testkit.ts";
import {
	readDesktopOrigin,
	requireThrowawayDesktop,
	resolveThrowawayHome,
	verifyThrowawayDesktop,
	type ContainerLike,
	type DesktopRowLike,
} from "./desktop-ownership.ts";

const desktop = "shop";
const container = "goblin-desk-shop";
const verifyImage = "localhost/goblin-desktop-verify:1130";
const liveImage = "localhost/goblin-desktop:2";
const rowCreatedAt = Date.parse("2026-12-15T10:00:00.000Z");

const baseRow: DesktopRowLike = {
	name: desktop,
	container,
	image: verifyImage,
	boot_gen: "2026-12-15T10:00:01.000Z",
	created_at: rowCreatedAt,
};

const baseInspect: ContainerLike = {
	name: container,
	image: verifyImage,
	labels: { "goblin.desktop": "1", "goblin.desktop.name": desktop },
	created: "2026-12-15T09:59:59.000Z",
	running: true,
	startedAt: "2026-12-15T10:00:01.000Z",
};

function verify(row: DesktopRowLike | null, inspect: ContainerLike, configImage = verifyImage, origin: "created" | "recreated" | "adopted" | "unknown" = "created"): void {
	verifyThrowawayDesktop({ desktop, configImage, row, inspect, origin });
}

test("throwaway desktop ownership accepts the container the throwaway instance created", () => {
	expect(() => verify(baseRow, baseInspect)).not.toThrow();
	expect(() => verify({ ...baseRow, boot_gen: null }, { ...baseInspect, startedAt: "2026-12-15T11:00:00.000Z" })).not.toThrow();
	expect(() => verify(baseRow, { ...baseInspect, created: "2026-12-15T10:05:00.000Z", startedAt: baseRow.boot_gen as string })).not.toThrow();
	expect(() => verify(
		{ ...baseRow, boot_gen: "2026-12-15T11:00:00.000Z" },
		{ ...baseInspect, created: "2026-12-15T11:00:00.000Z", startedAt: "2026-12-15T11:00:00.000Z" },
		verifyImage,
		"recreated",
	)).not.toThrow();
});

test("throwaway desktop ownership refuses a pre-existing adopted container", () => {
	expect(() => verify({ ...baseRow, image: liveImage }, { ...baseInspect, image: liveImage })).toThrow(/not created from the throwaway instance image/);
	expect(() => verify(baseRow, { ...baseInspect, created: "2026-12-14T10:00:00.000Z" })).toThrow(/predates the throwaway desktop row/);
	expect(() => verify(null, baseInspect)).toThrow(/no desktop row/);
	expect(() => verify({ ...baseRow, container: "goblin-desk-other" }, baseInspect)).toThrow(/not goblin-desk-shop/);
	expect(() => verify(baseRow, { ...baseInspect, name: "goblin-desk-other" })).toThrow(/is not goblin-desk-shop/);
	expect(() => verify(baseRow, { ...baseInspect, labels: {} })).toThrow(/lacks the goblin desktop labels/);
	expect(() => verify(baseRow, { ...baseInspect, labels: { "goblin.desktop": "1", "goblin.desktop.name": "other" } })).toThrow(/lacks the goblin desktop labels/);
	expect(() => verify(baseRow, { ...baseInspect, running: false })).toThrow(/not running/);
	expect(() => verify(baseRow, { ...baseInspect, startedAt: "2026-12-15T12:00:00.000Z" })).toThrow(/does not match the throwaway row boot/);
	expect(() => verify(baseRow, baseInspect, verifyImage, "adopted")).toThrow(/adopted/);
	expect(() => verify(baseRow, baseInspect, verifyImage, "unknown")).toThrow(/no desktop created/);
});

test("readDesktopOrigin reports the last create or adopt record for the desktop", () => {
	const dir = tmpDir("verify-desktop-origin-");
	const home = join(dir, "inst1");
	mkdirSync(join(home, "state"), { recursive: true });
	expect(readDesktopOrigin(home, desktop, container)).toBe("unknown");
	const line = (msg: string, name = desktop, cont = container) => JSON.stringify({ msg, desktop: name, container: cont });
	writeFileSync(join(home, "state", "goblin.log"), [
		line("desktop created"),
		line("desktop adopted on allocate", "other", "goblin-desk-other"),
		"not json",
		line("desktop adopted"),
		"",
	].join("\n"));
	expect(readDesktopOrigin(home, desktop, container)).toBe("adopted");
	writeFileSync(join(home, "state", "goblin.log"), `${line("desktop adopted on allocate")}\n${line("desktop recreated")}\n`);
	expect(readDesktopOrigin(home, desktop, container)).toBe("recreated");
	writeFileSync(join(home, "state", "goblin.log"), `${line("desktop adopted and started")}\n`);
	expect(readDesktopOrigin(home, desktop, container)).toBe("adopted");
});

function writeInstance(scratchRoot: string, instance: string, homeOverride?: string): string {
	const home = join(scratchRoot, instance);
	mkdirSync(join(home, "state"), { recursive: true });
	writeFileSync(join(home, "instance.json"), JSON.stringify({ name: instance, home: homeOverride ?? home }));
	writeFileSync(join(home, "goblin.json5"), JSON.stringify({ desktops: { image: verifyImage } }));
	return home;
}

test("resolveThrowawayHome reads only the named throwaway instance", () => {
	const dir = tmpDir("verify-desktop-ownership-");
	const scratchRoot = join(dir, "goblin-verify");
	const home = writeInstance(scratchRoot, "inst1");
	expect(resolveThrowawayHome("inst1", scratchRoot)).toEqual({ home, configImage: verifyImage });
	expect(() => resolveThrowawayHome("missing", scratchRoot)).toThrow(/no throwaway instance named missing/);
	writeInstance(scratchRoot, "inst2", join(dir, "goblin"));
	expect(() => resolveThrowawayHome("inst2", scratchRoot)).toThrow(/instead of/);
});

test("requireThrowawayDesktop inspects the container and refuses foreign labels", () => {
	const dir = tmpDir("verify-desktop-require-");
	const scratchRoot = join(dir, "goblin-verify");
	const home = writeInstance(scratchRoot, "inst1");
	const db = new Database(join(home, "state", "goblin.sqlite"));
	db.exec("CREATE TABLE desktops (name TEXT, container TEXT, image TEXT, boot_gen TEXT, created_at INTEGER)");
	db.query("INSERT INTO desktops VALUES (?, ?, ?, ?, ?)").run(desktop, container, verifyImage, baseRow.boot_gen, rowCreatedAt);
	db.close();

	const fakeBin = join(dir, "bin");
	mkdirSync(fakeBin, { recursive: true });
	const inspectJson = JSON.stringify([{
		Name: `/${container}`,
		Created: baseInspect.created,
		Config: { Image: verifyImage, Labels: { "goblin.desktop": "1", "goblin.desktop.name": "other" } },
		State: { Running: true, StartedAt: baseInspect.startedAt },
	}]);
	writeFileSync(join(fakeBin, "podman"), `#!/bin/sh\nprintf '%s' '${inspectJson}'\n`, { mode: 0o755 });
	chmodSync(join(fakeBin, "podman"), 0o755);

	const originalPath = process.env.PATH;
	process.env.PATH = `${fakeBin}:${originalPath ?? ""}`;
	try {
		expect(() => requireThrowawayDesktop("inst1", desktop, scratchRoot)).toThrow(/lacks the goblin desktop labels/);
		expect(() => requireThrowawayDesktop("missing", desktop, scratchRoot)).toThrow(/no throwaway instance named missing/);
	} finally {
		process.env.PATH = originalPath;
	}
});

test("requireThrowawayDesktop refuses a container the throwaway log shows as adopted", () => {
	const dir = tmpDir("verify-desktop-adopted-");
	const scratchRoot = join(dir, "goblin-verify");
	const home = writeInstance(scratchRoot, "inst1");
	const db = new Database(join(home, "state", "goblin.sqlite"));
	db.exec("CREATE TABLE desktops (name TEXT, container TEXT, image TEXT, boot_gen TEXT, created_at INTEGER)");
	db.query("INSERT INTO desktops VALUES (?, ?, ?, ?, ?)").run(desktop, container, verifyImage, baseRow.boot_gen, rowCreatedAt);
	db.close();
	writeFileSync(join(home, "state", "goblin.log"), `${JSON.stringify({ msg: "desktop adopted on allocate", desktop, container })}\n`);

	const fakeBin = join(dir, "bin");
	mkdirSync(fakeBin, { recursive: true });
	const inspectJson = JSON.stringify([{
		Name: `/${container}`,
		Created: baseInspect.created,
		Config: { Image: verifyImage, Labels: { "goblin.desktop": "1", "goblin.desktop.name": desktop } },
		State: { Running: true, StartedAt: baseInspect.startedAt },
	}]);
	writeFileSync(join(fakeBin, "podman"), `#!/bin/sh\nprintf '%s' '${inspectJson}'\n`, { mode: 0o755 });
	chmodSync(join(fakeBin, "podman"), 0o755);

	const originalPath = process.env.PATH;
	process.env.PATH = `${fakeBin}:${originalPath ?? ""}`;
	try {
		expect(() => requireThrowawayDesktop("inst1", desktop, scratchRoot)).toThrow(/adopted/);
	} finally {
		process.env.PATH = originalPath;
	}
});
