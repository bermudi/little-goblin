import { describe, expect, setSystemTime, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setLogStream } from "../log.ts";
import { tmpDir } from "../testkit.ts";
import { createCachedCatalog } from "./catalog-fetch.ts";

async function captureLogs(run: () => Promise<void>): Promise<Record<string, unknown>[]> {
	const stream = new PassThrough();
	let output = "";
	stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
	setLogStream(stream as unknown as NodeJS.WriteStream);
	try {
		await run();
	} finally {
		setLogStream(null);
		stream.end();
	}
	return output
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function makeCatalog(cachePath: string) {
	return createCachedCatalog<string>({
		name: "test catalog",
		url: "https://example.test/catalog",
		cachePath: () => cachePath,
		staleNote: "media will fall back to file paths",
		parseWire(wire) {
			if (typeof wire !== "string") throw new Error("bad wire");
			return wire;
		},
		parseDisk(disk) {
			if (typeof disk !== "string") throw new Error("bad disk");
			return disk;
		},
		toDisk: (catalog) => catalog,
	});
}

function failingFetch(): void {
	globalThis.fetch = (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
}

function fetchFailed(lines: Record<string, unknown>[]) {
	return lines.filter(
		(line) => typeof line.msg === "string" && line.msg.includes("fetch failed"),
	);
}

describe("createCachedCatalog fetch failure logging", () => {
	test("fetch fails with a disk copy: warns using the saved copy and returns it", async () => {
		const dir = tmpDir("goblin-catalog-");
		const prevFetch = globalThis.fetch;
		try {
			const cachePath = join(dir, "cache.json");
			writeFileSync(cachePath, JSON.stringify("disk-value"));
			const catalog = makeCatalog(cachePath);
			failingFetch();
			let result: string | null = "unset";
			const lines = await captureLogs(async () => {
				result = await catalog.ensure();
			});
			expect(result).toBe("disk-value");
			const warns = fetchFailed(lines);
			expect(warns).toHaveLength(1);
			expect(warns[0]?.msg).toBe("test catalog fetch failed — using the saved copy");
			expect(warns[0]?.source).toBe("disk");
			expect(warns[0]?.level).toBe("warn");
			expect(warns[0]?.error).toBe("offline");
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	test("a catalog response over the byte cap is refused and the saved copy is kept", async () => {
		const dir = tmpDir("goblin-catalog-");
		writeFileSync(join(dir, "cache.json"), JSON.stringify("saved"));
		const prevFetch = globalThis.fetch;
		try {
			const catalog = makeCatalog(join(dir, "cache.json"));
			const chunk = new Uint8Array(1024 * 1024).fill(97);
			let sent = 0;
			globalThis.fetch = (() =>
				Promise.resolve(
					new Response(
						new ReadableStream<Uint8Array>({
							pull(controller) {
								if (sent++ >= 64) return controller.close();
								controller.enqueue(chunk);
							},
						}),
					),
				)) as unknown as typeof fetch;
			let result: string | null = "unset";
			const lines = await captureLogs(async () => {
				result = await catalog.ensure();
			});
			expect(result).toBe("saved");
			expect(sent).toBeLessThan(40);
			expect(String(fetchFailed(lines)[0]?.error ?? JSON.stringify(lines))).toContain("response over");
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	test("fetch fails with no copy: warns the stale note and returns null", async () => {
		const dir = tmpDir("goblin-catalog-");
		const prevFetch = globalThis.fetch;
		try {
			const catalog = makeCatalog(join(dir, "cache.json"));
			failingFetch();
			let result: string | null = "unset";
			const lines = await captureLogs(async () => {
				result = await catalog.ensure();
			});
			expect(result).toBeNull();
			const warns = fetchFailed(lines);
			expect(warns).toHaveLength(1);
			expect(warns[0]?.msg).toBe(
				"test catalog fetch failed — media will fall back to file paths",
			);
			expect(warns[0]?.source).toBeUndefined();
		} finally {
			globalThis.fetch = prevFetch;
		}
	});

	test("fetch fails after an earlier success: warns using the saved copy from memory", async () => {
		const dir = tmpDir("goblin-catalog-");
		const prevFetch = globalThis.fetch;
		const realNow = Date.now;
		let now = realNow();
		Date.now = () => now;
		try {
			const catalog = makeCatalog(join(dir, "cache.json"));
			catalog.prime("memory-value");
			now += 25 * 60 * 60 * 1000;
			failingFetch();
			let result: string | null = "unset";
			const lines = await captureLogs(async () => {
				result = await catalog.ensure();
			});
			expect(result).toBe("memory-value");
			const warns = fetchFailed(lines);
			expect(warns).toHaveLength(1);
			expect(warns[0]?.msg).toBe("test catalog fetch failed — using the saved copy");
			expect(warns[0]?.source).toBe("memory");
			expect(warns[0]?.level).toBe("warn");
		} finally {
			Date.now = realNow;
			globalThis.fetch = prevFetch;
		}
	});
});

describe("when a catalog is fetched again", () => {
	const serving = (replies: (() => Response)[]) => {
		const prev = globalThis.fetch;
		let calls = 0;
		globalThis.fetch = (async () => {
			const reply = replies[Math.min(calls, replies.length - 1)]!;
			calls++;
			return reply();
		}) as unknown as typeof fetch;
		return { calls: () => calls, restore: () => void (globalThis.fetch = prev) };
	};
	const ok = (value: string) => () => new Response(JSON.stringify(value));

	test("a fresh copy is kept for a day, then fetched again", async () => {
		const catalog = makeCatalog(join(tmpDir("goblin-catalog-"), "cache.json"));
		const net = serving([ok("first"), ok("second")]);
		const start = new Date("2030-01-01T00:00:00Z");
		try {
			setSystemTime(start);
			expect(await catalog.ensure()).toBe("first");
			setSystemTime(new Date(start.getTime() + 23 * 60 * 60 * 1000));
			expect(await catalog.ensure()).toBe("first");
			expect(net.calls()).toBe(1);
			setSystemTime(new Date(start.getTime() + 25 * 60 * 60 * 1000));
			expect(await catalog.ensure()).toBe("second");
		} finally {
			setSystemTime();
			net.restore();
		}
	});

	test("an error reply is not taken for the catalog", async () => {
		const catalog = makeCatalog(join(tmpDir("goblin-catalog-"), "cache.json"));
		const net = serving([() => new Response('"an error page"', { status: 500 })]);
		try {
			expect(await catalog.ensure()).toBeNull();
		} finally {
			net.restore();
		}
	});

	test("a copy that can not be saved is still used", async () => {
		const dir = tmpDir("goblin-catalog-");
		writeFileSync(join(dir, "blocked"), "a file, not a folder");
		const catalog = makeCatalog(join(dir, "blocked", "cache.json"));
		const net = serving([ok("fetched")]);
		try {
			expect(await catalog.ensure()).toBe("fetched");
		} finally {
			net.restore();
		}
	});
});
