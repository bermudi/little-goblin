import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { desktopsConfigSchema, type DesktopsConfig } from "./config-schema.ts";
import { makePodman, type PodmanExecOpts, type PodmanStream } from "./podman.ts";
import type { BoundedProc, BoundedProcBytes } from "./proc.ts";
import {
	DesktopError,
	DesktopLeaseError,
	containerNameForDesktop,
	makeDesktops,
	type Desktops,
} from "./desktops.ts";
import { openDesktops, type DesktopRow, type LeaseHolder } from "./desktops-store.ts";
import { CUA_TOOLS, type CuaTool } from "./desktops-cua.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { localTime } from "./local-time.ts";
import { BrowserChannel, launchBrowserTarget, type BrowserTransport } from "./browser-channel.ts";
import { z } from "zod";

const NETWORK = "test-desknet";
const IMAGE = "localhost/goblin-desktop:test";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const RUN_A: LeaseHolder = { kind: "run", id: "a" };
const RUN_B: LeaseHolder = { kind: "run", id: "b" };

function browserTransport(url?: string): BrowserTransport & { sent: Array<{ id: number; method: string; params: Record<string, unknown> }> } {
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
	const sent: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
	return {
		sent,
		stdout: new ReadableStream<Uint8Array>({ start(value) { controller = value; } }),
		write(data) {
			const request = z.object({
				id: z.number(),
				method: z.string(),
				params: z.record(z.string(), z.unknown()),
			}).parse(JSON.parse(new TextDecoder().decode(data).replace(/\0$/, "")));
			sent.push(request);
			const emit = (message: unknown): void => controller?.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\0`));
			if (request.method === "Page.getFrameTree") {
				emit({ id: request.id, result: { frameTree: { frame: { id: "frame-1", loaderId: "loader-1", url: "about:blank" } } } });
			} else if (request.method === "Target.createTarget") {
				emit({ id: request.id, result: { targetId: "target-1" } });
				emit({
					method: "Target.attachedToTarget",
					params: { sessionId: "page-1", targetInfo: { type: "page", targetId: "target-1", url: "about:blank" }, waitingForDebugger: true },
				});
			} else if (request.method === "Fetch.continueRequest") {
				emit({ id: request.id, result: {} });
				emit({ method: "Page.loadEventFired", sessionId: "page-1", params: { timestamp: 1 } });
			} else if (request.method === "Page.navigate" && url !== undefined && request.params["url"] === url) {
				emit({ id: request.id, result: { frameId: "frame-1" } });
				emit({
					method: "Fetch.requestPaused",
					sessionId: "page-1",
					params: {
						requestId: "doc-1",
						request: { url, method: "GET" },
						resourceType: "Document",
						frameId: "frame-1",
					},
				});
			} else {
				emit({ id: request.id, result: {} });
			}
			return true;
		},
		close() { controller?.close(); },
		exited: new Promise(() => {}),
	};
}

interface FakeContainer {
	image: string;
	running: boolean;
	networks: Set<string>;
	labels: Record<string, string>;
	/** podman State.StartedAt — a restart moves it while Running
	 *  stays true. */
	startedAt: string;
}

function tmpdb(): string {
	return join(mkdtempSync(join(tmpdir(), "goblin-desk-")), "goblin.sqlite");
}

// Reaps are detached — poll for the effect instead of assuming it
// landed.
async function waitFor(what: string, pred: () => boolean, ms = 2000): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (pred()) return;
		await Bun.sleep(10);
	}
	throw new Error(`timed out waiting for: ${what}`);
}

// varyFrames makes successive screenshots differ — the "unchanged
// screen" refusal needs identical bytes across observations.
function fakeEngine(opts?: {
	containers?: Array<{
		name: string;
		image?: string;
		running?: boolean;
		networks?: string[];
		labels?: Record<string, string>;
	}>;
	varyFrames?: boolean;
	failCua?: boolean;
	failCuaTimeout?: boolean;
	stallCuaExitAfterStdout?: boolean;
	/** cua act calls fail with this stdout and empty stderr — driver
	 *  errors can report on stdout. */
	failCuaStdout?: string;
	execGate?: Promise<void>;
	existingDirs?: Set<string>;
	rootDirs?: Set<string>;
	windows?: Array<{ pid: number; app_name: string; z_index: number }>;
	windowState?: () => unknown;
}) {
	const containers = new Map<string, FakeContainer>();
	let boot = 0;
	const nextBoot = (): string => `boot-${++boot}`;
	for (const c of opts?.containers ?? []) {
		containers.set(c.name, {
			image: c.image ?? IMAGE,
			running: c.running ?? true,
			networks: new Set(c.networks ?? []),
			labels: c.labels ?? {},
			startedAt: nextBoot(),
		});
	}
	const networks = new Set<string>();
	const calls: string[][] = [];
	const execCalls: string[][] = [];
	let frame = 0;
	// Mutable at call time — fail-closed network tests arm these after
	// the create path's own inspects have run.
	const flags = {
		// failInspectFrom is an ordinal: arm relative —
		// flags.inspectCalls + k.
		inspectCalls: 0,
		failInspectFrom: undefined as number | undefined,
		failRm: false,
		failDisconnect: false,
		hangDisconnect: false,
		// Readback integrity faults — a capped or drain-cut read still
		// exits 0 with nonempty bytes.
		truncatedRead: false,
		cappedRead: false,
		emptyRead: false,
		failRead: false,
		ignoreNetworkToggle: false,
		failExec: undefined as ((args: string[]) => boolean) | undefined,
	};
	const cuaInputs: unknown[] = [];

	const runner = async (args: string[]) => {
		calls.push([...args]);
		const [cmd, sub] = args;
		if (cmd === "inspect") {
			flags.inspectCalls += 1;
			if (flags.failInspectFrom !== undefined && flags.inspectCalls >= flags.failInspectFrom) {
				return { code: 1, stdout: "", stderr: "Error: engine connection reset" };
			}
			const c = containers.get(args[1]!);
			if (c === undefined) {
				return { code: 125, stdout: "[]", stderr: "Error: no such object" };
			}
			return {
				code: 0,
				stdout: JSON.stringify([
					{
						Config: { Image: c.image, Labels: c.labels },
						State: {
							Status: c.running ? "running" : "exited",
							Running: c.running,
							StartedAt: c.startedAt,
						},
						NetworkSettings: {
							Networks: Object.fromEntries([...c.networks].map((n) => [n, {}])),
						},
					},
				]),
				stderr: "",
			};
		}
		if (cmd === "network" && sub === "inspect") {
			if (!networks.has(args[2]!)) {
				return { code: 125, stdout: "[]", stderr: "network not found" };
			}
			return { code: 0, stdout: JSON.stringify([{ options: { isolate: "strict" } }]), stderr: "" };
		}
		if (cmd === "network" && sub === "create") {
			networks.add(args.at(-1)!);
			return { code: 0, stdout: args.at(-1)! + "\n", stderr: "" };
		}
		if (cmd === "network" && sub === "connect") {
			if (flags.ignoreNetworkToggle) return { code: 0, stdout: "", stderr: "" };
			containers.get(args[3]!)?.networks.add(args[2]!);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "network" && sub === "disconnect") {
			if (flags.hangDisconnect) {
				containers.get(args[3]!)?.networks.delete(args[2]!);
				return await new Promise<never>(() => {});
			}
			if (flags.failDisconnect) {
				return { code: 1, stdout: "", stderr: "Error: disconnect refused" };
			}
			if (!flags.ignoreNetworkToggle) containers.get(args[3]!)?.networks.delete(args[2]!);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "image" && sub === "exists") {
			return { code: args[2] === IMAGE ? 0 : 1, stdout: "", stderr: "" };
		}
		if (cmd === "run") {
			const name = args[args.indexOf("--name") + 1]!;
			const image = args[args.indexOf("--init") + 1]!;
			const network = args[args.indexOf("--network") + 1]!;
			const labels: Record<string, string> = {};
			for (let i = 0; i < args.length; i++) {
				if (args[i] === "--label") {
					const [k, v] = args[i + 1]!.split("=", 2);
					labels[k!] = v!;
				}
			}
			containers.set(name, {
				image,
				running: true,
				networks: new Set([network]),
				labels,
				startedAt: nextBoot(),
			});
			return { code: 0, stdout: "abc123\n", stderr: "" };
		}
		if (cmd === "start") {
			const c = containers.get(args[1]!)!;
			c.running = true;
			// A start is a fresh boot — StartedAt moves like the real
			// engine.
			c.startedAt = nextBoot();
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "rm") {
			if (flags.failRm) {
				return { code: 1, stdout: "", stderr: "Error: rm wedged on a locked layer" };
			}
			containers.delete(args.at(-1)!);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "cp") {
			return { code: 0, stdout: "", stderr: "" };
		}
		throw new Error(`fake podman: unhandled argv ${JSON.stringify(args)}`);
	};

	const execRunner = async (args: string[], execOpts: PodmanExecOpts): Promise<BoundedProc> => {
		execCalls.push([...args]);
		if (flags.failExec?.(args) === true) {
			return { stdout: "", stderr: "Error: refused in the guest", exitCode: 1, timedOut: false, killed: false, truncated: false };
		}
		// The cpIn pre-check probe — the arg after the "pre" marker is
		// the guest path.
		const marker = args.indexOf("pre");
		if (marker !== -1 && opts?.existingDirs?.has(args[marker + 1] ?? "")) {
			return {
				stdout: "",
				stderr: "exists as directory",
				exitCode: 3,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (
			args.includes("mkdir") ||
			args.includes("chown") ||
			args.includes("stat") ||
			args.includes("chmod")
		) {
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (args.some((a) => a.startsWith("{ [ -f"))) {
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		// The desk-side stage→dest copy: desk cannot write under a
		// rootDirs parent.
		if (args.includes("cp")) {
			const dest = args.at(-1) ?? "";
			if (execOpts.user === "desk" && opts?.rootDirs?.has(posix.dirname(dest)) === true) {
				return {
					stdout: "",
					stderr: "Permission denied",
					exitCode: 1,
					timedOut: false,
					killed: false,
					truncated: false,
				};
			}
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (args[0] === "/bin/sh" && args[1] === "-c" && args[2]?.startsWith("if [ -e")) {
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (args[0] === "/bin/sh" && args[1] === "-c" && args[2]?.includes("chown")) {
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (args.includes("scrot")) {
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (args.includes("rm")) {
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (args.includes("goblin-launch")) {
			return {
				stdout: "",
				stderr: "",
				exitCode: 0,
				timedOut: false,
				killed: false,
				truncated: false,
			};
		}
		if (opts?.execGate !== undefined) await opts.execGate;
		if (opts?.failCua === true || opts?.failCuaStdout !== undefined || opts?.failCuaTimeout === true) {
			return {
				stdout: opts.failCuaStdout ?? "",
				stderr: opts.failCuaStdout !== undefined ? "" : "driver exploded",
				exitCode: opts.failCuaTimeout === true ? null : 1,
				timedOut: opts.failCuaTimeout === true,
				killed: opts.failCuaTimeout === true,
				truncated: false,
			};
		}
		return {
			stdout: JSON.stringify({ status: "done", effect: "unverifiable" }),
			stderr: "",
			exitCode: 0,
			timedOut: false,
			killed: false,
			truncated: false,
		};
	};

	const execBytesRunner = async (
		_args: string[],
		_opts: PodmanExecOpts,
	): Promise<BoundedProcBytes> => {
		frame += 1;
		return {
			stdout: flags.emptyRead ? new Uint8Array() : opts?.varyFrames === true ? new Uint8Array([...PNG, frame & 0xff]) : PNG,
			stderr: "",
			exitCode: flags.failRead ? 1 : 0,
			timedOut: false,
			killed: false,
			truncated: flags.truncatedRead,
			...(flags.cappedRead ? { outputCapped: true } : {}),
		};
	};

	const streamCalls: string[][] = [];
	const streamRunner = (args: string[]): PodmanStream => {
		streamCalls.push([...args]);
		const exit = Promise.withResolvers<{ exitCode: number | null; stderr: string }>();
		let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
		let input = "";
		const finish = () => {
			const failed = opts?.failCua === true || opts?.failCuaStdout !== undefined;
			const reply = args.includes("list_windows")
				? { windows: opts?.windows ?? [{ pid: 100, app_name: "Chromium", z_index: 5 }] }
				: args.includes("get_window_state")
					? (opts?.windowState?.() ?? { elements: [{ role: "button", label: "b" }] })
					: { status: "done", effect: "unverifiable" };
			controller?.enqueue(new TextEncoder().encode(failed ? (opts?.failCuaStdout ?? "") : JSON.stringify(reply)));
			controller?.close();
			exit.resolve({ exitCode: failed ? 1 : 0, stderr: opts?.failCuaStdout !== undefined ? "" : failed ? "driver exploded" : "" });
		};
		return {
			stdout: new ReadableStream<Uint8Array>({
				start(c) {
					controller = c;
				},
			}),
			write(chunk) {
				input += new TextDecoder().decode(chunk);
				return true;
			},
			endInput() {
				expect(JSON.parse(input)).toHaveProperty("session");
				cuaInputs.push(JSON.parse(input));
				if (opts?.stallCuaExitAfterStdout) {
					controller?.close();
				} else if (opts?.failCuaTimeout) {
					controller?.close();
					exit.resolve({ exitCode: null, stderr: "" });
				} else if (opts?.execGate) {
					void opts.execGate.then(finish);
				} else finish();
			},
			kill() {
				if (!opts?.stallCuaExitAfterStdout) controller?.close();
				exit.resolve({ exitCode: null, stderr: "" });
			},
			exited: exit.promise,
		};
	};

	return {
		podman: makePodman({ runner, execRunner, execBytesRunner, streamRunner }),
		containers,
		networks,
		calls,
		execCalls,
		streamCalls,
		cuaInputs,
		flags,
	};
}

function rig(
	engine: ReturnType<typeof fakeEngine>,
	config?: Partial<DesktopsConfig>,
	driverTimeoutMs?: number,
	liftLock?: (name: string) => Promise<void>,
	browserChannel?: (container: string) => BrowserChannel,
) {
	const root = mkdtempSync(join(tmpdir(), "goblin-desk-shots-"));
	const store = openDesktops(tmpdb());
	const desktops = makeDesktops({
		podman: engine.podman,
		store,
		...(driverTimeoutMs === undefined ? {} : { driverTimeoutMs }),
		...(liftLock === undefined ? {} : { liftLock }),
		...(browserChannel === undefined ? {} : { browserChannel }),
		config: () => ({
			...desktopsConfigSchema.parse({}),
			image: IMAGE,
			...config,
		}),
		shotsRoot: root,
		networkName: NETWORK,
	});
	return { store, desktops, shotsRoot: root };
}

async function fresh(engine: ReturnType<typeof fakeEngine>, name = "d1") {
	const { store, desktops, shotsRoot } = rig(engine);
	await desktops.allocate(name);
	return { store, desktops, name, shotsRoot };
}

const CLICK = {
	kind: "cua",
	tool: "click",
	args: { pid: 100, element_token: "s00000001:9" },
} as const;

describe("desktops pool", () => {
	test("Chromium launch uses a browser-channel target for a blank window", async () => {
		const peer = browserTransport();
		await launchBrowserTarget("goblin-desk-test", undefined, () => new BrowserChannel(peer));
		expect(peer.sent.some((request) =>
			request.method === "Target.createTarget" && request.params["url"] === "about:blank",
		)).toBe(true);
		expect(peer.sent.some((request) => request.method === "goblin-launch")).toBe(false);
	});

	test("Chromium navigation continues only the exact top-level document URL", async () => {
		const url = "https://example.test/login";
		const peer = browserTransport(url);
		await launchBrowserTarget("goblin-desk-test", url, () => new BrowserChannel(peer));
		expect(peer.sent.find((request) => request.method === "Target.createTarget")?.params).toEqual({ url: "about:blank" });
		expect(peer.sent.find((request) => request.method === "Page.navigate")?.params).toEqual({ url });
		expect(peer.sent.filter((request) => request.method === "Fetch.continueRequest")).toHaveLength(1);
		expect(peer.sent.filter((request) => request.method === "Fetch.failRequest")).toHaveLength(0);
	});

	test("Chromium launch arms a blank page before it navigates to the URL", async () => {
		const url = "https://example.test/login";
		const peer = browserTransport(url);
		await launchBrowserTarget("goblin-desk-test", url, () => new BrowserChannel(peer));
		const methods = peer.sent.map((request) => request.method);
		expect(methods.indexOf("Target.setAutoAttach")).toBeGreaterThanOrEqual(0);
		expect(methods.indexOf("Target.setAutoAttach")).toBeLessThan(methods.indexOf("Target.createTarget"));
		expect(methods.indexOf("Fetch.enable")).toBeGreaterThan(methods.indexOf("Target.createTarget"));
		expect(methods.indexOf("Runtime.runIfWaitingForDebugger")).toBeGreaterThan(methods.indexOf("Fetch.enable"));
		expect(methods.indexOf("Page.navigate")).toBeGreaterThan(methods.indexOf("Runtime.runIfWaitingForDebugger"));
		const detach = peer.sent.findIndex((request) => request.method === "Target.detachFromTarget" && request.params["sessionId"] === "page-1");
		const rootOff = peer.sent.findIndex((request) => request.method === "Target.setAutoAttach" && request.params["autoAttach"] === false);
		expect(detach).toBeGreaterThan(methods.indexOf("Page.navigate"));
		expect(rootOff).toBeGreaterThan(detach);
	});

	test("allocate creates a disconnected session container with desktop labels", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		const c = engine.containers.get(containerNameForDesktop(name))!;
		expect(c.running).toBe(true);
		expect(c.labels["goblin.desktop"]).toBe("1");
		expect(c.labels["goblin.desktop.name"]).toBe(name);
		expect(c.labels["goblin.sandbox"]).toBeUndefined();
		expect(c.networks.size).toBe(0);
		const createArgv = engine.calls.find((a) => a[0] === "run")!;
		for (const flag of [
			"--pull=never",
			"--uidmap",
			"0:40000:8192",
			"--cap-drop",
			"ALL",
			"--cap-add",
			"CHOWN,DAC_OVERRIDE,FOWNER,SETUID,SETGID,SYS_CHROOT",
			"--security-opt",
			"no-new-privileges",
			"--init",
			"--shm-size",
			"1g",
			"--hostname",
			"desktop",
			"/usr/local/bin/goblin-desktop-session",
		]) {
			expect(createArgv).toContain(flag);
		}
		expect(engine.networks.has(NETWORK)).toBe(true);
	});

	test("invalid names are refused", async () => {
		const engine = fakeEngine();
		const { desktops } = rig(engine);
		await expect(desktops.allocate("Has_Caps")).rejects.toThrow(/invalid desktop name/);
		await expect(desktops.allocate("-bad")).rejects.toThrow(/invalid desktop name/);
	});

	// The audit prune joins name under shotsRoot — an unchecked "../"
	// name deletes files outside it. Every entry point rides the
	// sweep, so every one must refuse before it runs.
	const traversalOps: Array<[string, (d: Desktops) => Promise<unknown>]> = [
		["allocate", (d) => d.allocate("../outside")],
		["claim", (d) => d.claim("../outside", RUN_A)],
		["release", (d) => d.release("../outside", RUN_A)],
		["handoff", (d) => d.handoff("../outside", RUN_A, RUN_B)],
		["reserve", (d) => d.reserve("../outside", true)],
		["network", (d) => d.setNetwork("../outside", true)],
		["destroy", (d) => d.destroy("../outside", RUN_A)],
		["screenshot", (d) => d.screenshot("../outside")],
		["inspect", (d) => d.inspect("../outside")],
		["act", (d) => d.act("../outside", RUN_A, "x:0", CLICK)],
		["import", (d) => d.cpIn("../outside", "/tmp/seed", "/home/desk/f.bin")],
		["export", (d) => d.catFile("../outside", "/etc/hostname")],
	];
	test.each(traversalOps)(
		"desktop %s refuses a traversal name before the sweep can prune outside shotsRoot",
		async (op, run) => {
			const lines: Record<string, unknown>[] = [];
			setLogFile("capture");
			setLogWriter((_path, line) => {
				lines.push(JSON.parse(line) as Record<string, unknown>);
			});
			try {
				const parent = mkdtempSync(join(tmpdir(), "goblin-desk-trav-"));
				const shotsRoot = join(parent, "shots-root");
				// join(shotsRoot, "../outside", "shots") lands here —
				// over the 200-file cap, so a swept prune would delete.
				const outside = join(parent, "outside", "shots");
				mkdirSync(outside, { recursive: true });
				for (let i = 0; i < 205; i++) {
					writeFileSync(join(outside, `keep-${String(i).padStart(4, "0")}.png`), PNG);
				}
				const engine = fakeEngine();
				const desktops = makeDesktops({
					podman: engine.podman,
					store: openDesktops(tmpdb()),
					config: () => ({ ...desktopsConfigSchema.parse({}), image: IMAGE }),
					shotsRoot,
					networkName: NETWORK,
				});
				await expect(run(desktops)).rejects.toThrow(/invalid desktop name/);
				expect(readdirSync(outside)).toHaveLength(205);
				expect(engine.calls.length).toBe(0);
				expect(engine.execCalls.length).toBe(0);
				expect(
					lines.some(
						(l) => l.msg === "desktop refused" && l.desktop === "../outside" && l.op === op,
					),
				).toBe(true);
			} finally {
				setLogWriter(null);
				setLogFile(null);
			}
		},
	);

	test("get stays a read-only lookup — a traversal name resolves to no row", async () => {
		const engine = fakeEngine();
		const { desktops } = rig(engine);
		expect(desktops.get("../outside")).toBeNull();
		expect(engine.calls.length).toBe(0);
	});

	test("allocate refuses at max and names the pool", async () => {
		const engine = fakeEngine();
		const { desktops } = rig(engine, { max: 1 });
		await desktops.allocate("d1");
		await expect(desktops.allocate("d2")).rejects.toThrow(/pool is full.*d1/s);
	});

	test("a racing allocation counts the in-flight one — parallel allocate can't exceed the pool cap", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine();
		const { desktops, store } = rig(engine, { max: 1 });
		// Park the create — d1's reservation is held but its row
		// invisible; only the pending set can count it.
		const origCreate = engine.podman.create.bind(engine.podman);
		engine.podman.create = async (spec, conv) => {
			await gate.promise;
			return origCreate(spec, conv);
		};
		const first = desktops.allocate("d1");
		const second = desktops.allocate("d2");
		const b = await second.catch((e: unknown) => e);
		gate.resolve();
		const a = await first;
		expect(a.row.name).toBe("d1");
		expect(b).toBeInstanceOf(DesktopLeaseError);
		expect((b as Error).message).toMatch(/pool is full/);
		expect(engine.containers.has(containerNameForDesktop("d1"))).toBe(true);
		expect(engine.containers.has(containerNameForDesktop("d2"))).toBe(false);
		expect(store.get("d1")).not.toBeNull();
		expect(store.get("d2")).toBeNull();
	});

	test("adoption counts a pending allocation against the pool cap", async () => {
		const name = "orphan";
		const engine = fakeEngine({
			containers: [
				{
					name: containerNameForDesktop(name),
					labels: { "goblin.desktop": "1", "goblin.desktop.name": name },
				},
			],
		});
		const { desktops, store } = rig(engine, { max: 1 });
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const create = engine.podman.create.bind(engine.podman);
		engine.podman.create = async (spec, conv) => {
			entered.resolve();
			await gate.promise;
			return create(spec, conv);
		};
		const allocating = desktops.allocate("d1");
		try {
			await entered.promise;
			expect(store.list()).toHaveLength(0);
			await expect(desktops.claim(name, RUN_A)).rejects.toThrow(/pool is full/);
			expect(store.get(name)).toBeNull();
		} finally {
			gate.resolve();
			await allocating;
		}
		expect(store.list().map((row) => row.name)).toEqual(["d1"]);
	});

	test("a failed allocation releases the reservation; a same-name duplicate is refused while held", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine();
		const { desktops, store } = rig(engine, { max: 1 });
		const origCreate = engine.podman.create.bind(engine.podman);
		let failCreate = true;
		engine.podman.create = async (spec, conv) => {
			await gate.promise;
			if (failCreate) throw new Error("podman exploded");
			return origCreate(spec, conv);
		};
		const first = desktops.allocate("d1");
		await expect(desktops.allocate("d1")).rejects.toThrow(/already being allocated/);
		await expect(desktops.allocate("d2")).rejects.toThrow(/pool is full/);
		gate.resolve();
		await expect(first).rejects.toThrow(/podman exploded/);
		failCreate = false;
		await desktops.allocate("d1");
		expect(store.get("d1")).not.toBeNull();
	});

	test("a missing image fails with the build line before any create", async () => {
		const engine = fakeEngine();
		const { desktops } = rig(engine, { image: "localhost/goblin-desktop:nope" });
		await expect(desktops.allocate("d1")).rejects.toThrow(
			"podman build -t localhost/goblin-desktop:nope deploy/desktop",
		);
		expect(engine.calls.some((a) => a[0] === "run")).toBe(false);
	});

	test("a second claim is refused while a lease is live; expiry frees it; release is holder-only", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		await expect(desktops.claim(name, RUN_B)).rejects.toThrow(/controlled by run a/);
		await expect(desktops.claim(name, RUN_B)).rejects.toThrow(
			`until ${localTime(new Date(store.get(name)!.leaseExpiresAt!).toISOString())}`,
		);
		await desktops.claim(name, RUN_A);
		const row = store.get(name)!;
		row.leaseExpiresAt = Date.now() - 1000;
		store.put(row);
		await desktops.claim(name, RUN_B);
		await expect(desktops.release(name, RUN_A)).rejects.toThrow(/only the holder/);
		await desktops.release(name, RUN_B);
		expect(store.get(name)!.leaseKind).toBeNull();
	});

	test("a holder can release its own expired lease", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const row = store.get(name)!;
		row.leaseExpiresAt = Date.now() - 1000;
		store.put(row);
		await desktops.release(name, RUN_A);
		expect(store.get(name)!.leaseKind).toBeNull();
	});

	test("act requires the newest, unconsumed observation", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, name } = await fresh(engine);
		await expect(desktops.act(name, RUN_A, "d1:0", CLICK)).rejects.toThrow(/no live lease/);
		await desktops.claim(name, RUN_A);
		await expect(desktops.act(name, RUN_A, "d1:0", CLICK)).rejects.toThrow(/fresh screenshot/);
		const shot = await desktops.screenshot(name);
		const out = await desktops.act(name, RUN_A, shot.id, CLICK);
		expect(out.result).toMatchObject({ effect: "unverifiable" });
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/fresh screenshot/);
		const shot2 = await desktops.screenshot(name);
		await desktops.act(name, RUN_A, shot2.id, CLICK);
		await expect(desktops.act(name, RUN_B, shot2.id, CLICK)).rejects.toThrow(/controlled by run a/);
	});

	test("an identical action against an unchanged frame is refused", async () => {
		const engine = fakeEngine(); // frames never vary
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const s1 = await desktops.screenshot(name);
		await desktops.act(name, RUN_A, s1.id, CLICK);
		const s2 = await desktops.screenshot(name);
		await expect(desktops.act(name, RUN_A, s2.id, CLICK)).rejects.toThrow(
			/unchanged screen.*already ran.*try a different action/s,
		);
		await desktops.act(name, RUN_A, s2.id, {
			kind: "cua",
			tool: "click",
			args: { pid: 100, element_token: "s00000001:10" },
		});
	});

	test("an action that failed can be tried again after a fresh screenshot", async () => {
		const failing = { failCua: true };
		const engine = fakeEngine(failing);
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const first = await desktops.screenshot(name);
		await expect(desktops.act(name, RUN_A, first.id, CLICK)).rejects.toThrow(/fresh screenshot before retrying/);
		failing.failCua = false;
		const second = await desktops.screenshot(name);
		await desktops.act(name, RUN_A, second.id, CLICK);
	});

	test("a changed frame unblocks an identical action", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const s1 = await desktops.screenshot(name);
		await desktops.act(name, RUN_A, s1.id, CLICK);
		const s2 = await desktops.screenshot(name);
		await desktops.act(name, RUN_A, s2.id, CLICK);
	});

	test("a restart invalidates the pre-restart observation before any input dispatch", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		// A host-side stop kills whatever that frame showed.
		engine.containers.get(containerNameForDesktop(name))!.running = false;
		const execBefore = engine.execCalls.length;
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/fresh screenshot/);
		expect(engine.containers.get(containerNameForDesktop(name))!.running).toBe(true);
		expect(engine.execCalls.length).toBe(execBefore);
		const row = store.get(name)!;
		expect(row.lastObsId).toBeNull();
		expect(row.lastObsHash).toBeNull();
		expect(row.lastActSig).toBeNull();
		expect(row.leaseKind).toBe("run");
		expect(row.shotSeq).toBe(1);
		const shot2 = await desktops.screenshot(name);
		expect(shot2.id).not.toBe(shot.id);
		const out = await desktops.act(name, RUN_A, shot2.id, CLICK);
		expect(out.result).toMatchObject({ effect: "unverifiable" });
	});

	test("a failed restart still persists the invalidation — the dead frame can't ride a later act", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		engine.containers.get(containerNameForDesktop(name))!.running = false;
		const realStart = engine.podman.start.bind(engine.podman);
		engine.podman.start = async () => {
			engine.podman.start = realStart;
			throw new Error("start exploded");
		};
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/start exploded/);
		expect(store.get(name)!.lastObsId).toBeNull();
		const obs = await desktops.screenshot(name);
		expect(obs.note).toContain("fresh screenshot");
		expect(obs.id).not.toBe(shot.id);
	});

	test("destroy is refused while another holder's lease is live", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		await expect(desktops.destroy(name, { kind: "operator" })).rejects.toThrow(/controlled by/);
		await desktops.destroy(name, RUN_A);
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(false);
	});

	test.each(["lane", "inspect"] as const)(
		"cancelled destroy during %s preserves the desktop",
		async (wait) => {
			const engine = fakeEngine();
			const { desktops, store, name } = await fresh(engine);
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const inspect = engine.podman.inspect.bind(engine.podman);
			engine.podman.inspect = async (...args) => {
				entered.resolve();
				await gate.promise;
				return inspect(...args);
			};
			const controller = new AbortController();
			const first = wait === "lane" ? desktops.screenshot(name) : undefined;
			const pending = desktops.destroy(name, RUN_A, { abortSignal: controller.signal });
			await entered.promise;
			controller.abort();
			gate.resolve();
			await expect(pending).rejects.toThrow();
			await first;
			expect(engine.calls.some((args) => args[0] === "rm")).toBe(false);
			expect(store.get(name)).not.toBeNull();
			expect(engine.containers.has(containerNameForDesktop(name))).toBe(true);
		},
	);

	// Abort contract mirrors the sandbox's: a signal fired before the
	// call or while parked — behind the lane or inside the reconcile's
	// preflight — stops the call before any mutation dispatches.
	test("a pre-aborted network/import call never reaches podman", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		const callsBefore = engine.calls.length;
		await expect(
			desktops.setNetwork(name, true, { abortSignal: AbortSignal.abort() }),
		).rejects.toThrow();
		const host = join(mkdtempSync(join(tmpdir(), "goblin-desk-seed-")), "f.bin");
		writeFileSync(host, "x");
		await expect(
			desktops.cpIn(name, host, "/home/desk/f.bin", { abortSignal: AbortSignal.abort() }),
		).rejects.toThrow();
		expect(engine.calls.length).toBe(callsBefore);
		expect(engine.execCalls.length).toBe(0);
	});

	test.each(["lane", "preflight"] as const)(
		"cancelled setNetwork during %s never connects",
		async (wait) => {
			const engine = fakeEngine();
			const { desktops, store, name } = await fresh(engine);
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const inspect = engine.podman.inspect.bind(engine.podman);
			engine.podman.inspect = async (...args) => {
				entered.resolve();
				await gate.promise;
				return inspect(...args);
			};
			const controller = new AbortController();
			const first = wait === "lane" ? desktops.screenshot(name) : undefined;
			const pending = desktops.setNetwork(name, true, { abortSignal: controller.signal });
			await entered.promise;
			controller.abort();
			gate.resolve();
			await expect(pending).rejects.toThrow();
			await first;
			expect(engine.calls.some((a) => a[0] === "network" && a[1] === "connect")).toBe(false);
			expect(engine.containers.get(containerNameForDesktop(name))!.networks.size).toBe(0);
			expect(store.get(name)!.network).toBe(false);
		},
	);

	test.each(["lane", "preflight"] as const)(
		"cancelled import during %s never copies a file in",
		async (wait) => {
			const engine = fakeEngine();
			const { desktops, name } = await fresh(engine);
			const host = join(mkdtempSync(join(tmpdir(), "goblin-desk-seed-")), "f.bin");
			writeFileSync(host, "x");
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const inspect = engine.podman.inspect.bind(engine.podman);
			engine.podman.inspect = async (...args) => {
				entered.resolve();
				await gate.promise;
				return inspect(...args);
			};
			const controller = new AbortController();
			const first = wait === "lane" ? desktops.screenshot(name) : undefined;
			const pending = desktops.cpIn(name, host, "/home/desk/f.bin", {
				abortSignal: controller.signal,
			});
			await entered.promise;
			controller.abort();
			gate.resolve();
			await expect(pending).rejects.toThrow();
			await first;
			expect(engine.calls.some((a) => a[0] === "cp")).toBe(false);
			expect(engine.execCalls.some((a) => a.includes("mkdir") || a.includes("cp"))).toBe(false);
		},
	);

	const LAUNCH = { kind: "launch", app: "chromium", url: "https://example.test/login" } as const;
	const inputs = [["click", CLICK], ["launch", LAUNCH]] as const;
	test.each(inputs.flatMap(([kind, action]) => (["call", "lane", "preflight"] as const).map((wait) => [kind, wait, action] as const)))(
		"a %s cancelled at the %s sends no input and keeps its observation",
		async (_kind, wait, action) => {
			const engine = fakeEngine();
			const peers: ReturnType<typeof browserTransport>[] = [];
			const { desktops, store } = rig(engine, undefined, undefined, undefined, () => {
				const peer = browserTransport(LAUNCH.url);
				peers.push(peer);
				return new BrowserChannel(peer);
			});
			const name = "d1";
			await desktops.allocate(name);
			await desktops.claim(name, RUN_A);
			const shot = await desktops.screenshot(name);
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const inspect = engine.podman.inspect.bind(engine.podman);
			engine.podman.inspect = async (...args) => {
				entered.resolve();
				await gate.promise;
				return inspect(...args);
			};
			const controller = new AbortController();
			if (wait === "call") controller.abort();
			const first = wait === "lane" ? desktops.claim(name, RUN_A) : undefined;
			const pending = desktops.act(name, RUN_A, shot.id, action, { abortSignal: controller.signal }).catch((err: unknown) => err);
			if (wait !== "call") await entered.promise;
			controller.abort();
			gate.resolve();
			expect(await pending).toBe(controller.signal.reason);
			await first;
			expect(engine.cuaInputs).toHaveLength(0);
			expect(peers).toHaveLength(0);
			expect(store.get(name)).toMatchObject({ lastObsId: shot.id, lastObsUsed: false });
			await desktops.act(name, RUN_A, shot.id, CLICK);
			expect(engine.cuaInputs).toHaveLength(1);
		},
	);

	test.each([
		["Target.setAutoAttach", [], false],
		["Target.createTarget", ["Target.createTarget"], true],
	] as const)("a launch cancelled while the browser answers %s never opens the page", async (during, sent, used) => {
		const engine = fakeEngine();
		const controller = new AbortController();
		const peer = browserTransport(LAUNCH.url);
		const write = peer.write.bind(peer);
		peer.write = (data) => {
			const ok = write(data);
			if (peer.sent.at(-1)?.method === during) controller.abort();
			return ok;
		};
		const { desktops, store } = rig(engine, undefined, undefined, undefined, () => new BrowserChannel(peer));
		await desktops.allocate("d1");
		await desktops.claim("d1", RUN_A);
		const shot = await desktops.screenshot("d1");
		const err = await desktops.act("d1", RUN_A, shot.id, LAUNCH, { abortSignal: controller.signal }).catch((e: unknown) => e);
		expect(controller.signal.aborted).toBe(true);
		expect(err).toBe(controller.signal.reason);
		expect(peer.sent.map((r) => r.method).filter((m) => m === "Target.createTarget" || m === "Page.navigate")).toEqual([...sent]);
		expect(store.get("d1")).toMatchObject({ lastObsId: shot.id, lastObsUsed: used });
	});

	test("input already sent when cancellation lands still finishes and reports", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine({ execGate: gate.promise });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		const controller = new AbortController();
		const acting = desktops.act(name, RUN_A, shot.id, CLICK, { abortSignal: controller.signal });
		await waitFor("the click reached the driver", () => engine.cuaInputs.length === 1);
		controller.abort();
		gate.resolve();
		expect((await acting).result).toMatchObject({ status: "done" });
		expect(store.get(name)!.lastObsUsed).toBe(true);
	});

	const heldChanges: Array<[string, (d: Desktops, opts: { abortSignal: AbortSignal }) => Promise<unknown>]> = [
		["claim", (d, opts) => d.claim("d1", RUN_B, opts)],
		["release", (d, opts) => d.release("d1", RUN_A, opts)],
		["handoff", (d, opts) => d.handoff("d1", RUN_A, RUN_B, opts)],
		["reserve", (d, opts) => d.reserve("d1", true, opts)],
		["allocate", (d, opts) => d.allocate("d2", opts)],
	];
	test.each(heldChanges)("a %s cancelled while it waits changes nothing", async (op, change) => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		if (op !== "claim") await desktops.claim(name, RUN_A);
		const before = store.get(name)!;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const inspect = engine.podman.inspect.bind(engine.podman);
		engine.podman.inspect = async (...args) => {
			entered.resolve();
			await gate.promise;
			return inspect(...args);
		};
		const controller = new AbortController();
		const first = op === "claim" || op === "allocate" ? undefined : desktops.screenshot(name);
		const pending = change(desktops, { abortSignal: controller.signal }).catch((err: unknown) => err);
		await entered.promise;
		controller.abort();
		gate.resolve();
		expect(await pending).toBe(controller.signal.reason);
		await first;
		expect(store.get(name)).toMatchObject({
			leaseKind: before.leaseKind,
			leaseId: before.leaseId,
			leaseExpiresAt: before.leaseExpiresAt,
			reserved: before.reserved,
		});
		expect(store.get("d2")).toBeNull();
		expect(engine.containers.has(containerNameForDesktop("d2"))).toBe(false);
	});

	test("an import cancelled after staging removes its stage without writing the destination", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		const host = join(mkdtempSync(join(tmpdir(), "goblin-desk-seed-")), "f.bin");
		writeFileSync(host, "x");
		const controller = new AbortController();
		const cp = engine.podman.cp.bind(engine.podman);
		engine.podman.cp = async (...args) => {
			await cp(...args);
			controller.abort();
		};
		await expect(
			desktops.cpIn(name, host, "/home/desk/f.bin", {
				abortSignal: controller.signal,
			}),
		).rejects.toThrow();
		expect(engine.calls.some((a) => a[0] === "cp")).toBe(true);
		expect(engine.execCalls.some((a) => a.includes("cp"))).toBe(false);
		expect(engine.execCalls.some((a) => a.includes("rm"))).toBe(true);
	});

	test("a dispatched network toggle verifies and records intent even if cancellation lands", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		const controller = new AbortController();
		const connect = engine.podman.networkConnect.bind(engine.podman);
		engine.podman.networkConnect = async (...args) => {
			await connect(...args);
			controller.abort();
		};
		await desktops.setNetwork(name, true, { abortSignal: controller.signal });
		expect(controller.signal.aborted).toBe(true);
		expect(store.get(name)!.network).toBe(true);
		expect(engine.containers.get(containerNameForDesktop(name))!.networks.size).toBe(1);
		expect(engine.calls.at(-1)?.[0]).toBe("inspect");
	});

	test.each(["stopped", "missing", "adopted"] as const)(
		"the first observation after %s reconciliation can drive input",
		async (state) => {
			const engine = fakeEngine();
			const { desktops, store, name } = await fresh(engine);
			if (state === "missing") engine.containers.delete(containerNameForDesktop(name));
			else engine.containers.get(containerNameForDesktop(name))!.running = false;
			if (state === "adopted") store.delete(name);
			const shot = await desktops.screenshot(name);
			expect(store.get(name)!.bootGen).toBe(
				engine.containers.get(containerNameForDesktop(name))!.startedAt,
			);
			await desktops.claim(name, RUN_A);
			await desktops.act(name, RUN_A, shot.id, CLICK);
		},
	);

	test("the sweep skips leased, reserved and the caller; idleHours 0 never reaps", async () => {
		const engine = fakeEngine();
		const { desktops, store } = rig(engine, { idleHours: 1 });
		const old = Date.now() - 2 * 3_600_000;
		const mk = (name: string) => {
			engine.containers.set(containerNameForDesktop(name), {
				image: IMAGE,
				running: true,
				networks: new Set(),
				labels: { "goblin.desktop": "1", "goblin.desktop.name": name },
				startedAt: `boot-seeded-${name}`,
			});
			store.put({
				name,
				container: containerNameForDesktop(name),
				image: IMAGE,
				network: false,
				reserved: false,
				leaseKind: null,
				leaseId: null,
				leaseExpiresAt: null,
				lastObsId: null,
				lastObsUsed: false,
				lastObsHash: null,
				lastActSig: null,
				lastActFrameHash: null,
				shotSeq: 0,
				createdAt: old,
				lastUsedAt: old,
			});
		};
		for (const n of ["stale", "leased", "pinned", "caller"]) mk(n);
		// Leased-but-live and reserved are exempt.
		const leased = store.get("leased")!;
		leased.leaseKind = "run";
		leased.leaseId = "r1";
		leased.leaseExpiresAt = Date.now() + 60_000;
		store.put(leased);
		const pinned = store.get("pinned")!;
		pinned.reserved = true;
		store.put(pinned);
		await desktops.screenshot("caller");
		// The reap is detached from the caller — wait it out.
		await waitFor(
			"stale desktop reaped",
			() => !engine.containers.has(containerNameForDesktop("stale")),
		);
		expect(store.get("stale")).toBeNull();
		for (const kept of ["leased", "pinned", "caller"]) {
			expect(engine.containers.has(containerNameForDesktop(kept))).toBe(true);
			expect(store.get(kept)).not.toBeNull();
		}
	});

	test("idleHours 0 never reaps", async () => {
		const engine = fakeEngine();
		const { desktops, store } = rig(engine, { idleHours: 0 });
		const name = "ancient";
		engine.containers.set(containerNameForDesktop(name), {
			image: IMAGE,
			running: true,
			networks: new Set(),
			labels: { "goblin.desktop": "1", "goblin.desktop.name": name },
			startedAt: "boot-seeded-ancient",
		});
		store.put({
			name,
			container: containerNameForDesktop(name),
			image: IMAGE,
			network: false,
			reserved: false,
			leaseKind: null,
			leaseId: null,
			leaseExpiresAt: null,
			lastObsId: null,
			lastObsUsed: false,
			lastObsHash: null,
			lastActSig: null,
			lastActFrameHash: null,
			shotSeq: 0,
			createdAt: 1,
			lastUsedAt: 1,
		});
		await desktops.allocate("fresh");
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(true);
		expect(store.get(name)).not.toBeNull();
	});

	test("an out-of-band restart invalidates the frame even though the container reports running", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		// `podman restart goblin-desk-<name>`: fresh boot, still Running
		// — inspect's state alone cannot see it, only StartedAt moved.
		engine.containers.get(containerNameForDesktop(name))!.startedAt = "boot-out-of-band";
		const execBefore = engine.execCalls.length;
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/fresh screenshot/);
		expect(engine.execCalls.length).toBe(execBefore);
		const row = store.get(name)!;
		expect(row.lastObsId).toBeNull();
		expect(row.lastObsHash).toBeNull();
		expect(row.bootGen).toBe("boot-out-of-band");
		expect(row.leaseKind).toBe("run");
		const shot2 = await desktops.screenshot(name);
		expect(shot2.id).not.toBe(shot.id);
		const out = await desktops.act(name, RUN_A, shot2.id, CLICK);
		expect(out.result).toMatchObject({ effect: "unverifiable" });
	});

	test("audit frames are pruned to the newest retention window", async () => {
		const engine = fakeEngine();
		const { desktops, name, shotsRoot } = await fresh(engine);
		const dir = join(shotsRoot, name, "shots");
		mkdirSync(dir, { recursive: true });
		for (let i = 0; i < 205; i++) {
			const p = join(dir, `seed-${String(i).padStart(4, "0")}.png`);
			writeFileSync(p, PNG);
			utimesSync(p, 1_000_000, 1_000_000 + i);
		}
		// The sweep prunes oldest-mtime-first before the new frame lands.
		await desktops.screenshot(name);
		let files = readdirSync(dir).sort();
		expect(files.length).toBe(201);
		expect(files.some((f) => f.startsWith("seed-0000"))).toBe(false);
		expect(files.some((f) => f.startsWith("seed-0005"))).toBe(true);
		await desktops.screenshot(name);
		files = readdirSync(dir).sort();
		expect(files.length).toBe(201);
		expect(files.some((f) => f.startsWith("seed-0005"))).toBe(false);
		expect(files.some((f) => f.startsWith("seed-0006"))).toBe(true);
		// Destroy keeps the dir for post-mortem, frozen at ≤ cap.
		await desktops.destroy(name, RUN_A);
		expect(readdirSync(dir).length).toBe(200);
	});

	test("the sweep refuses to rm a stale container it does not own by label", async () => {
		const lines: Record<string, unknown>[] = [];
		setLogFile("capture");
		setLogWriter((_path, line) => {
			lines.push(JSON.parse(line) as Record<string, unknown>);
		});
		try {
			const engine = fakeEngine();
			const { desktops, store } = rig(engine, { idleHours: 1 });
			const name = "squat";
			engine.containers.set(containerNameForDesktop(name), {
				image: IMAGE,
				running: true,
				networks: new Set(),
				labels: {},
				startedAt: "boot-seeded-squat",
			});
			const old = Date.now() - 2 * 3_600_000;
			store.put({
				name,
				container: containerNameForDesktop(name),
				image: IMAGE,
				network: false,
				reserved: false,
				leaseKind: null,
				leaseId: null,
				leaseExpiresAt: null,
				lastObsId: null,
				lastObsUsed: false,
				lastObsHash: null,
				lastActSig: null,
				lastActFrameHash: null,
				shotSeq: 0,
				createdAt: old,
				lastUsedAt: old,
			});
			// The caller rides its own sweep — squat is what gets
			// listed stale.
			await desktops.allocate("caller");
			await desktops.screenshot("caller");
			// The reap is detached — wait for its verdict on the log.
			await waitFor("the refused reap logged", () =>
				lines.some((l) => l.msg === "desktop reap failed — row kept" && l.desktop === name),
			);
			expect(
				engine.calls.some((c) => c[0] === "rm" && c.at(-1) === containerNameForDesktop(name)),
			).toBe(false);
			expect(engine.containers.has(containerNameForDesktop(name))).toBe(true);
			expect(store.get(name)).not.toBeNull();
		} finally {
			setLogWriter(null);
			setLogFile(null);
		}
	});

	test("the CUA allowlist is exactly the header's declared input surface", () => {
		expect([...CUA_TOOLS].sort()).toEqual([
			"bring_to_front",
			"click",
			"double_click",
			"drag",
			"hotkey",
			"invoke_menu",
			"press_key",
			"right_click",
			"scroll",
			"set_value",
			"set_window_frame",
			"type_text",
		]);
	});

	test("act refuses a non-member tool without burning the observation", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		// Dispatch is the enforcement point — a boundary cast to
		// CuaTool (subagents does one) proves nothing.
		const bypass = {
			kind: "cua" as const,
			tool: "launch_app" as unknown as CuaTool,
			args: { app: "chromium" },
		};
		await expect(desktops.act(name, RUN_A, shot.id, bypass)).rejects.toThrow(
			/not an allowed input operation/,
		);
		expect(engine.execCalls.some((a) => a.includes("launch_app"))).toBe(false);
		// Refusal didn't consume the obs — the same id still binds.
		await desktops.act(name, RUN_A, shot.id, CLICK);
	});

	test("acting on one desktop is not blocked by a parked lane on another", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine({ execGate: gate.promise });
		const { desktops, store } = rig(engine, { idleHours: 1 });
		await desktops.allocate("a");
		await desktops.allocate("b");
		await desktops.claim("b", RUN_B);
		const shotB = await desktops.screenshot("b");
		// b lists stale but holds a live lease; its lane parks on the
		// gated cua exec.
		const rowB = store.get("b")!;
		rowB.lastUsedAt = Date.now() - 2 * 3_600_000;
		store.put(rowB);
		const actingB = desktops.act("b", RUN_B, shotB.id, CLICK);
		await waitFor("b's act parked at the cua exec", () =>
			engine.streamCalls.some((c) => c.includes("cua-driver") && c.includes("click")),
		);
		// The sweep's reap of b queues behind b's parked lane — this
		// claim must still land.
		await desktops.claim("a", RUN_A);
		const shotA = await desktops.screenshot("a");
		expect(shotA.id).toMatch(/^a:/);
		gate.resolve();
		await actingB;
		await Bun.sleep(50);
		expect(
			engine.calls.some((c) => c[0] === "rm" && c.at(-1) === containerNameForDesktop("b")),
		).toBe(false);
		expect(store.get("b")).not.toBeNull();
	});

	test("a missing container with a row is recreated and says state is gone", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		engine.containers.delete(containerNameForDesktop(name));
		const shot = await desktops.screenshot(name);
		expect(shot.id).toMatch(/^d1:/);
		const row = store.get(name)!;
		expect(row.shotSeq).toBe(1);
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(true);
	});

	test("a claim after container loss returns the recreate note — the row stays clean", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		engine.containers.delete(containerNameForDesktop(name));
		const claimed = await desktops.claim(name, RUN_A);
		expect(claimed.note).toContain("previous contents and lease are gone");
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(true);
		expect((store.get(name) as unknown as Record<string, unknown>).note).toBeUndefined();
	});

	test.each(["truncatedRead", "cappedRead"] as const)(
		"a %s screenshot readback is rejected — no audit file, no observation, no sequence burn",
		async (flag) => {
			const engine = fakeEngine();
			const { desktops, store, name, shotsRoot } = await fresh(engine);
			engine.flags[flag] = true;
			await expect(desktops.screenshot(name)).rejects.toThrow(/capped|truncated/);
			const row = store.get(name)!;
			expect(row.lastObsId).toBeNull();
			expect(row.shotSeq).toBe(0);
			const shotsDir = join(shotsRoot, name, "shots");
			expect(existsSync(shotsDir) ? readdirSync(shotsDir) : []).toEqual([]);
			engine.flags[flag] = false;
			const shot = await desktops.screenshot(name);
			expect(shot.id).toMatch(/^d1:1:[0-9a-f-]{36}$/);
		},
	);

	test("an unlabelled container squatting on the name is refused", async () => {
		const engine = fakeEngine({
			containers: [{ name: containerNameForDesktop("d1"), labels: {} }],
		});
		const { desktops } = rig(engine);
		await expect(desktops.allocate("d1")).rejects.toThrow(/not a goblin desktop/);
		await expect(desktops.screenshot("d1")).rejects.toThrow(/not a goblin desktop/);
		expect(engine.containers.has(containerNameForDesktop("d1"))).toBe(true);
	});

	test("the screenshot audit file lands durably under shotsRoot", async () => {
		const engine = fakeEngine();
		const { desktops, name, shotsRoot } = await fresh(engine);
		const shot = await desktops.screenshot(name);
		const createdAt = desktops.get(name)!.createdAt;
		expect(dirname(shot.path)).toBe(join(shotsRoot, name, "shots"));
		// Audit basename: createdAt-seq-uuid.
		expect(basename(shot.path)).toMatch(
			new RegExp(`^${createdAt}-1-${shot.id.split(":")[2]}\\.png$`),
		);
		expect(shot.bytes).toEqual(PNG);
		expect(await Bun.file(shot.path).exists()).toBe(true);
	});

	test("a recreated container continues the shot sequence — no audit clobber", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		const first = await desktops.screenshot(name);
		// The shots dir is shared across a recreate — both frames
		// must survive.
		engine.containers.delete(containerNameForDesktop(name));
		const second = await desktops.screenshot(name);
		expect(second.id).toMatch(/^d1:2:[0-9a-f-]{36}$/);
		expect(second.path).not.toBe(first.path);
		expect(await Bun.file(first.path).exists()).toBe(true);
		expect(await Bun.file(second.path).exists()).toBe(true);
	});

	test("a destroy/re-allocate generation cannot clobber frames or reuse obs ids", async () => {
		// Pin the clock so createdAt collides across the recreation —
		// the uuid alone keeps ids and frames apart.
		const clock = spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
		try {
			const engine = fakeEngine();
			const { desktops, name } = await fresh(engine);
			await desktops.claim(name, RUN_A);
			const first = await desktops.screenshot(name);
			const firstId = first.id;
			const firstCreatedAt = desktops.get(name)!.createdAt;
			await desktops.destroy(name, RUN_A);
			await desktops.allocate(name);
			expect(desktops.get(name)!.createdAt).toBe(firstCreatedAt);
			const second = await desktops.screenshot(name);
			expect(second.id).not.toBe(firstId);
			expect(second.id).toMatch(/^d1:1:[0-9a-f-]{36}$/);
			expect(second.path).not.toBe(first.path);
			expect(await Bun.file(first.path).exists()).toBe(true);
			expect(await Bun.file(second.path).exists()).toBe(true);
			await desktops.claim(name, RUN_A);
			await expect(desktops.act(name, RUN_A, firstId, CLICK)).rejects.toThrow(/fresh screenshot/);
			await desktops.act(name, RUN_A, second.id, CLICK);
		} finally {
			clock.mockRestore();
		}
	});

	test("launch refuses flag-shaped and non-web urls before any exec", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		// A refused url is validation, not dispatch — the observation
		// is not consumed, so the same id binds each attempt.
		for (const url of [
			"--remote-debugging-port=9222",
			"--load-extension=/x",
			"--user-data-dir=/tmp/x",
			"--gpu-launcher=sh -c id",
			"javascript:alert(1)",
			"chrome://flags",
			"https://example.com/a b",
		]) {
			await expect(
				desktops.act(name, RUN_A, shot.id, {
					kind: "launch",
					app: "chromium",
					url,
				}),
			).rejects.toThrow(/not allowed/);
		}
		expect(engine.execCalls.some((a) => a.includes("goblin-launch"))).toBe(false);
	});

	test("a cua-driver timeout is a transient desktop boundary error", async () => {
		const engine = fakeEngine({ failCuaTimeout: true });
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		const err = await desktops.act(name, RUN_A, shot.id, CLICK).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DesktopError);
		expect(err).toMatchObject({ boundary: "desktop", kind: "transient" });
	});

	test("an export probe that times out is not reported as a wrong file shape", async () => {
		const engine = fakeEngine({ failCuaTimeout: true });
		const { desktops, name } = await fresh(engine);
		const err = await desktops.catFile(name, "/home/desk/f.bin").catch((e: unknown) => e);
		expect(err).toBeInstanceOf(DesktopError);
		expect((err as Error).message).toContain("did not answer in time");
		expect(err).toMatchObject({ kind: "transient" });
	});

	test("early stdout close does not cancel the timeout while process exit is stalled", async () => {
		const engine = fakeEngine({ stallCuaExitAfterStdout: true });
		const { desktops } = rig(engine, undefined, 20);
		await desktops.allocate("d1");
		await desktops.claim("d1", RUN_A);
		const shot = await desktops.screenshot("d1");
		await expect(desktops.act("d1", RUN_A, shot.id, CLICK)).rejects.toThrow(/timed out/);
	});

	test("a failed dispatch consumes its observation — input is never replayed", async () => {
		const lines: Record<string, unknown>[] = [];
		setLogFile("capture");
		setLogWriter((_path, line) => {
			lines.push(JSON.parse(line) as Record<string, unknown>);
		});
		try {
			const engine = fakeEngine({ failCua: true });
			const { desktops, name } = await fresh(engine);
			await desktops.claim(name, RUN_A);
			const shot = await desktops.screenshot(name);
			const err = await desktops.act(name, RUN_A, shot.id, CLICK).then(
				() => {
					throw new Error("unreachable");
				},
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(DesktopError);
			expect((err as Error).message).toMatch(/may have partially run.*fresh screenshot/s);
			// The dispatch error rides as the cause for debugging.
			expect((err as Error).cause).toBeInstanceOf(DesktopError);
			// The obs burned with the attempt; the same id cannot retry.
			await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/fresh screenshot/);
			const logged = lines.find((l) => l.msg === "desktop act failed");
			expect(logged).toMatchObject({
				desktop: name,
				holder: "run a",
				obs: shot.id,
				action: "cua:click",
			});
			expect(typeof logged?.ms).toBe("number");
		} finally {
			setLogWriter(null);
			setLogFile(null);
		}
	});

	test("a driver error reported on stdout survives into the act diagnostic", async () => {
		const lines: Record<string, unknown>[] = [];
		setLogFile("capture");
		setLogWriter((_path, line) => {
			lines.push(JSON.parse(line) as Record<string, unknown>);
		});
		try {
			const diag = "target_required: pass scope desktop or a window target";
			const engine = fakeEngine({ failCuaStdout: JSON.stringify({ error: diag }) });
			const { desktops, name } = await fresh(engine);
			await desktops.claim(name, RUN_A);
			const shot = await desktops.screenshot(name);
			const err = await desktops.act(name, RUN_A, shot.id, CLICK).then(
				() => {
					throw new Error("unreachable");
				},
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(DesktopError);
			expect((err as Error).cause).toBeInstanceOf(DesktopError);
			expect((err as Error).cause).toMatchObject({ message: expect.stringContaining(diag) });
			await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/fresh screenshot/);
			const logged = lines.find((l) => l.msg === "desktop act failed");
			expect(logged).toMatchObject({ desktop: name, action: "cua:click" });
			const engine2 = fakeEngine({ failCuaStdout: `${diag}\n` });
			const { desktops: d2, name: n2 } = await fresh(engine2);
			await d2.claim(n2, RUN_A);
			const shot2 = await d2.screenshot(n2);
			const err2 = await d2.act(n2, RUN_A, shot2.id, CLICK).catch((e: unknown) => e);
			expect((err2 as Error).cause).toMatchObject({
				message: expect.stringContaining(diag),
			});
		} finally {
			setLogWriter(null);
			setLogFile(null);
		}
	});

	test("a release issued during an in-flight act waits for the lane and sticks", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine({ execGate: gate.promise });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		const acting = desktops.act(name, RUN_A, shot.id, CLICK);
		// The release queues behind the act inside the lane instead of
		// read-modify-writing a stale row underneath it.
		const releasing = desktops.release(name, RUN_A);
		gate.resolve();
		await acting;
		await releasing;
		expect(store.get(name)!.leaseKind).toBeNull();
		expect(store.get(name)!.leaseExpiresAt).toBeNull();
	});

	test("invalid image refs are refused before any podman call", async () => {
		const engine = fakeEngine();
		const { desktops } = rig(engine);
		await expect(desktops.allocate("d1", { image: "-bad" })).rejects.toThrow(
			/invalid desktop image/,
		);
		await expect(desktops.allocate("d1", { image: "x;rm -rf /" })).rejects.toThrow(
			/invalid desktop image/,
		);
		expect(engine.calls.length).toBe(0);
	});

	test("import onto an existing directory refuses before cp or chown", async () => {
		const engine = fakeEngine({ existingDirs: new Set(["/home/desk"]) });
		const { desktops, name } = await fresh(engine);
		const host = join(mkdtempSync(join(tmpdir(), "goblin-desk-seed-")), "f.bin");
		writeFileSync(host, "x");
		await expect(desktops.cpIn(name, host, "/home/desk")).rejects.toThrow(/non-regular/);
		expect(engine.calls.some((c) => c[0] === "cp")).toBe(false);
		expect(engine.execCalls.some((c) => c.includes("-R"))).toBe(false);
		await expect(desktops.cpIn(name, host, "relative/path")).rejects.toThrow(/absolute file path/);
		await expect(desktops.cpIn(name, host, "/home/desk/")).rejects.toThrow(/absolute file path/);
	});

	test("import lands as the desk user — root only stages the bytes", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		const host = join(mkdtempSync(join(tmpdir(), "goblin-desk-seed-")), "f.bin");
		writeFileSync(host, "x");
		await desktops.cpIn(name, host, "/home/desk/inbox/subagents/1/f.bin");
		// podman cp targets a goblin-chosen stage path, never the dest.
		const cp = engine.calls.find((c) => c[0] === "cp");
		expect(cp).toBeDefined();
		expect(cp![2]).toMatch(new RegExp(`^${containerNameForDesktop(name)}:/run/goblin-import/imp-`));
		// The stage dir is created by root (no -u) and the staged file
		// is made desk-readable before the desk-side copy.
		const stageMk = engine.execCalls.find(
			(c) => c.includes("mkdir") && c.at(-1) === "/run/goblin-import",
		);
		expect(stageMk).toBeDefined();
		expect(stageMk).not.toContain("-u");
		const chmod = engine.execCalls.find((c) => c.includes("chmod"));
		expect(chmod).toBeDefined();
		expect(chmod).not.toContain("-u");
		// The destination write ran as desk, stage → dest.
		const deskCp = engine.execCalls.find((c) => c.includes("cp"));
		expect(deskCp).toBeDefined();
		expect(deskCp![deskCp!.indexOf("-u") + 1]).toBe("desk");
		expect(deskCp!.at(-1)).toBe("/home/desk/inbox/subagents/1/f.bin");
		expect(engine.execCalls.indexOf(chmod!) < engine.execCalls.indexOf(deskCp!)).toBe(true);
		// No chown anywhere — desk's own cp creates the file desk-owned.
		expect(engine.execCalls.some((c) => c.join(" ").includes("chown"))).toBe(false);
		// The staged file is cleaned up by a root rm.
		const rm = engine.execCalls.find(
			(c) => c.includes("rm") && c.at(-1)?.startsWith("/run/goblin-import/imp-"),
		);
		expect(rm).toBeDefined();
		expect(rm).not.toContain("-u");
	});

	test("import into a root-owned directory fails — desk cannot write it", async () => {
		const engine = fakeEngine({ rootDirs: new Set(["/etc"]) });
		const { desktops, name } = await fresh(engine);
		const host = join(mkdtempSync(join(tmpdir(), "goblin-desk-seed-")), "f.bin");
		writeFileSync(host, "x");
		await expect(desktops.cpIn(name, host, "/etc/f.bin")).rejects.toThrow(/could not import/);
		const deskCp = engine.execCalls.find((c) => c.includes("cp"));
		expect(deskCp).toBeDefined();
		expect(deskCp![deskCp!.indexOf("-u") + 1]).toBe("desk");
		const rm = engine.execCalls.find(
			(c) => c.includes("rm") && c.at(-1)?.startsWith("/run/goblin-import/imp-"),
		);
		expect(rm).toBeDefined();
	});
});

// The stale listing runs outside any lane; a reap verdict re-read
// inside the victim's lane must not kill a row whose in-flight op
// landed activity/lease between listing and verdict.
describe("idle sweep vs in-flight lane op", () => {
	function deadline<T>(p: Promise<T>, what: string, ms = 2000): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`deadline: ${what}`)), ms);
		});
		return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
	}

	async function staleRace<T>(
		engine: ReturnType<typeof fakeEngine>,
		op: (desktops: Desktops) => Promise<T>,
		check: (outcome: {
			engine: ReturnType<typeof fakeEngine>;
			row: DesktopRow;
			containerName: string;
			containerObj: FakeContainer;
			result: T;
		}) => void,
	): Promise<void> {
		const inspectEntered = Promise.withResolvers<void>();
		const inspectGate = Promise.withResolvers<void>();
		const sweepListed = Promise.withResolvers<void>();
		const { store, desktops } = rig(engine, { idleHours: 1 });
		let inFlight: Promise<T> | undefined;
		let sweeping: Promise<void> | undefined;
		try {
			await desktops.allocate("a");
			await desktops.allocate("b");
			const aged = store.get("a")!;
			aged.lastUsedAt = Date.now() - 2 * 3_600_000;
			store.put(aged);
			const containerName = aged.container;
			const containerObj = engine.containers.get(containerName)!;

			// The in-flight op parks at its first inspect of a; the
			// sweep's stale listing races the parked op's resume.
			const origInspect = engine.podman.inspect.bind(engine.podman);
			let firstInspect = true;
			engine.podman.inspect = async (name: string, conv?: string) => {
				if (name === containerName && firstInspect) {
					firstInspect = false;
					inspectEntered.resolve();
					await inspectGate.promise;
				}
				return origInspect(name, conv);
			};
			const origStale = store.staleBefore.bind(store);
			store.staleBefore = (cutoffMs: number, excludeName: string) => {
				const rows = origStale(cutoffMs, excludeName);
				if (excludeName === "b" && rows.some((r) => r.name === "a")) {
					sweepListed.resolve();
				}
				return rows;
			};

			inFlight = op(desktops);
			await deadline(inspectEntered.promise, "in-flight op entered inspect");
			sweeping = desktops.reserve("b", true);
			await deadline(sweepListed.promise, "sweep listed stale a");
			inspectGate.resolve();
			const result = await deadline(inFlight, "in-flight op settled");
			await deadline(sweeping, "reserve settled");

			const row = store.get("a");
			expect(row).not.toBeNull();
			expect(engine.calls.some((c) => c[0] === "rm" && c.at(-1) === containerName)).toBe(false);
			expect(engine.containers.get(containerName)).toBe(containerObj);
			expect(row!.lastUsedAt).toBeGreaterThan(Date.now() - 3_600_000);
			check({ engine, row: row!, containerName, containerObj, result });
		} finally {
			inspectEntered.resolve();
			inspectGate.resolve();
			sweepListed.resolve();
			try {
				await deadline(Promise.allSettled([inFlight, sweeping]), "race cleanup settled");
			} finally {
				store.close();
			}
		}
	}

	test("an in-flight claim wins over another desktop's reap sweep", async () => {
		const engine = fakeEngine();
		await staleRace(
			engine,
			(desktops) => desktops.claim("a", RUN_A),
			({ row }) => {
				expect(row.leaseKind).toBe("run");
				expect(row.leaseId).toBe("a");
				expect(row.leaseExpiresAt!).toBeGreaterThan(Date.now());
			},
		);
	});

	test("an in-flight observation refreshes a stale row before the reap verdict", async () => {
		const engine = fakeEngine();
		await staleRace(
			engine,
			(desktops) => desktops.screenshot("a"),
			({ row, result }) => {
				expect(row.leaseKind).toBeNull();
				expect(result.id).toMatch(/^a:1:[0-9a-f-]{36}$/);
				expect(result.bytes.length).toBeGreaterThan(0);
			},
		);
	});
});

describe("desktops shutdown", () => {
	test("close() releases the store handle", () => {
		const store = openDesktops(tmpdb());
		const desktops = makeDesktops({
			podman: fakeEngine().podman,
			store,
			config: () => ({ ...desktopsConfigSchema.parse({}), image: IMAGE }),
		});
		desktops.close();
		expect(() => store.list()).toThrow();
	});
});

describe("fail-closed desktop network", () => {
	// Row intent on + container attached — setNetwork(false) must run
	// its own verifies.
	async function attached(name: string, engine: ReturnType<typeof fakeEngine>) {
		const { store, desktops } = rig(engine);
		await desktops.allocate(name);
		engine.containers.get(containerNameForDesktop(name))!.networks.add(NETWORK);
		const row = store.get(name)!;
		row.network = true;
		store.put(row);
		return { store, desktops };
	}

	test("an unverifiable confirming inspect removes the container and keeps the row offline", async () => {
		const name = "d1";
		const engine = fakeEngine();
		const { store, desktops } = await attached(name, engine);
		// +4 = the post-disconnect confirmation inspect; three earlier
		// ones already ran.
		engine.flags.failInspectFrom = engine.flags.inspectCalls + 4;
		await expect(desktops.setNetwork(name, false)).rejects.toThrow(
			/could not be inspected.*container was removed/s,
		);
		// The disconnect ran first — rm is the fail-closed verdict.
		const calls = engine.calls;
		const disconnect = calls.findLastIndex((a) => a[0] === "network" && a[1] === "disconnect");
		const rm = calls.findLastIndex((a) => a[0] === "rm");
		expect(disconnect).toBeGreaterThanOrEqual(0);
		expect(rm).toBeGreaterThan(disconnect);
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(false);
		expect(store.get(name)?.network).toBe(false);
	});

	test("an unverifiable initial inspect removes the container and keeps the row", async () => {
		const name = "d1";
		const engine = fakeEngine();
		const { store, desktops } = rig(engine);
		await desktops.allocate(name);
		// +2 = the applyNetwork inspect inside claim's reconcile.
		engine.containers.get(containerNameForDesktop(name))!.networks.add(NETWORK);
		engine.flags.failInspectFrom = engine.flags.inspectCalls + 2;
		await expect(desktops.claim(name, RUN_A)).rejects.toThrow(
			/could not be inspected.*container was removed/s,
		);
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(false);
		expect(store.get(name)?.network).toBe(false);
	});

	test("a failed disconnect removes the container and keeps the row offline", async () => {
		const name = "d1";
		const engine = fakeEngine();
		const { store, desktops } = await attached(name, engine);
		engine.flags.failDisconnect = true;
		await expect(desktops.setNetwork(name, false)).rejects.toThrow(
			/disconnect failed.*container was removed/s,
		);
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(false);
		expect(store.get(name)?.network).toBe(false);
	});

	test("a failed fail-closed removal surfaces the rm error and keeps the row", async () => {
		const name = "d1";
		const engine = fakeEngine();
		const { store, desktops } = await attached(name, engine);
		engine.flags.failInspectFrom = engine.flags.inspectCalls + 4;
		engine.flags.failRm = true;
		await expect(desktops.setNetwork(name, false)).rejects.toThrow(
			/could not be inspected.*could not be removed.*rm wedged/s,
		);
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(true);
		expect(store.get(name)?.network).toBe(false);
		engine.flags.failInspectFrom = undefined;
		engine.flags.failRm = false;
		await desktops.screenshot(name);
		expect(engine.containers.get(containerNameForDesktop(name))!.networks.has(NETWORK)).toBe(false);
	});

	test("a dropped desktop keeps its row and the next call recreates it offline", async () => {
		const name = "d1";
		const engine = fakeEngine();
		const { store, desktops } = await attached(name, engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		await desktops.reserve(name, true);
		const before = store.get(name)!;
		expect(before.lastObsId).not.toBeNull();
		engine.flags.failDisconnect = true;
		await expect(desktops.setNetwork(name, false)).rejects.toThrow(
			/disconnect failed.*container was removed.*recreates it with the network off/s,
		);
		const kept = store.get(name)!;
		expect(kept).toMatchObject({
			image: before.image,
			network: false,
			reserved: true,
			createdAt: before.createdAt,
			shotSeq: before.shotSeq,
			lastObsId: null,
			lastObsHash: null,
			leaseKind: null,
			leaseId: null,
			leaseExpiresAt: null,
		});
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(false);
		engine.flags.failDisconnect = false;
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/no live lease/);
		const after = store.get(name)!;
		expect(engine.containers.get(containerNameForDesktop(name))!.networks.has(NETWORK)).toBe(false);
		expect(after).toMatchObject({
			image: before.image,
			network: false,
			reserved: true,
			createdAt: before.createdAt,
			shotSeq: before.shotSeq,
			leaseKind: null,
			leaseId: null,
			leaseExpiresAt: null,
			lastObsId: null,
		});
		await desktops.claim(name, RUN_A);
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/fresh screenshot/);
		const next = await desktops.screenshot(name);
		expect(next.id).toMatch(new RegExp(`^d1:${before.shotSeq + 1}:`));
	});

	test("a recreate whose network apply fails again still keeps the row", async () => {
		const name = "d1";
		const engine = fakeEngine();
		const { store, desktops } = await attached(name, engine);
		await desktops.reserve(name, true);
		const before = store.get(name)!;
		engine.flags.failDisconnect = true;
		await expect(desktops.setNetwork(name, false)).rejects.toThrow(/container was removed/);
		await expect(desktops.claim(name, RUN_A)).rejects.toThrow(
			/disconnect failed.*container was removed/s,
		);
		expect(engine.calls.filter((c) => c[0] === "run").length).toBe(2);
		expect(engine.containers.has(containerNameForDesktop(name))).toBe(false);
		expect(store.get(name)).toMatchObject({
			network: false,
			reserved: true,
			createdAt: before.createdAt,
			shotSeq: before.shotSeq,
		});
		engine.flags.failDisconnect = false;
		const claimed = await desktops.claim(name, RUN_A);
		expect(claimed.note).toContain("recreated fresh");
		expect(claimed.network).toBe(false);
		expect(engine.containers.get(containerNameForDesktop(name))!.networks.has(NETWORK)).toBe(false);
	});

	test("a dropped desktop under a lease can be destroyed by anyone", async () => {
		const name = "d1";
		const engine = fakeEngine();
		const { store, desktops } = await attached(name, engine);
		await desktops.claim(name, RUN_A);
		engine.flags.failDisconnect = true;
		await expect(desktops.setNetwork(name, false)).rejects.toThrow(/container was removed/);
		await desktops.destroy(name, { kind: "operator" });
		expect(store.get(name)).toBeNull();
	});

	test("a drop during allocate leaves no row — there was none to keep", async () => {
		const engine = fakeEngine();
		const { store, desktops } = rig(engine);
		engine.flags.failDisconnect = true;
		const err = await desktops.allocate("d1").catch((e: unknown) => e);
		expect((err as Error).message).toMatch(/container was removed$/);
		expect(store.get("d1")).toBeNull();
		expect(engine.containers.has(containerNameForDesktop("d1"))).toBe(false);
	});
});

describe("network off survives a restart", () => {
	test("a restart between the disconnect and its record does not put the desktop back online", async () => {
		const engine = fakeEngine();
		const dbPath = tmpdb();
		const root = mkdtempSync(join(tmpdir(), "goblin-desk-shots-"));
		const mk = () =>
			makeDesktops({
				podman: engine.podman,
				store: openDesktops(dbPath),
				config: () => ({ ...desktopsConfigSchema.parse({}), image: IMAGE }),
				shotsRoot: root,
				networkName: NETWORK,
			});
		const d1 = mk();
		await d1.allocate("a");
		await d1.setNetwork("a", true);
		engine.flags.hangDisconnect = true;
		void d1.setNetwork("a", false);
		const guest = engine.containers.get(containerNameForDesktop("a"))!;
		await waitFor("the disconnect landed", () => !guest.networks.has(NETWORK));
		engine.flags.hangDisconnect = false;

		await mk().claim("a", RUN_A);

		expect(guest.networks.has(NETWORK)).toBe(false);
	});
});

describe("a desktop whose creation was cut", () => {
	const never = <T>(): Promise<T> => new Promise<T>(() => {});

	async function cut(at: "create" | "networkDisconnect", max = 1) {
		const engine = fakeEngine();
		const { desktops, store } = rig(engine, { max });
		const real = { create: engine.podman.create, networkDisconnect: engine.podman.networkDisconnect };
		const reached = new Promise<void>((resolve) => {
			engine.podman[at] = () => {
				resolve();
				return never();
			};
		});
		void desktops.allocate("d1");
		await reached;
		Object.assign(engine.podman, real);
		const next = makeDesktops({
			podman: engine.podman,
			store,
			config: () => ({ ...desktopsConfigSchema.parse({}), image: IMAGE, max }),
			shotsRoot: mkdtempSync(join(tmpdir(), "goblin-desk-shots-")),
			networkName: NETWORK,
		});
		return { engine, store, desktops: next, guest: () => engine.containers.get(containerNameForDesktop("d1")) };
	}

	for (const call of ["allocate", "claim"] as const) {
		test(`comes back with its network off on ${call}`, async () => {
			const { desktops, guest } = await cut("networkDisconnect");
			expect(guest()!.networks.has(NETWORK)).toBe(true);

			if (call === "allocate") await desktops.allocate("d1");
			else await desktops.claim("d1", RUN_A);

			expect(guest()!.networks.has(NETWORK)).toBe(false);
			expect(desktops.get("d1")!.network).toBe(false);
			expect(desktops.list().map((row) => row.name)).toEqual(["d1"]);
			await expect(desktops.allocate("d1")).rejects.toThrow(/already exists/);
		});
	}

	test("holds its place in the pool while its container exists, and can be destroyed", async () => {
		const { desktops, guest } = await cut("networkDisconnect");

		await expect(desktops.allocate("d2")).rejects.toThrow(/pool is full.*d1/s);
		await desktops.destroy("d1", RUN_A);
		expect(guest()).toBeUndefined();
		await desktops.allocate("d2");

		expect(desktops.list().map((row) => row.name)).toEqual(["d2"]);
	});

	test("is no desktop when its container never appeared", async () => {
		const { desktops } = await cut("create");

		expect(desktops.list()).toEqual([]);
		expect(desktops.get("d1")).toBeNull();
		await expect(desktops.claim("d1", RUN_A)).rejects.toThrow(/no desktop named d1/);
		await expect(desktops.reserve("d1", true)).rejects.toThrow(/no desktop named d1/);
		await expect(desktops.destroy("d1", RUN_A)).rejects.toThrow(/no desktop named d1/);
		await desktops.allocate("d2");

		expect(desktops.list().map((row) => row.name)).toEqual(["d2"]);
		await expect(desktops.allocate("d1")).rejects.toThrow(/pool is full/);
	});

	test("is made as new by the next allocate when its container never appeared", async () => {
		const { desktops, guest } = await cut("create");

		const { note } = await desktops.allocate("d1");

		expect(note).toBe("created a new desktop (network off)");
		expect(guest()!.networks.has(NETWORK)).toBe(false);
		expect(desktops.list().map((row) => row.name)).toEqual(["d1"]);
	});
});

describe("observation id persistence", () => {
	test("lastObsId survives a store reopen — act still binds after a restart", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const dbPath = tmpdb();
		const root = mkdtempSync(join(tmpdir(), "goblin-desk-shots-"));
		const mk = () =>
			makeDesktops({
				podman: engine.podman,
				store: openDesktops(dbPath),
				config: () => ({ ...desktopsConfigSchema.parse({}), image: IMAGE }),
				shotsRoot: root,
				networkName: NETWORK,
			});
		const d1 = mk();
		await d1.allocate("a");
		await d1.claim("a", RUN_A);
		const shot = await d1.screenshot("a");
		// A fresh owner on the same db — the goblin-restart shape.
		const d2 = mk();
		expect(d2.get("a")!.lastObsId).toBe(shot.id);
		// bootGen persists too — the reopened owner must not bind the
		// recorded frame to a different boot.
		expect(d2.get("a")!.bootGen).not.toBeNull();
		await d2.act("a", RUN_A, shot.id, CLICK);
	});
});

describe("observation lifetime", () => {
	test("a newer observation of either kind retires an unused older one", async () => {
		const { desktops, store, name } = await fresh(fakeEngine({ varyFrames: true }));
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		const state = await desktops.inspect(name);
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/stale/);
		const newest = await desktops.screenshot(name);
		await expect(desktops.act(name, RUN_A, state.id, CLICK)).rejects.toThrow(/stale/);
		expect([shot.id, state.id, newest.id].map((id) => id.split(":").slice(0, 2))).toEqual([
			[name, "1"],
			[name, "2"],
			[name, "3"],
		]);
		expect(basename(shot.path)).toBe(`${store.get(name)!.createdAt}-1-${shot.id.split(":")[2]}.png`);
		await desktops.act(name, RUN_A, newest.id, CLICK);
	});

	test("the used observation and the renewed lease are stored in one write before input is sent", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine({ execGate: gate.promise });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		const short = Date.now() + 5_000;
		store.put({ ...store.get(name)!, leaseExpiresAt: short });
		const writes: Array<{ used: boolean; renewed: boolean }> = [];
		const put = store.put.bind(store);
		store.put = (row) => {
			writes.push({ used: row.lastObsUsed, renewed: row.leaseExpiresAt !== short });
			put(row);
		};
		const acting = desktops.act(name, RUN_A, shot.id, CLICK);
		await waitFor("the act parked at the driver", () => engine.streamCalls.some((c) => c.includes("click")));

		expect(writes).toEqual([
			{ used: false, renewed: false },
			{ used: true, renewed: true },
		]);
		expect(store.get(name)).toMatchObject({ lastObsId: shot.id, lastObsUsed: true });
		gate.resolve();
		await acting;
		expect(writes).toHaveLength(2);
	});

	test("a used observation and the action it carried are still remembered after a restart", async () => {
		const engine = fakeEngine();
		const dbPath = tmpdb();
		const shotsRoot = mkdtempSync(join(tmpdir(), "goblin-desk-shots-"));
		const open = () =>
			makeDesktops({
				podman: engine.podman,
				store: openDesktops(dbPath),
				config: () => ({ ...desktopsConfigSchema.parse({}), image: IMAGE }),
				shotsRoot,
				networkName: NETWORK,
			});
		const before = open();
		await before.allocate("a");
		await before.claim("a", RUN_A);
		const shot = await before.screenshot("a");
		await before.act("a", RUN_A, shot.id, CLICK);
		before.close();

		const after = open();
		await expect(after.act("a", RUN_A, shot.id, CLICK)).rejects.toThrow(/stale/);
		const same = await after.screenshot("a");
		await expect(after.act("a", RUN_A, same.id, CLICK)).rejects.toThrow(/identical action/);
		after.close();
	});

	test("a hand-off passes the unused observation to the new holder", async () => {
		const { desktops, name } = await fresh(fakeEngine());
		await desktops.claim(name, RUN_A);
		const shot = await desktops.screenshot(name);
		await desktops.handoff(name, RUN_A, RUN_B);
		await expect(desktops.act(name, RUN_A, shot.id, CLICK)).rejects.toThrow(/controlled by run b/);
		await desktops.act(name, RUN_B, shot.id, CLICK);
	});

	test("inspect compares the window picture when there is one, not the rest of the state", async () => {
		let state = { screenshot: "one", tick: 1 };
		const { desktops, name } = await fresh(fakeEngine({ windowState: () => state }));
		await desktops.claim(name, RUN_A);
		await desktops.act(name, RUN_A, (await desktops.inspect(name)).id, CLICK);

		state = { screenshot: "one", tick: 2 };
		const samePicture = await desktops.inspect(name);
		await expect(desktops.act(name, RUN_A, samePicture.id, CLICK)).rejects.toThrow(/identical action/);

		state = { screenshot: "two", tick: 2 };
		await desktops.act(name, RUN_A, (await desktops.inspect(name)).id, CLICK);
	});

	test.each(["stopped", "rebooted"] as const)("a %s desktop forgets the last action with the frame", async (how) => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, RUN_A);
		await desktops.act(name, RUN_A, (await desktops.screenshot(name)).id, CLICK);
		const container = engine.containers.get(containerNameForDesktop(name))!;
		if (how === "stopped") container.running = false;
		else container.startedAt = "boot-elsewhere";

		const shot = await desktops.screenshot(name);

		expect(store.get(name)).toMatchObject({ shotSeq: 2, lastActSig: null, lastActFrameHash: null });
		await desktops.act(name, RUN_A, shot.id, CLICK);
	});

	test("a failed network-off clears the observation and the last action but keeps the sequence", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		await desktops.setNetwork(name, true);
		await desktops.claim(name, RUN_A);
		await desktops.act(name, RUN_A, (await desktops.screenshot(name)).id, CLICK);
		engine.flags.failDisconnect = true;

		await expect(desktops.setNetwork(name, false)).rejects.toThrow(/disconnect failed/);

		expect(store.get(name)).toMatchObject({
			lastObsId: null,
			lastObsUsed: false,
			lastObsHash: null,
			lastActSig: null,
			lastActFrameHash: null,
			shotSeq: 1,
		});
	});
});

describe("desktops store contention", () => {
	// openDesktops shares the one state file with the other stores — a
	// foreign write lock (an operator's sqlite3 session, a checkpoint)
	// must be waited out via busy_timeout before failing loud, not
	// failed instantly like bun:sqlite's pragma-less default.
	test("a foreign write lock is waited out, not failed instantly", () => {
		const dbPath = tmpdb();
		const store = openDesktops(dbPath);
		const row: DesktopRow = {
			name: "d1",
			container: "goblin-desktop-d1",
			image: IMAGE,
			network: false,
			reserved: false,
			leaseKind: null,
			leaseId: null,
			leaseExpiresAt: null,
			lastObsId: null,
			lastObsUsed: false,
			lastObsHash: null,
			lastActSig: null,
			lastActFrameHash: null,
			bootGen: null,
			shotSeq: 0,
			createdAt: 1,
			lastUsedAt: 1,
		};
		// A foreign writer holds the file's write lock.
		const foreign = new Database(dbPath);
		foreign.run("BEGIN IMMEDIATE");
		const start = Date.now();
		expect(() => store.put(row)).toThrow();
		// The busy wait must happen before the loud failure — WAL leaves
		// only foreign writers as contention, and in-process nothing
		// releases the lock, so the wait runs to its full 2s budget. The
		// pragma-less default throws in the first milliseconds.
		expect(Date.now() - start).toBeGreaterThanOrEqual(1_000);
		foreign.run("ROLLBACK");
		foreign.close();
		// The lock released, the write lands.
		store.put(row);
		expect(store.get("d1")!.createdAt).toBe(1);
		store.close();
	});
});

describe("operator control and the live view", () => {
	const CHILD: LeaseHolder = { kind: "conversation", id: "app/child" };
	const OPERATOR: LeaseHolder = { kind: "operator" };

	test("taking control moves a child's lease to the operator and burns its observation", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, CHILD);
		const shot = await desktops.screenshot(name);

		const row = await desktops.takeControl(name);

		expect(row.leaseKind).toBe("operator");
		expect(store.get(name)!.lastObsUsed).toBe(true);
		await expect(desktops.claim(name, CHILD)).rejects.toThrow(/controlled by operator/);
		await expect(desktops.act(name, CHILD, shot.id, CLICK)).rejects.toThrow(/controlled by operator/);

		await desktops.release(name, OPERATOR);
		await desktops.claim(name, CHILD);
		await expect(desktops.act(name, CHILD, shot.id, CLICK)).rejects.toThrow(/stale/);
		const fresher = await desktops.screenshot(name);
		await desktops.act(name, CHILD, fresher.id, CLICK);
	});

	test("an act already dispatched finishes before the takeover lands, and the next one is refused", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine({ execGate: gate.promise, varyFrames: true });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, CHILD);
		const shot = await desktops.screenshot(name);
		const acting = desktops.act(name, CHILD, shot.id, CLICK);
		await waitFor("the child's act parked at the cua exec", () =>
			engine.streamCalls.some((c) => c.includes("cua-driver") && c.includes("click")),
		);

		let taken = false;
		const taking = desktops.takeControl(name).then(() => {
			taken = true;
		});
		await Bun.sleep(30);
		expect(taken).toBe(false);
		expect(store.get(name)!.leaseKind).toBe("conversation");

		gate.resolve();
		await acting;
		await taking;
		expect(store.get(name)!.leaseKind).toBe("operator");
		await expect(desktops.screenshot(name).then((next) => desktops.act(name, CHILD, next.id, CLICK))).rejects.toThrow(
			/controlled by operator/,
		);
	});

	test.each([
		["is handed back", async (desktops: Desktops, _store: ReturnType<typeof openDesktops>, name: string) => desktops.release(name, OPERATOR)],
		["runs out", async (_desktops: Desktops, store: ReturnType<typeof openDesktops>, name: string) => store.put({ ...store.get(name)!, leaseExpiresAt: 1 })],
	])("a frame taken while the operator drove cannot be acted on once control %s", async (_how, end) => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, store, name } = await fresh(engine);
		await desktops.takeControl(name);
		const during = await desktops.screenshot(name);

		await end(desktops, store, name);
		await desktops.claim(name, CHILD);

		await expect(desktops.act(name, CHILD, during.id, CLICK)).rejects.toThrow(/stale/);
		const after = await desktops.screenshot(name);
		await desktops.act(name, CHILD, after.id, CLICK);
	});

	test("takeControl calls liftLock before taking the lease, and a liftLock failure does not block it", async () => {
		const engine = fakeEngine();
		const calls: string[] = [];
		const leaseAtLift: Array<string | null> = [];
		let failLift = false;
		let storeRef: ReturnType<typeof openDesktops> | undefined;
		const { desktops, store } = rig(engine, undefined, undefined, async (name) => {
			calls.push(name);
			leaseAtLift.push(storeRef?.get(name)?.leaseKind ?? null);
			if (failLift) throw new Error("lift failed");
		});
		storeRef = store;
		await desktops.allocate("d1");
		await desktops.claim("d1", CHILD);
		const row = await desktops.takeControl("d1");
		expect(calls).toEqual(["d1"]);
		expect(leaseAtLift).toEqual(["conversation"]);
		expect(row.leaseKind).toBe("operator");
		await desktops.release("d1", OPERATOR);
		await desktops.claim("d1", CHILD);
		failLift = true;
		await expect(desktops.takeControl("d1")).resolves.toMatchObject({ leaseKind: "operator" });
		expect(calls).toEqual(["d1", "d1"]);
		expect(store.get("d1")!.leaseKind).toBe("operator");
	});

	test("a view stream runs view-only x11vnc as the desk user on the session display", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);

		const stream = await desktops.openLiveView(name, "view");

		const args = engine.streamCalls.at(-1)!;
		expect(args.slice(0, 2)).toEqual(["exec", "-i"]);
		expect(args).toContain("desk");
		expect(args).toContain("DISPLAY=:99");
		expect(args).toContain(containerNameForDesktop(name));
		expect(args.slice(-3)).toEqual(["socat", "STDIO", "EXEC:setpriv --pdeathsig KILL x11vnc -inetd -nopw -q -viewonly -nosel"]);
		stream.kill();
		expect(await stream.exited).toEqual({ exitCode: null, stderr: "" });
	});

	test("renewing control extends only a lease the operator still holds", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		const start = Date.now();
		await desktops.takeControl(name, start);

		await desktops.renewControl(name, start + 60_000);
		expect(store.get(name)!.leaseExpiresAt).toBe(start + 60_000 + 10 * 60_000);

		await desktops.release(name, OPERATOR);
		await expect(desktops.renewControl(name, start + 120_000)).rejects.toThrow(DesktopLeaseError);
		expect(store.get(name)!.leaseKind).toBeNull();

		await desktops.claim(name, CHILD);
		await expect(desktops.renewControl(name)).rejects.toThrow(/no longer controls/);
		expect(store.get(name)!.leaseKind).toBe("conversation");
	});

	test("a control stream needs the operator's live lease", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, CHILD);

		await expect(desktops.openLiveView(name, "control")).rejects.toThrow(DesktopLeaseError);
		expect(engine.streamCalls).toHaveLength(0);

		await desktops.takeControl(name);
		const stream = await desktops.openLiveView(name, "control");
		expect(engine.streamCalls.at(-1)!.at(-1)).toBe("EXEC:setpriv --pdeathsig KILL x11vnc -inetd -nopw -q");
		stream.kill();

		await desktops.release(name, OPERATOR);
		await expect(desktops.openLiveView(name, "control")).rejects.toThrow(/take control first/);
	});
});

describe("desktop pool keeps what it was asked", () => {
	const CHILD: LeaseHolder = { kind: "conversation", id: "app/child" };
	const OPERATOR: LeaseHolder = { kind: "operator" };
	const ours = (name: string) => ({ "goblin.desktop": "1", "goblin.desktop.name": name });
	const container = containerNameForDesktop("d1");
	const runArgs = (engine: ReturnType<typeof fakeEngine>) => engine.calls.find((c) => c[0] === "run")!;

	test("allocate runs the asked image under the configured limits and refuses a name already taken", async () => {
		const engine = fakeEngine();
		const { desktops } = rig(engine, { image: "localhost/other:1", memory: "3g", cpus: 3, pids: 333 });

		await desktops.allocate("d1", { image: IMAGE });

		const run = runArgs(engine);
		expect(run).toContain(IMAGE);
		expect(run).not.toContain("localhost/other:1");
		for (const [flag, value] of [["--memory", "3g"], ["--cpus", "3"], ["--pids-limit", "333"]]) {
			expect(run[run.indexOf(flag!) + 1]).toBe(value!);
		}
		await expect(desktops.allocate("d1")).rejects.toThrow(/already exists/);
	});

	test("an adopted container keeps the network state it had", async () => {
		const engine = fakeEngine({ containers: [{ name: container, labels: ours("d1"), networks: [NETWORK] }] });
		const { desktops } = rig(engine);

		const { row } = await desktops.allocate("d1");

		expect(row.network).toBe(true);
		expect(engine.containers.get(container)!.networks.has(NETWORK)).toBe(true);
	});

	test("a container labelled as a different desktop is left alone", async () => {
		const engine = fakeEngine({ containers: [{ name: container, labels: ours("d2") }] });
		const { desktops } = rig(engine);

		await expect(desktops.allocate("d1")).rejects.toThrow(/not a goblin desktop/);
		await expect(desktops.destroy("d1", RUN_A)).rejects.toThrow(/not a goblin desktop/);

		expect(engine.containers.has(container)).toBe(true);
	});

	test("destroying a name that is neither a row nor a container is a refusal", async () => {
		const { desktops } = rig(fakeEngine());

		await expect(desktops.destroy("d1", RUN_A)).rejects.toThrow(/no desktop named d1/);
	});

	test("a refusing claim guard leaves the desktop unclaimed", async () => {
		const engine = fakeEngine();
		const store = openDesktops(tmpdb());
		const desktops = makeDesktops({
			podman: engine.podman,
			store,
			config: () => ({ ...desktopsConfigSchema.parse({}), image: IMAGE }),
			shotsRoot: mkdtempSync(join(tmpdir(), "goblin-desk-shots-")),
			networkName: NETWORK,
			claimGuard: async () => {
				throw new Error("a sign-in is using this desktop");
			},
		});
		await desktops.allocate("d1");

		await expect(desktops.claim("d1", CHILD)).rejects.toThrow(/a sign-in is using this desktop/);

		expect(store.get("d1")!.leaseKind).toBeNull();
	});

	test("only the holder can hand a desktop off, and the new holder gets a full lease", async () => {
		const { desktops, store, name } = await fresh(fakeEngine());
		await desktops.claim(name, RUN_A);
		store.put({ ...store.get(name)!, leaseExpiresAt: Date.now() + 1000 });

		await expect(desktops.handoff(name, RUN_B, CHILD)).rejects.toThrow(/does not hold it/);
		await desktops.handoff(name, RUN_A, RUN_B);

		expect(store.get(name)!.leaseId).toBe("b");
		expect(store.get(name)!.leaseExpiresAt!).toBeGreaterThan(Date.now() + 60_000);
	});

	test("a reservation can be taken back", async () => {
		const { desktops, store, name } = await fresh(fakeEngine());

		await desktops.reserve(name, true);
		expect(store.get(name)!.reserved).toBe(true);
		await desktops.reserve(name, false);

		expect(store.get(name)!.reserved).toBe(false);
	});

	test("an action renews the lease it rides on", async () => {
		const { desktops, store, name } = await fresh(fakeEngine({ varyFrames: true }));
		await desktops.claim(name, CHILD);
		const shot = await desktops.screenshot(name);
		store.put({ ...store.get(name)!, leaseExpiresAt: Date.now() + 1000 });

		await desktops.act(name, CHILD, shot.id, CLICK);

		expect(store.get(name)!.leaseExpiresAt!).toBeGreaterThan(Date.now() + 60_000);
	});

	test("key order does not let the same action run twice on an unchanged screen", async () => {
		const { desktops, name } = await fresh(fakeEngine());
		await desktops.claim(name, CHILD);
		const first = await desktops.inspect(name);
		await desktops.act(name, CHILD, first.id, { kind: "cua", tool: "click", args: { pid: 100, x: 1 } });
		const second = await desktops.inspect(name);

		await expect(
			desktops.act(name, CHILD, second.id, { kind: "cua", tool: "click", args: { x: 1, pid: 100 } }),
		).rejects.toThrow(/identical action/);
	});

	test("typed input goes to the foreground window unless the caller says otherwise", async () => {
		const engine = fakeEngine({ varyFrames: true });
		const { desktops, name } = await fresh(engine);
		await desktops.claim(name, CHILD);
		const first = await desktops.screenshot(name);
		await desktops.act(name, CHILD, first.id, CLICK);
		const second = await desktops.screenshot(name);
		await desktops.act(name, CHILD, second.id, {
			kind: "cua",
			tool: "type_text",
			args: { pid: 100, text: "héllo 👋", delivery_mode: "background" },
		});

		expect(engine.cuaInputs).toEqual([
			expect.objectContaining({ delivery_mode: "foreground" }),
			expect.objectContaining({ delivery_mode: "background", text: "héllo 👋" }),
		]);
	});

	test.each([
		["the topmost app window, not the panel above it", [
			{ pid: 1, app_name: "xfce4-panel", z_index: 99 },
			{ pid: 2, app_name: "Terminal", z_index: 3 },
			{ pid: 3, app_name: "Chromium", z_index: 7 },
			{ pid: 4, app_name: "xfdesktop", z_index: 1 },
		], 3],
		["the desktop itself when no app is open", [
			{ pid: 4, app_name: "xfdesktop", z_index: 1 },
			{ pid: 1, app_name: "xfce4-panel", z_index: 9 },
		], 1],
	])("inspect reads %s", async (_what, windows, pid) => {
		const engine = fakeEngine({ windows });
		const { desktops, name } = await fresh(engine);

		await desktops.inspect(name);
		await desktops.inspect(name, { pid: 42, windowId: 7 });

		expect(engine.cuaInputs.at(-3)).toEqual({ session: name });
		expect(engine.cuaInputs.at(-2)).toEqual({ session: name, pid });
		expect(engine.cuaInputs.at(-1)).toEqual({ session: name, pid: 42, window_id: 7 });
	});

	test.each([
		["the camera fails", (engine: ReturnType<typeof fakeEngine>) => (engine.flags.failExec = (args) => args.includes("scrot"))],
		["the frame reads back empty", (engine: ReturnType<typeof fakeEngine>) => (engine.flags.emptyRead = true)],
	])("no observation is minted when %s", async (_what, arm) => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		arm(engine);

		await expect(desktops.screenshot(name)).rejects.toThrow(DesktopError);

		expect(store.get(name)!.lastObsId).toBeNull();
		expect(store.get(name)!.shotSeq).toBe(0);
	});

	test.each([
		["the folder cannot be made", (args: string[]) => args.includes("mkdir") && args.includes("/home/desk/in")],
		["the written file is not a plain file", (args: string[]) => args.includes("post")],
	])("an import reports failure when %s", async (_what, fails) => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		engine.flags.failExec = fails;

		await expect(desktops.cpIn(name, "/tmp/a", "/home/desk/in/a.txt")).rejects.toThrow(DesktopError);
	});

	test.each([
		["the path is not a regular file", (engine: ReturnType<typeof fakeEngine>) => (engine.flags.failExec = (args) => args.includes("desk-check")), /not a regular file/],
		["the file is cut off", (engine: ReturnType<typeof fakeEngine>) => (engine.flags.truncatedRead = true), /cap/],
		["the read fails", (engine: ReturnType<typeof fakeEngine>) => (engine.flags.failRead = true), /could not read/],
	])("an export returns no bytes when %s", async (_what, arm, message) => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		arm(engine);

		await expect(desktops.catFile(name, "/home/desk/a.txt")).rejects.toThrow(message);
	});

	test("a network toggle the engine did not apply is never reported as done", async () => {
		const engine = fakeEngine();
		const { desktops, store, name } = await fresh(engine);
		engine.flags.ignoreNetworkToggle = true;

		await expect(desktops.setNetwork(name, true)).rejects.toThrow(/would not confirm network connect/);
		expect(store.get(name)!.network).toBe(false);

		engine.containers.get(container)!.networks.add(NETWORK);
		await expect(desktops.setNetwork(name, false)).rejects.toThrow(/would not confirm network off/);
		expect(engine.containers.has(container)).toBe(false);
		expect(store.get(name)!.network).toBe(false);
	});

	test("a restart takes a network the engine brought back off again", async () => {
		const engine = fakeEngine();
		const { desktops, name } = await fresh(engine);
		const guest = engine.containers.get(container)!;
		guest.running = false;
		guest.networks.add(NETWORK);

		await desktops.claim(name, CHILD);

		expect(guest.running).toBe(true);
		expect(guest.networks.has(NETWORK)).toBe(false);
	});

	test("an operation queued behind a finished one still holds the desktop", async () => {
		const gate = Promise.withResolvers<void>();
		const engine = fakeEngine({ execGate: gate.promise, varyFrames: true });
		const { desktops, store, name } = await fresh(engine);
		await desktops.claim(name, CHILD);
		const shot = await desktops.screenshot(name);
		const first = desktops.reserve(name, true);
		const acting = desktops.act(name, CHILD, shot.id, CLICK);
		await first;
		await waitFor("the act parked in the guest", () => engine.cuaInputs.length === 1);

		let taken = false;
		const taking = desktops.takeControl(name).then(() => {
			taken = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(taken).toBe(false);
		expect(store.get(name)!.leaseKind).toBe("conversation");

		gate.resolve();
		await acting;
		await taking;
		expect(store.get(name)!.leaseKind).toBe("operator");
	});

	test("idle desktops keep being reaped call after call, frames pruned, the caller spared", async () => {
		const engine = fakeEngine();
		const { desktops, store, shotsRoot } = rig(engine, { idleHours: 1, max: 4 });
		await desktops.allocate("caller");
		const age = (name: string) => store.put({ ...store.get(name)!, lastUsedAt: 1 });
		const shots = join(shotsRoot, "old", "shots");
		await desktops.allocate("old");
		mkdirSync(shots, { recursive: true });
		for (let i = 0; i < 205; i++) writeFileSync(join(shots, `${i}.png`), "x");
		age("old");
		age("caller");

		await desktops.claim("caller", CHILD);
		await waitFor("the idle desktop to be reaped", () => store.get("old") === null && readdirSync(shots).length === 200);
		expect(store.get("caller")).not.toBeNull();

		await desktops.allocate("older");
		age("older");
		await desktops.release("caller", CHILD);

		await waitFor("the second idle desktop to be reaped", () => store.get("older") === null);
	});

	test("a store written before boot generations still opens and remembers them", () => {
		const path = tmpdb();
		const old = new Database(path);
		old.run(`CREATE TABLE desktops (name TEXT PRIMARY KEY, container TEXT NOT NULL, image TEXT NOT NULL,
			network INTEGER NOT NULL, reserved INTEGER NOT NULL DEFAULT 0, lease_kind TEXT, lease_id TEXT,
			lease_expires_at INTEGER, last_obs_id TEXT, last_obs_used INTEGER NOT NULL DEFAULT 0, last_obs_hash TEXT,
			last_act_sig TEXT, last_act_frame_hash TEXT, shot_seq INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL)`);
		old.run("INSERT INTO desktops (name, container, image, network, created_at, last_used_at) VALUES ('d1', 'c', 'i', 0, 1, 1)");
		old.close();

		const store = openDesktops(path);
		expect(store.get("d1")!.bootGen).toBeNull();
		store.put({ ...store.get("d1")!, bootGen: "boot-9" });

		expect(store.get("d1")!.bootGen).toBe("boot-9");
		store.close();
	});
});
