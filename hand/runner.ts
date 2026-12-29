import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HAND_MAX_OUTPUT_BYTES } from "../src/hand-protocol.ts";
import type { HandTruncated } from "../src/hand-protocol.ts";
import { buildRunCommand } from "./command.ts";

const KILL_GRACE_MS = 1000;
const DRAIN_IDLE_MS = 250;
const DRAIN_MAX_MS = 5000;

export interface RunOutcome {
	exitCode: number | null;
	output: string;
	timedOut: boolean;
	truncated: HandTruncated;
}

export interface CommandHandle {
	cancel(): Promise<void>;
	promise: Promise<RunOutcome | { error: string }>;
}

interface CancellableReader {
	cancel(reason?: unknown): Promise<void>;
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function killTree(
	proc: Bun.ReadableSubprocess,
	platform: NodeJS.Platform,
	signal: "SIGTERM" | "SIGKILL",
): void {
	if (platform === "win32") {
		try {
			spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch (err) {
			void err;
		}
		try {
			proc.kill();
		} catch (err) {
			void err;
		}
		return;
	}
	try {
		process.kill(-proc.pid, signal);
		return;
	} catch (err) {
		void err;
	}
	try {
		proc.kill(signal);
	} catch (err) {
		void err;
	}
}

export function startRunCommand(
	command: string,
	timeoutMs: number,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): CommandHandle {
	const scriptPath = platform === "win32"
		? join(tmpdir(), `goblin-hand-${randomBytes(8).toString("hex")}.ps1`)
		: "";
	const spec = buildRunCommand(command, platform, scriptPath);
	const removeScript = (): void => {
		if (scriptPath === "") return;
		try {
			unlinkSync(scriptPath);
		} catch (err) {
			void err;
		}
	};
	let proc: Bun.ReadableSubprocess;
	try {
		if (spec.script !== null) writeFileSync(scriptPath, spec.script, "utf8");
		proc = Bun.spawn(spec.argv, {
			cwd: home,
			env: process.env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			detached: platform !== "win32",
			windowsHide: true,
		});
	} catch (err) {
		removeScript();
		return {
			cancel: () => Promise.resolve(),
			promise: Promise.resolve({ error: errorMessage(err) }),
		};
	}

	let exited = false;
	let timedOut = false;
	let cancelled = false;
	let capHit = false;
	let truncated: HandTruncated = null;
	let killPromise: Promise<void> | null = null;
	let drainReset: (() => void) | null = null;
	let total = 0;
	const chunks: Uint8Array[] = [];
	const readers = new Set<CancellableReader>();

	const exitPromise: Promise<number | null> = proc.exited.then((code) => {
		exited = true;
		return code;
	});

	const beginKill = (): Promise<void> => {
		if (killPromise !== null) return killPromise;
		killTree(proc, platform, "SIGTERM");
		killPromise = (async () => {
			await wait(KILL_GRACE_MS);
			if (platform !== "win32" || !exited) {
				killTree(proc, platform, "SIGKILL");
			}
		})();
		return killPromise;
	};

	const append = (bytes: Uint8Array): void => {
		if (bytes.byteLength === 0) return;
		if (total >= HAND_MAX_OUTPUT_BYTES) {
			if (!capHit) {
				truncated = "cap";
				capHit = true;
				void beginKill();
			}
			return;
		}
		const room = HAND_MAX_OUTPUT_BYTES - total;
		if (bytes.byteLength > room) {
			chunks.push(bytes.subarray(0, room));
			total = HAND_MAX_OUTPUT_BYTES;
			truncated = "cap";
			capHit = true;
			void beginKill();
			return;
		}
		chunks.push(bytes);
		total += bytes.byteLength;
		if (drainReset !== null) drainReset();
	};

	const timeoutTimer = setTimeout(() => {
		if (exited || cancelled) return;
		timedOut = true;
		void beginKill();
	}, timeoutMs);

	const readStream = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
		const reader = stream.getReader();
		readers.add(reader);
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value !== undefined) append(value);
			}
		} catch (err) {
			void err;
		} finally {
			readers.delete(reader);
			try {
				reader.releaseLock();
			} catch (err) {
				void err;
			}
		}
	};

	const running = Promise.all([readStream(proc.stdout), readStream(proc.stderr)]);

	const drainStreams = (): Promise<"done" | "cut"> => {
		return new Promise((resolve) => {
			let settled = false;
			let idleTimer: ReturnType<typeof setTimeout> | null = null;
			let maxTimer: ReturnType<typeof setTimeout> | null = null;
			const finish = (cut: boolean): void => {
				if (settled) return;
				settled = true;
				if (idleTimer !== null) clearTimeout(idleTimer);
				if (maxTimer !== null) clearTimeout(maxTimer);
				drainReset = null;
				resolve(cut ? "cut" : "done");
			};
			const armIdle = (): void => {
				if (settled) return;
				if (idleTimer !== null) clearTimeout(idleTimer);
				idleTimer = setTimeout(() => finish(true), DRAIN_IDLE_MS);
			};
			drainReset = armIdle;
			void running.then(
				() => finish(false),
				() => finish(false),
			);
			maxTimer = setTimeout(() => finish(true), DRAIN_MAX_MS);
			armIdle();
		});
	};

	const promise = (async (): Promise<RunOutcome | { error: string }> => {
		const exitCode = await exitPromise;
		clearTimeout(timeoutTimer);
		if (killPromise !== null) await killPromise;
		const drain = await drainStreams();
		if (drain === "cut") {
			if (truncated === null) truncated = "pipe-held";
			for (const reader of readers) {
				void reader.cancel().catch((err: unknown) => {
					void err;
				});
			}
			await running;
		}
		if (killPromise !== null) await killPromise;
		removeScript();
		return {
			exitCode: timedOut || cancelled || capHit ? null : exitCode,
			output: Buffer.concat(chunks, total).toString("utf8"),
			timedOut,
			truncated,
		};
	})();

	return {
		cancel: () => {
			if (cancelled) return killPromise ?? Promise.resolve();
			cancelled = true;
			return beginKill();
		},
		promise,
	};
}
