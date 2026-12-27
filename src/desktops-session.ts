import { randomUUID } from "node:crypto";
import type { BoundaryKind } from "./boundary-error.ts";
import { DESKTOP_USER, EXEC_OPTS, SESSION_ENV, SESSION_SOCKET } from "./desktops-cua.ts";
import type { DesktopAction } from "./desktops-cua.ts";
import type { DesktopRow, DesktopStore } from "./desktops-store.ts";
import { isObject } from "./narrow.ts";
import type { Podman } from "./podman.ts";
import { after } from "./timing.ts";

export const NO_OBSERVATION = {
	lastObsId: null,
	lastObsUsed: false,
	lastObsHash: null,
	lastActSig: null,
	lastActFrameHash: null,
} as const satisfies Partial<DesktopRow>;

export function clearObservation(row: DesktopRow): void {
	Object.assign(row, NO_OBSERVATION);
}

export function retireObservation(row: DesktopRow): void {
	row.lastObsUsed = true;
}

function stableJson(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
	if (isObject(v)) {
		const o = v;
		return `{${Object.keys(o)
			.sort()
			.map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(v);
}

function sha256Hex(data: Uint8Array | string): string {
	return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export interface GuestSessionCtx {
	podman: Podman;
	store: DesktopStore;
	driverTimeoutMs: number | undefined;
	DesktopError: new (message: string, options?: ErrorOptions, kind?: BoundaryKind) => Error;
}

export interface GuestSession {
	cuaCall(container: string, tool: string, args: Record<string, unknown>, name: string): Promise<unknown>;
	mintFrame(row: DesktopRow, png: Uint8Array, uuid: string): string;
	mintState(row: DesktopRow, state: unknown): string;
	bindProblem(row: DesktopRow, obsId: string, action: DesktopAction): string | null;
	consume(row: DesktopRow, action: DesktopAction, now: number): void;
	forgetAction(name: string): void;
}

export function makeGuestSession(ctx: GuestSessionCtx): GuestSession {
	const { podman, store, DesktopError } = ctx;

	function mint(row: DesktopRow, hash: string, uuid: string, now = Date.now()): string {
		row.shotSeq += 1;
		row.lastObsId = `${row.name}:${row.shotSeq}:${uuid}`;
		row.lastObsUsed = false;
		row.lastObsHash = hash;
		row.lastUsedAt = now;
		store.put(row);
		return row.lastObsId;
	}

	return {
		async cuaCall(container, tool, args, name) {
			const payload = { ...args, session: name };
			const stream = podman.execStream(
				container,
				["cua-driver", "call", tool, "--socket", SESSION_SOCKET],
				{ ...EXEC_OPTS, user: DESKTOP_USER, env: SESSION_ENV, workdir: "/run/desk" },
			);
			if (!stream.write(new TextEncoder().encode(JSON.stringify(payload)))) {
				stream.kill();
				throw new DesktopError(`cua-driver ${tool} stdin closed on desktop ${name}`);
			}
			stream.endInput();
			const chunks: Uint8Array[] = [];
			const timeout = after(ctx.driverTimeoutMs ?? EXEC_OPTS.timeoutMs, "desktop driver stdin exec", () => stream.kill());
			try {
				for await (const chunk of stream.stdout) chunks.push(chunk);
				const exit = await stream.exited;
				if (exit.exitCode === null) {
					throw new DesktopError(
						`cua-driver ${tool} timed out on desktop ${name}`,
						undefined,
						"transient",
					);
				}
				const output = new TextDecoder().decode(Buffer.concat(chunks));
				if (exit.exitCode !== 0) {
					const diag = (exit.stderr.trim() || output.trim()).slice(0, 300);
					throw new DesktopError(
						`cua-driver ${tool} failed on desktop ${name} (exit ${exit.exitCode}): ${diag}`,
						undefined,
						"fatal",
					);
				}
				try {
					const parsed: unknown = JSON.parse(output);
					return parsed;
				} catch {
					throw new DesktopError(
						`cua-driver ${tool} returned unparseable output on desktop ${name}: ${output.slice(0, 300)}`,
					);
				}
			} finally {
				timeout.cancel();
			}
		},

		mintFrame: (row, png, uuid) => mint(row, sha256Hex(png), uuid),

		mintState(row, state) {
			const shot = isObject(state) ? state["screenshot"] : undefined;
			return mint(row, sha256Hex(typeof shot === "string" ? shot : stableJson(state)), randomUUID());
		},

		bindProblem(row, obsId, action) {
			if (obsId !== row.lastObsId || row.lastObsUsed) {
				return `observation ${obsId} is stale on desktop ${row.name} — take a fresh screenshot first`;
			}
			if (stableJson(action) === row.lastActSig && row.lastObsHash === row.lastActFrameHash) {
				return `identical action against an unchanged screen on ${row.name} — it already ran here and the screen did not change; try a different action`;
			}
			return null;
		},

		consume(row, action, now) {
			retireObservation(row);
			row.lastActSig = stableJson(action);
			row.lastActFrameHash = row.lastObsHash;
			row.lastUsedAt = now;
			store.put(row);
		},

		forgetAction(name) {
			const current = store.get(name);
			if (current !== null) store.put({ ...current, lastActSig: null, lastActFrameHash: null });
		},
	};
}
