import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
	HAND_SCREEN_PNG_BASE64_MAX,
	parseKeyCombination,
	sanitizeScreenReason,
} from "../src/hand-screens.ts";
import {
	HAND_SCREEN_DIMENSION_MAX,
	HAND_SCREEN_MONITORS_MAX,
} from "../src/hand-protocol.ts";
import type { HandClientFrame, HandServerFrame } from "../src/hand-protocol.ts";
import { SCREEN_HELPER_SCRIPT } from "./screen-helper.ts";

const helperMonitorSchema = z
	.object({
		index: z.number().int().min(0).max(HAND_SCREEN_MONITORS_MAX - 1),
		left: z.number().int().min(-100_000).max(100_000),
		top: z.number().int().min(-100_000).max(100_000),
		width: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
		height: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
		primary: z.boolean(),
	})
	.strict();

const helperCaptureFields = {
	png: z
		.string()
		.min(4)
		.max(HAND_SCREEN_PNG_BASE64_MAX)
		.regex(/^[A-Za-z0-9+/]+={0,2}$/)
		.refine((value) => value.length % 4 === 0),
	size: z
		.object({
			width: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
			height: z.number().int().min(1).max(HAND_SCREEN_DIMENSION_MAX),
		})
		.strict(),
	monitors: z.array(helperMonitorSchema).min(1).max(HAND_SCREEN_MONITORS_MAX),
	scale: z.number().positive().max(10),
};

const helperEventSchema = z.discriminatedUnion("type", [
	z
		.object({
			type: z.literal("state"),
			state: z.enum(["asking", "active", "paused", "ended"]),
			cause: z.string().min(1).max(200).optional(),
		})
		.strict(),
	z.object({ type: z.literal("look_result"), id: z.string().min(1).max(128), ...helperCaptureFields }).strict(),
	z.object({ type: z.literal("act_result"), id: z.string().min(1).max(128), ...helperCaptureFields }).strict(),
	z
		.object({
			type: z.literal("error"),
			id: z.string().min(1).max(128).optional(),
			message: z.string().min(1).max(4000),
		})
		.strict(),
]);

type HelperEvent = z.infer<typeof helperEventSchema>;

interface ScreenSessionState {
	sessionId: string;
	state: "asking" | "active" | "paused" | "ended";
	pending: { helperId: string; kind: "look" | "act" } | null;
}

export interface HandScreenOptions {
	supported: boolean;
	name: string;
	platform?: NodeJS.Platform | undefined;
	helperSource?: string | undefined;
	helperCommand?: ((scriptPath: string) => string[]) | undefined;
	env?: NodeJS.ProcessEnv | undefined;
	send: (frame: HandClientFrame) => void;
}

export interface HandScreenController {
	handle(frame: HandServerFrame): void;
	close(): void;
}

