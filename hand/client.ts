import {
	HAND_PROTOCOL_VERSION,
	handServerFrameSchema,
} from "../src/hand-protocol.ts";
import type {
	HandClientFrame,
	HandServerFrame,
} from "../src/hand-protocol.ts";
import { startRunCommand } from "./runner.ts";
import { createHandScreen } from "./screen.ts";
import { HandTransfers } from "./transfer.ts";

export function isUnauthorizedMessage(message: string): boolean {
	return /status code:\s*401\b/i.test(message);
}

export interface HandClientOptions {
	url: URL;
	key: string;
	home: string;
	os: string;
	user: string;
	hostname: string;
	name?: string | undefined;
	screen?: boolean | undefined;
	silentMs?: number | undefined;
	log: (line: string) => void;
}

export interface HandClient {
	stop(): Promise<void>;
	readonly done: Promise<number>;
}

interface ActiveRun {
	cancel: () => Promise<void>;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function sendClient(socket: WebSocket, frame: HandClientFrame): boolean {
	if (socket.readyState !== WebSocket.OPEN) return false;
	try {
		socket.send(JSON.stringify(frame));
		return true;
	} catch (err) {
		void err;
		return false;
	}
}

export function startHandClient(options: HandClientOptions): HandClient {
	const silentMs = options.silentMs ?? 90_000;
	const active = new Map<string, ActiveRun>();
	const transfers = new HandTransfers((kind, id, startedAt) => {
		options.log(`call id=${id} kind=${kind} ms=${Math.max(0, Date.now() - startedAt)} exit=-`);
	}, options.home);
	const makeScreen = () =>
		createHandScreen({
			supported: options.screen === true,
			name: options.name ?? options.hostname,
			log: options.log,
			send: (frame) => {
				const target = socket;
				if (target !== null) sendClient(target, frame);
			},
		});
	let screen = makeScreen();
	let socket: WebSocket | null = null;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let silenceTimer: ReturnType<typeof setInterval> | null = null;
	let failures = 0;
	let lastServerFrameAt = 0;
	let authFailed = false;
	let finished = false;
	let doneResolved = false;
	let resolveDone: (code: number) => void = () => {};
	const done = new Promise<number>((resolve) => {
		resolveDone = resolve;
	});
	const resolveFinal = (code: number): void => {
		if (doneResolved) return;
		doneResolved = true;
		resolveDone(code);
	};

	const stopSilence = (): void => {
		if (silenceTimer !== null) {
			clearInterval(silenceTimer);
			silenceTimer = null;
		}
	};

	const clearTimers = (): void => {
		if (reconnectTimer !== null) {
			clearTimeout(reconnectTimer);
			reconnectTimer = null;
		}
		stopSilence();
	};

	const cancelActive = (): Promise<void>[] => {
		const cancels: Promise<void>[] = [];
		for (const entry of active.values()) cancels.push(entry.cancel());
		transfers.closeAll();
		return cancels;
	};

	const finish = async (code: number): Promise<void> => {
		if (finished) {
			await done;
			return;
		}
		finished = true;
		clearTimers();
		screen.close();
		const cancels = cancelActive();
		const current = socket;
		socket = null;
		if (current !== null) {
			try {
				current.close();
			} catch (err) {
				void err;
			}
		}
		await Promise.allSettled(cancels);
		resolveFinal(code);
	};

	const sendReply = (target: WebSocket, frame: HandClientFrame): void => {
		sendClient(target, frame);
	};

	const scheduleReconnect = (): void => {
		if (finished || reconnectTimer !== null) return;
		failures += 1;
		const baseDelay = Math.min(60_000, 1000 * 2 ** Math.min(failures - 1, 10));
		const delay = Math.min(60_000, baseDelay + Math.random() * baseDelay * 0.5);
		options.log(`reconnect in ${Math.round(delay)} ms`);
		reconnectTimer = setTimeout(() => {
			reconnectTimer = null;
			connect();
		}, delay);
	};

	const startSilenceWatch = (target: WebSocket): void => {
		stopSilence();
		lastServerFrameAt = Date.now();
		const checkMs = Math.max(10, Math.min(1000, Math.floor(silentMs / 4)));
		silenceTimer = setInterval(() => {
			if (socket !== target || target.readyState !== WebSocket.OPEN) return;
			if (Date.now() - lastServerFrameAt < silentMs) return;
			options.log("server silent — reconnecting");
			stopSilence();
			try {
				target.terminate();
			} catch (err) {
				void err;
			}
		}, checkMs);
	};

	const handleFrame = (target: WebSocket, frame: HandServerFrame): void => {
		switch (frame.type) {
			case "ping":
				sendReply(target, { type: "pong" });
				return;
			case "screen_start":
			case "screen_decide":
			case "screen_stop":
			case "screen_look":
			case "screen_act":
				screen.handle(frame);
				return;
			case "run": {
				const startedAt = Date.now();
				const handle = startRunCommand(
					frame.command,
					frame.timeoutMs,
					process.platform,
					options.home,
				);
				active.set(frame.id, { cancel: () => handle.cancel() });
				void handle.promise.then((outcome) => {
					active.delete(frame.id);
					const ms = Math.max(0, Date.now() - startedAt);
					if ("error" in outcome) {
						sendReply(target, { type: "error", id: frame.id, message: outcome.error });
						options.log(`call id=${frame.id} kind=run ms=${ms} exit=-`);
						return;
					}
					sendReply(target, {
						type: "result",
						id: frame.id,
						exitCode: outcome.exitCode,
						output: outcome.output,
						timedOut: outcome.timedOut,
						truncated: outcome.truncated,
					});
					options.log(
						`call id=${frame.id} kind=run ms=${ms} exit=${outcome.exitCode === null ? "-" : String(outcome.exitCode)}`,
					);
				});
				return;
			}
			case "cancel": {
				const run = active.get(frame.id);
				if (run !== undefined) void run.cancel();
				transfers.cancel(frame.id, (reply) => sendReply(target, reply));
				return;
			}
			case "put":
				transfers.putStart(frame, (reply) => sendReply(target, reply));
				return;
			case "put_chunk":
				transfers.putChunk(frame, (reply) => sendReply(target, reply));
				return;
			case "put_end":
				transfers.putEnd(frame, (reply) => sendReply(target, reply));
				return;
			case "get":
				transfers.getStart(frame, (reply) => sendReply(target, reply));
				return;
			case "get_ack":
				transfers.getAck(frame, (reply) => sendReply(target, reply));
				return;
		}
	};

	const connect = (): void => {
		if (finished) return;
		let next: WebSocket;
		try {
			next = new WebSocket(options.url.toString(), {
				headers: { Authorization: `Bearer ${options.key}` },
			});
		} catch (err) {
			options.log(`connect failed: ${errorMessage(err)}`);
			scheduleReconnect();
			return;
		}
		socket = next;
		let closed = false;
		let rejected = false;
		let receivedServerFrame = false;
		next.addEventListener("open", () => {
			if (finished || socket !== next) {
				try {
					next.close();
				} catch (err) {
					void err;
				}
				return;
			}
			rejected = false;
			options.log(`connect ${options.url.origin}${options.url.pathname}`);
			screen.close();
			screen = makeScreen();
			sendClient(next, {
				type: "hello",
				protocol: HAND_PROTOCOL_VERSION,
				os: options.os,
				user: options.user,
				hostname: options.hostname,
				home: options.home,
				...(options.screen === true ? { screen: true } : {}),
			});
			startSilenceWatch(next);
		});
		next.addEventListener("message", (event) => {
			if (socket !== next || finished) return;
			const data: unknown = event.data;
			if (typeof data !== "string") {
				options.log("invalid frame from server");
				try {
					next.close();
				} catch (err) {
					void err;
				}
				return;
			}
			let json: unknown;
			try {
				json = JSON.parse(data);
			} catch (err) {
				void err;
				options.log("invalid frame from server");
				try {
					next.close();
				} catch (closeErr) {
					void closeErr;
				}
				return;
			}
			const parsed = handServerFrameSchema.safeParse(json);
			if (!parsed.success) {
				options.log("invalid frame from server");
				try {
					next.close();
				} catch (err) {
					void err;
				}
				return;
			}
			lastServerFrameAt = Date.now();
			if (!receivedServerFrame) {
				receivedServerFrame = true;
				failures = 0;
			}
			handleFrame(next, parsed.data);
		});
		next.addEventListener("error", (event) => {
			if (socket !== next || finished) return;
			if (isUnauthorizedMessage(event.message)) {
				rejected = true;
				authFailed = true;
				options.log(
					"authentication failed (401): this hand's key is invalid or was revoked — run goblin-hand pair <url> <code> [--name <name>] again",
				);
			}
		});
		next.addEventListener("close", (event) => {
			if (closed) return;
			closed = true;
			if (socket === next) socket = null;
			stopSilence();
			if (finished) return;
			options.log(`disconnect code=${event.code}`);
			screen.close();
			for (const entry of active.values()) void entry.cancel();
			transfers.closeAll();
			if (event.code === 4002) {
				options.log("another copy of this hand took over; exiting");
				void finish(1);
				return;
			}
			if (rejected || authFailed) {
				void finish(1);
				return;
			}
			scheduleReconnect();
		});
	};

	connect();

	return {
		stop: async () => {
			await finish(0);
		},
		done,
	};
}