export function createHandScreen(options: HandScreenOptions): HandScreenController {
	const platform = options.platform ?? process.platform;
	const source = options.helperSource ?? SCREEN_HELPER_SCRIPT;
	let session: ScreenSessionState | null = null;
	let proc: Bun.Subprocess | null = null;
	let scriptPath: string | null = null;
	let closed = false;
	let helperSeq = 0;
	const unsupported = "screen control is not available on this computer";

	const sendState = (sessionId: string, state: "asking" | "active" | "paused" | "ended", cause?: string): void => {
		options.send({
			type: "screen_state",
			sessionId,
			state,
			...(cause === undefined ? {} : { cause }),
		});
	};

	const sendError = (sessionId: string, message: string): void => {
		options.send({ type: "error", id: sessionId, message });
	};

	const writeHelper = (message: Record<string, unknown>): boolean => {
		const child = proc;
		if (child === null) return false;
		const stdin = child.stdin;
		if (stdin === undefined || typeof stdin !== "object" || !("write" in stdin)) {
			return false;
		}
		try {
			void Promise.resolve(stdin.write(`${JSON.stringify(message)}\n`)).catch((err: unknown) => {
				void err;
			});
			try {
				void Promise.resolve(stdin.flush()).catch((err: unknown) => {
					void err;
				});
			} catch (err) {
				void err;
			}
			return true;
		} catch (err) {
			void err;
			return false;
		}
	};

	const cleanupHelper = (): void => {
		const child = proc;
		proc = null;
		if (child !== null) {
			try {
				child.kill();
			} catch (err) {
				void err;
			}
		}
		if (scriptPath !== null) {
			const path = scriptPath;
			scriptPath = null;
			try {
				unlinkSync(path);
			} catch (err) {
				void err;
			}
		}
	};

	const finishSession = (current: ScreenSessionState, cause: string): void => {
		if (current.state !== "ended") {
			current.state = "ended";
			current.pending = null;
			sendState(current.sessionId, "ended", cause);
		}
		cleanupHelper();
	};

	const handleHelperEvent = (event: HelperEvent): void => {
		const current = session;
		if (current === null) return;
		if (event.type === "state") {
			if (current.state === "ended") return;
			if (event.state === "asking") {
				sendState(current.sessionId, "asking");
				return;
			}
			if (event.state === "active") {
				current.state = "active";
				sendState(current.sessionId, "active");
				return;
			}
			if (event.state === "paused") {
				if (current.state !== "active" && current.state !== "paused") return;
				current.state = "paused";
				if (current.pending !== null) {
					current.pending = null;
					sendError(current.sessionId, "screen session is paused");
				}
				sendState(current.sessionId, "paused");
				return;
			}
			finishSession(current, event.cause ?? "ended");
			return;
		}
		if (event.type === "error") {
			if (event.id !== undefined) {
				if (current.pending !== null && current.pending.helperId === event.id) {
					current.pending = null;
					sendError(current.sessionId, event.message);
				}
				return;
			}
			if (current.state === "asking" || current.state === "active" || current.state === "paused") {
				finishSession(current, event.message);
			}
			return;
		}
		if (current.pending === null || current.pending.helperId !== event.id) return;
		const kind = current.pending.kind;
		current.pending = null;
		if (kind === "look") {
			options.send({
				type: "screen_look_result",
				sessionId: current.sessionId,
				png: event.png,
				size: event.size,
				monitors: event.monitors,
				scale: event.scale,
			});
		} else {
			options.send({
				type: "screen_act_result",
				sessionId: current.sessionId,
				png: event.png,
				size: event.size,
				monitors: event.monitors,
				scale: event.scale,
			});
		}
	};

	const startHelper = (current: ScreenSessionState, reason: string): boolean => {
		if (!options.supported || (options.helperCommand === undefined && platform !== "win32")) {
			finishSession(current, unsupported);
			return false;
		}
		let stderrText = "";
		try {
			const path = join(tmpdir(), `goblin-screen-${process.pid}-${randomUUID()}.ps1`);
			writeFileSync(path, `\uFEFF${source}`, "utf8");
			scriptPath = path;
			const argv =
				options.helperCommand !== undefined
					? options.helperCommand(path)
					: [
							"powershell.exe",
							"-NoProfile",
							"-STA",
							"-ExecutionPolicy",
							"Bypass",
							"-File",
							path,
						];
			const child = Bun.spawn(argv, {
				env: { ...process.env, ...(options.env ?? {}) },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			});
			proc = child;
			const childForRead = child;
			void (async () => {
				const decoder = new TextDecoder();
				const reader = childForRead.stdout.getReader();
				let buffer = "";
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					for (;;) {
						const nl = buffer.indexOf("\n");
						if (nl < 0) break;
						const line = buffer.slice(0, nl).replace(/\r$/, "");
						buffer = buffer.slice(nl + 1);
						if (line.trim() === "") continue;
						let raw: unknown;
						try {
							raw = JSON.parse(line);
						} catch (err) {
							void err;
							if (session !== null && proc === childForRead) {
								finishSession(session, "the screen helper sent invalid output");
							}
							return;
						}
						const parsed = helperEventSchema.safeParse(raw);
						if (!parsed.success) {
							if (session !== null && proc === childForRead) {
								finishSession(session, "the screen helper sent invalid output");
							}
							return;
						}
						handleHelperEvent(parsed.data);
					}
				}
			})().catch((err: unknown) => {
				void err;
			});
			void (async () => {
				try {
					const text = await new Response(childForRead.stderr).text();
					stderrText = text.slice(0, 4000);
				} catch (err) {
					void err;
				}
			})();
			void childForRead.exited.then((code) => {
				if (proc !== childForRead) return;
				if (session !== null && session.state !== "ended") {
					const detail = stderrText.trim();
					finishSession(
						session,
						detail === "" ? "the screen helper stopped" : `screen helper failed: ${detail}`,
					);
				}
			});
			if (!writeHelper({ type: "ask", name: options.name, reason })) {
				finishSession(current, "could not start the screen helper");
				return false;
			}
			return true;
		} catch (err) {
			cleanupHelper();
			const message = err instanceof Error ? err.message : String(err);
			finishSession(current, `screen helper failed: ${message}`);
			return false;
		}
	};

	const handle = (frame: HandServerFrame): void => {
		if (closed) return;
		if (frame.type === "screen_start") {
			if (session !== null && session.state !== "ended") {
				cleanupHelper();
				finishSession(session, "replaced");
			}
			const current: ScreenSessionState = {
				sessionId: frame.sessionId,
				state: "asking",
				pending: null,
			};
			session = current;
			startHelper(current, sanitizeScreenReason(frame.reason));
			return;
		}
		const current = session;
		if (current === null) {
			if (frame.type === "screen_look" || frame.type === "screen_act") {
				sendError(frame.sessionId, "screen session is not active");
			}
			return;
		}
		if (frame.type === "screen_decide") {
			if (frame.sessionId !== current.sessionId) return;
			if (frame.action === "continue") {
				if (current.state !== "paused") return;
				current.state = "active";
				writeHelper({ type: "decide", action: "continue" });
				return;
			}
			if (current.state !== "asking") return;
			if (frame.action === "deny") {
				current.state = "ended";
				writeHelper({ type: "decide", action: "deny" });
				sendState(current.sessionId, "ended", "denied");
				cleanupHelper();
				return;
			}
			current.state = "active";
			writeHelper({ type: "decide", action: "allow" });
			return;
		}
		if (frame.type === "screen_stop") {
			if (frame.sessionId !== current.sessionId) return;
			current.state = "ended";
			current.pending = null;
			sendState(current.sessionId, "ended", "stopped");
			cleanupHelper();
			return;
		}
		if (frame.type === "screen_look") {
			if (frame.sessionId !== current.sessionId) {
				sendError(frame.sessionId, "screen session is not active");
				return;
			}
			if (current.state === "paused") {
				sendError(current.sessionId, "screen session is paused");
				return;
			}
			if (current.state !== "active") {
				sendError(current.sessionId, "screen session is not active");
				return;
			}
			if (current.pending !== null || proc === null) {
				sendError(current.sessionId, "screen operation already in progress");
				return;
			}
			const helperId = `op-${++helperSeq}`;
			current.pending = { helperId, kind: "look" };
			const sent = writeHelper({
				type: "look",
				id: helperId,
				...(frame.monitor === undefined ? {} : { monitor: frame.monitor }),
			});
			if (!sent) {
				current.pending = null;
				sendError(current.sessionId, "could not reach the screen helper");
			}
			return;
		}
		if (frame.type === "screen_act") {
			if (frame.sessionId !== current.sessionId) {
				sendError(frame.sessionId, "screen session is not active");
				return;
			}
			if (current.state === "paused") {
				sendError(current.sessionId, "screen session is paused");
				return;
			}
			if (current.state !== "active") {
				sendError(current.sessionId, "screen session is not active");
				return;
			}
			if (current.pending !== null || proc === null) {
				sendError(current.sessionId, "screen operation already in progress");
				return;
			}
			let act: Record<string, unknown> = { ...frame.act };
			if (frame.act.action === "key") {
				const parsed = parseKeyCombination(frame.act.keys);
				if (!parsed.ok) {
					sendError(current.sessionId, "invalid key combination");
					return;
				}
				act = { action: "key", keys: parsed.sequence };
			}
			const helperId = `op-${++helperSeq}`;
			current.pending = { helperId, kind: "act" };
			const sent = writeHelper({ type: "act", id: helperId, act });
			if (!sent) {
				current.pending = null;
				sendError(current.sessionId, "could not reach the screen helper");
			}
			return;
		}
	};

	return {
		handle,
		close() {
			if (closed) return;
			closed = true;
			if (session !== null) {
				session.state = "ended";
				session.pending = null;
			}
			cleanupHelper();
		},
	};
}
