// Fake podman at the argv seam of makePodman, holding a fake
// container/network store. Pins the reconcile contract — row is
// intent, podman is truth — plus fail-closed network and the
// idle-reap sweep. No real podman runs here.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { sandboxConfigSchema, type SandboxConfig } from "./config-schema.ts";
import { makePodman, type Podman, type PodmanExecOpts } from "./podman.ts";
import { boundedRun, spawnProc, type BoundedProc, type BoundedProcBytes } from "./proc.ts";
import { setLogFile, setLogWriter } from "./log.ts";
import { containerNameFor, makeSandboxes, openSandboxes, warnIfStranded } from "./sandboxes.ts";
import { tmpDb } from "./testkit.ts";

const PREFIX = "test-sbx-";
const NETWORK = "test-sbxnet";
const IMAGE = "docker.io/library/alpine:latest";
const CONV = "dm:1";

interface FakeContainer {
	image: string;
	running: boolean;
	networks: Set<string>;
	labels: Record<string, string>;
	files: Map<string, Uint8Array>;
	/** In-guest symlink paths — catFile must refuse these. */
	links: Set<string>;
}

// breakDisconnect = a disconnect that reports success but never
// detaches; failDisconnect = one that exits nonzero — the two
// fail-closed triggers.
function fakeEngine(opts?: {
	containers?: Array<{
		name: string;
		image?: string;
		running?: boolean;
		networks?: string[];
		labels?: Record<string, string>;
	}>;
	breakDisconnect?: boolean;
	failDisconnect?: boolean;
	images?: string[];
}) {
	const images = new Set([IMAGE, ...(opts?.images ?? [])]);
	const containers = new Map<string, FakeContainer>();
	for (const c of opts?.containers ?? []) {
		containers.set(c.name, {
			image: c.image ?? IMAGE,
			running: c.running ?? true,
			networks: new Set(c.networks ?? []),
			labels: c.labels ?? { "goblin.sandbox": "1" },
			files: new Map(),
			links: new Set(),
		});
	}
	const networks = new Set<string>();
	const calls: string[][] = [];
	const execCalls: string[][] = [];
	// Mutable at call time — a test arms them after create, whose own
	// disconnect would trip them too.
	const flags = {
		breakDisconnect: opts?.breakDisconnect ?? false,
		failDisconnect: opts?.failDisconnect ?? false,
		// Inspect fails once the ordinal count reaches this (relative
		// arming: flags.failInspectFrom = flags.inspectCalls + k).
		inspectCalls: 0,
		failInspectFrom: undefined as number | undefined,
		failRm: false,
		failNetworkCreate: false,
		// Canned exec results — the output-cap restart tests.
		execResult: undefined as BoundedProc | undefined,
		execBytesResult: undefined as BoundedProcBytes | undefined,
		// Armed when an inspect should report a hard failure — the
		// fail-closed rule treats "cannot prove off" like "not off".
		failInspect: false,
		// The next exec exits as a kill (timeout/abort/output cap
		// share the flag) — the lifecycle owner must restart.
		killedExec: false,
		// Awaited before an rm is applied — the race tests park the
		// sweep here to inject ordering.
		onRm: undefined as undefined | ((name: string) => Promise<void>),
		// Fires inside a successful disconnect — arms failures that must
		// land after the network op, like the confirming inspect.
		onDisconnect: undefined as undefined | (() => void),
		// Takes over the exec seam entirely — the abort tests run a real
		// boundedRun subprocess through it.
		execImpl: undefined as
			| undefined
			| ((args: string[], opts: PodmanExecOpts) => Promise<BoundedProc>),
	};

	const runner = async (args: string[]) => {
		calls.push([...args]);
		const [cmd, sub] = args;
		if (cmd === "inspect") {
			flags.inspectCalls += 1;
			if (flags.failInspectFrom !== undefined && flags.inspectCalls >= flags.failInspectFrom) {
				return { code: 1, stdout: "", stderr: "Error: engine connection reset" };
			}
			if (flags.failInspect) {
				// A real engine error, not a miss — "[]" or a "no such
				// object" stderr would read as state:missing.
				return { code: 125, stdout: "", stderr: "Error: inspect wedged" };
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
						State: { Status: c.running ? "running" : "exited", Running: c.running },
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
			if (flags.failNetworkCreate) {
				return { code: 1, stdout: "", stderr: "Error: network backend down" };
			}
			networks.add(args.at(-1)!);
			return { code: 0, stdout: args.at(-1)! + "\n", stderr: "" };
		}
		if (cmd === "network" && sub === "connect") {
			containers.get(args[3]!)?.networks.add(args[2]!);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "network" && sub === "disconnect") {
			if (flags.failDisconnect) {
				return { code: 1, stdout: "", stderr: "Error: disconnect refused" };
			}
			if (!flags.breakDisconnect) {
				containers.get(args[3]!)?.networks.delete(args[2]!);
			}
			flags.onDisconnect?.();
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "image" && sub === "exists") {
			return { code: images.has(args[2]!) ? 0 : 1, stdout: "", stderr: "" };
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
				files: new Map(),
				links: new Set(),
			});
			return { code: 0, stdout: "abc123\n", stderr: "" };
		}
		if (cmd === "start") {
			containers.get(args[1]!)!.running = true;
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "restart") {
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "rm") {
			if (flags.onRm !== undefined) await flags.onRm(args.at(-1)!);
			if (flags.failRm) {
				return { code: 1, stdout: "", stderr: "Error: rm wedged on a locked layer" };
			}
			containers.delete(args.at(-1)!);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "cp") {
			return { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "ps") {
			const labelIdx = args.indexOf("--filter");
			const label = labelIdx === -1 ? "" : args[labelIdx + 1]!.replace(/^label=/, "");
			const [k, v] = label.split("=", 2);
			const names = [...containers.entries()].filter(([, c]) => c.labels[k!] === v).map(([n]) => n);
			return { code: 0, stdout: names.join("\n"), stderr: "" };
		}
		throw new Error(`fake podman: unhandled argv ${JSON.stringify(args)}`);
	};

	const execRunner = async (args: string[], _opts: PodmanExecOpts): Promise<BoundedProc> => {
		execCalls.push([...args]);
		if (flags.execImpl !== undefined) return flags.execImpl(args, _opts);
		if (flags.killedExec) {
			flags.killedExec = false;
			return {
				stdout: "",
				stderr: "",
				exitCode: null,
				timedOut: true,
				truncated: false,
				killed: true,
			};
		}
		if (flags.execResult !== undefined) return flags.execResult;
		// catFile's regular-file probe: `test -f "$1" && ! test -L "$1"`.
		// exec argv is ["exec",-flags…, name, ...argv] — the container
		// name is the element before the inner argv's head.
		const checkIdx = args.indexOf("sb-check");
		if (checkIdx !== -1) {
			const name = args[args.indexOf("/bin/sh") - 1]!;
			const c = containers.get(name);
			const path = args[checkIdx + 1]!;
			const ok = c !== undefined && c.files.has(path) && !c.links.has(path);
			return {
				stdout: "",
				stderr: "",
				exitCode: ok ? 0 : 1,
				timedOut: false,
				truncated: false,
				killed: false,
			};
		}
		return {
			stdout: "",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
			killed: false,
		};
	};
	const execBytesRunner = async (
		args: string[],
		_opts: PodmanExecOpts,
	): Promise<BoundedProcBytes> => {
		if (flags.execBytesResult !== undefined) return flags.execBytesResult;
		// catFile's read: `cat -- <path>` — name sits before "cat".
		const catIdx = args.indexOf("cat");
		const c = catIdx === -1 ? undefined : containers.get(args[catIdx - 1]!);
		if (catIdx !== -1 && c !== undefined) {
			const data = c.files.get(args.at(-1)!);
			return {
				stdout: data ?? new Uint8Array(),
				stderr: "",
				exitCode: data === undefined ? 1 : 0,
				timedOut: false,
				truncated: false,
				killed: false,
			};
		}
		return {
			stdout: new Uint8Array(),
			stderr: "",
			exitCode: 0,
			timedOut: false,
			truncated: false,
			killed: false,
		};
	};

	return {
		podman: makePodman({ runner, execRunner, execBytesRunner }),
		containers,
		networks,
		calls,
		execCalls,
		flags,
	};
}

function rig(engine: ReturnType<typeof fakeEngine>, config?: Partial<SandboxConfig>) {
	const store = openSandboxes(tmpDb("goblin-sbx-"));
	const sandboxes = makeSandboxes({
		podman: engine.podman,
		store,
		config: () => ({ ...sandboxConfigSchema.parse({}), ...config }),
		containerPrefix: PREFIX,
		networkName: NETWORK,
	});
	return { store, sandboxes };
}

const execOpts = { timeoutMs: 5_000, maxOutput: 64 * 1024 };

describe("sandboxes lifecycle", () => {
	test("network-off exec checks podman state and holds the lane while it runs", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		const conv = "dm:network-off-exec";
		const safe = await sandboxes.execNetworkOff!(conv, "true", execOpts);
		expect(safe.result.exitCode).toBe(0);
		const before = engine.execCalls.length;
		await sandboxes.setNetwork(conv, true);
		await expect(sandboxes.execNetworkOff!(conv, "true", execOpts))
			.rejects.toThrow("this call's effects can't be bounded; the operator must do it");
		expect(engine.execCalls.length).toBe(before);
	});

	test("network-off exec refuses a container that is on a network goblin did not attach", async () => {
		const conv = "dm:foreign-network";
		const engine = fakeEngine({ containers: [{ name: containerNameFor(conv, PREFIX), networks: ["bridge-added-by-hand"] }] });
		const { sandboxes } = rig(engine);
		await expect(sandboxes.execNetworkOff!(conv, "true", execOpts))
			.rejects.toThrow("this call's effects can't be bounded; the operator must do it");
		expect(engine.execCalls).toEqual([]);
	});

	test("nothing exists → created with config defaults, disconnected, noted", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		const conv = "dm:99";
		const out = await sandboxes.exec(conv, "true", execOpts);
		const name = containerNameFor(conv, PREFIX);
		expect(out.note).toContain("created");
		const c = engine.containers.get(name)!;
		expect(c.image).toBe(IMAGE);
		expect(c.running).toBe(true);
		expect(c.labels["goblin.sandbox"]).toBe("1");
		expect(c.labels["goblin.conversation"]).toBe(conv);
		// Created ON the network, then disconnected before first use.
		expect(c.networks.size).toBe(0);
		const disconnects = engine.calls.filter((a) => a[0] === "network" && a[1] === "disconnect");
		expect(disconnects).toHaveLength(1);
		const createArgv = engine.calls.find((a) => a[0] === "run")!;
		for (const flag of [
			"--pull=never",
			"--uidmap",
			"0:40000:8192",
			"--cap-drop",
			"ALL",
			"--security-opt",
			"no-new-privileges",
			"--init",
		]) {
			expect(createArgv).toContain(flag);
		}
		const row = store.get(conv)!;
		expect(row.container).toBe(name);
		expect(row.network).toBe(false);
	});

	test("stopped container → started and the row's network intent re-applied", async () => {
		const conv = "dm:7";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({
			containers: [{ name, running: false, networks: [NETWORK] }],
		});
		const { sandboxes, store } = rig(engine);
		store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: false,
			createdAt: Date.now(),
			lastUsedAt: Date.now(),
		});
		const out = await sandboxes.exec(conv, "true", execOpts);
		expect(out.note).toContain("restarted");
		expect(engine.containers.get(name)!.running).toBe(true);
		// Intent wins: the row says off, the stale attachment is removed.
		expect(engine.containers.get(name)!.networks.size).toBe(0);
		expect(engine.calls.some((a) => a[0] === "network" && a[1] === "disconnect")).toBe(true);
	});

	test("a labelled container with no row is adopted from inspect", async () => {
		const conv = "dm:42";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({
			containers: [{ name, image: "docker.io/library/debian:stable-slim", networks: [NETWORK] }],
		});
		const { sandboxes, store } = rig(engine);
		const out = await sandboxes.exec(conv, "true", execOpts);
		expect(out.note).toContain("adopted");
		// The container was attached at adoption — the note must say so
		// or the model would run code believing it is isolated.
		expect(out.note).toContain("network is ON");
		const row = store.get(conv)!;
		expect(row.image).toBe("docker.io/library/debian:stable-slim");
		expect(row.network).toBe(true);
		expect(engine.calls.some((a) => a[0] === "run")).toBe(false);
	});

	test("missing container with a row → recreated from the row, noted as state-lost", async () => {
		const conv = "dm:5";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: true,
			createdAt: 1,
			lastUsedAt: 2,
		});
		const out = await sandboxes.exec(conv, "true", execOpts);
		expect(out.note).toContain("previous contents are lost");
		const c = engine.containers.get(name)!;
		// Recreated from the row's intent: network ON stays attached.
		expect(c.networks.has(NETWORK)).toBe(true);
		expect(store.get(conv)!.network).toBe(true);
	});

	test("an unlabelled container squatting on the name is refused, never touched", async () => {
		const conv = "dm:6";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({
			containers: [{ name, labels: {} }],
		});
		const { sandboxes } = rig(engine);
		await expect(sandboxes.exec(conv, "true", execOpts)).rejects.toThrow(/goblin\.sandbox label/);
		expect(engine.containers.has(name)).toBe(true);
	});

	test("setNetwork toggles podman and the row together", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		const conv = "dm:8";
		await sandboxes.exec(conv, "true", execOpts);
		const name = containerNameFor(conv, PREFIX);
		await sandboxes.setNetwork(conv, true);
		expect(engine.containers.get(name)!.networks.has(NETWORK)).toBe(true);
		expect(store.get(conv)!.network).toBe(true);
		await sandboxes.setNetwork(conv, false);
		expect(engine.containers.get(name)!.networks.size).toBe(0);
		expect(store.get(conv)!.network).toBe(false);
	});

	test("network off is fail-closed: an unverifiable disconnect removes the container", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		const conv = "dm:9";
		await sandboxes.exec(conv, "true", execOpts);
		const name = containerNameFor(conv, PREFIX);
		// Attach first — the disconnect has to be attempted and then
		// lie about having worked for the fail-closed path to trigger.
		await sandboxes.setNetwork(conv, true);
		engine.flags.breakDisconnect = true;
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(/network off/);
		expect(engine.containers.has(name)).toBe(false);
		// The row survives the removal — it carries the image and the
		// network intent the next call's recreate restores.
		expect(store.get(conv)).toMatchObject({ container: name, image: IMAGE, network: false });
	});

	test("network off is fail-closed: a failed disconnect removes the container", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		const conv = "dm:11";
		await sandboxes.exec(conv, "true", execOpts);
		const name = containerNameFor(conv, PREFIX);
		await sandboxes.setNetwork(conv, true);
		engine.flags.failDisconnect = true;
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(/network disconnect failed/);
		expect(engine.containers.has(name)).toBe(false);
		expect(store.get(conv)).toMatchObject({ container: name, image: IMAGE, network: false });
	});

	test("a failed cleanup removal after a failed create does not hide the network error", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		engine.flags.failDisconnect = true;
		engine.flags.failRm = true;
		const err = await sandboxes.exec("dm:20", "true", execOpts).catch((e: unknown) => e);
		expect((err as Error).message).toContain("disconnect");
		expect((err as Error).message).not.toMatch(/^podman rm/);
	});

	test("an unverifiable off-state INSPECT — not just a lying one — also removes", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		const conv = "dm:14";
		await sandboxes.exec(conv, "true", execOpts);
		const name = containerNameFor(conv, PREFIX);
		await sandboxes.setNetwork(conv, true);
		// The disconnect succeeds; the confirming inspect fails — the
		// engine can no longer prove the network is off.
		engine.flags.onDisconnect = () => {
			engine.flags.failInspect = true;
		};
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(
			/after disconnect could not be inspected/,
		);
		expect(engine.containers.has(name)).toBe(false);
		expect(store.get(conv)).toMatchObject({ container: name, image: IMAGE, network: false });
	});

	test("a fail-closed removal keeps the row — the next call recreates its image with the network off", async () => {
		const CUSTOM = "docker.io/library/debian:stable-slim";
		const conv = "dm:keep-row";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({
			containers: [{ name, image: CUSTOM, networks: [NETWORK] }],
			images: [CUSTOM],
		});
		const { sandboxes, store } = rig(engine);
		// A custom-image sandbox recorded mid-life: the row is the only
		// place that image and intent survive on.
		store.put({
			conversationId: conv,
			container: name,
			image: CUSTOM,
			network: true,
			createdAt: 1,
			lastUsedAt: 2,
		});
		engine.flags.failDisconnect = true;
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(/network disconnect failed/);
		expect(engine.containers.has(name)).toBe(false);
		expect(store.get(conv)).toMatchObject({ image: CUSTOM, network: false });
		// The next call recreates FROM the row — not from config defaults.
		engine.flags.failDisconnect = false;
		const out = await sandboxes.exec(conv, "true", execOpts);
		expect(out.note).toContain("recreated");
		const c = engine.containers.get(name)!;
		expect(c.image).toBe(CUSTOM);
		expect(c.networks.has(NETWORK)).toBe(false);
	});

	test("a sandbox recreated with its network still on says so", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		await sandboxes.setNetwork(CONV, true);
		engine.containers.delete(containerNameFor(CONV, PREFIX));

		const out = await sandboxes.exec(CONV, "true", execOpts);

		expect(engine.containers.get(containerNameFor(CONV, PREFIX))!.networks.has(NETWORK)).toBe(true);
		expect(out.note).toContain("its network is ON");
	});

	test("a stale row whose container is already gone reaps clean", async () => {
		// Rows kept after fail-closed removals point at nothing — podman's
		// rm is idempotent on a missing name, so the sweep deletes the row
		// without a warn-and-retry loop.
		const staleConv = "dm:ghost";
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine, { idleHours: 1 });
		store.put({
			conversationId: staleConv,
			container: containerNameFor(staleConv, PREFIX),
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});
		await sandboxes.exec("dm:active", "true", execOpts);
		expect(store.get(staleConv)).toBeNull();
	});

	test("a fresh container is created attached — if its bring-to-state inspect fails, it is removed", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		const conv = "dm:15";
		const name = containerNameFor(conv, PREFIX);
		// The reconcile's own inspect reports missing (a non-missing
		// failure can't reconcile), so arm the failure only once the
		// container exists.
		engine.flags.onRm = undefined;
		let armInspect = false;
		const origInspect = engine.podman.inspect.bind(engine.podman);
		engine.podman.inspect = async (n, c) => {
			if (armInspect) throw new Error("inspect wedged");
			return origInspect(n, c);
		};
		// Create runs then applyNetwork's before-inspect hits the wedge.
		const origCreate = engine.podman.create.bind(engine.podman);
		engine.podman.create = async (a, c) => {
			const r = await origCreate(a, c);
			armInspect = true;
			return r;
		};
		await expect(sandboxes.exec(conv, "true", execOpts)).rejects.toThrow(/inspect wedged/);
		expect(engine.containers.has(name)).toBe(false);
		expect(store.get(conv)).toBeNull();
	});

	test("network off is fail-closed: a failed confirming inspect removes the container", async () => {
		const conv = "dm:12";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name, networks: [NETWORK] }] });
		const { sandboxes, store } = rig(engine);
		store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: true,
			createdAt: 1,
			lastUsedAt: 1,
		});
		// ensureLocked inspect, the want-true reconcile inspect, the
		// desired-off pre-inspect, then the post-disconnect
		// confirmation — that fourth one throws.
		engine.flags.failInspectFrom = engine.flags.inspectCalls + 4;
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(
			/could not be inspected.*container was removed/s,
		);
		// The disconnect ran first — the removal is the fail-closed
		// verdict, not a skipped-off ramp.
		const calls = engine.calls;
		const disconnect = calls.findLastIndex((a) => a[0] === "network" && a[1] === "disconnect");
		const rm = calls.findLastIndex((a) => a[0] === "rm");
		expect(disconnect).toBeGreaterThanOrEqual(0);
		expect(rm).toBeGreaterThan(disconnect);
		expect(engine.containers.has(name)).toBe(false);
		expect(store.get(conv)).toMatchObject({ image: IMAGE, network: false });
	});

	test("network off is fail-closed: a failed initial inspect removes the container", async () => {
		const conv = "dm:13";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name, networks: [NETWORK] }] });
		const { sandboxes, store } = rig(engine);
		// Attached container, off intent — ensureLocked inspects fine,
		// then applyNetwork's own inspect throws before any verdict.
		store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});
		engine.flags.failInspectFrom = engine.flags.inspectCalls + 2;
		await expect(sandboxes.exec(conv, "true", execOpts)).rejects.toThrow(
			/could not be inspected.*container was removed/s,
		);
		expect(engine.containers.has(name)).toBe(false);
		expect(store.get(conv)).toMatchObject({ image: IMAGE, network: false });
	});

	test("a failed fail-closed removal surfaces the rm error and keeps the row", async () => {
		const conv = "dm:14";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name, networks: [NETWORK] }] });
		const { sandboxes, store } = rig(engine);
		store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: true,
			createdAt: 1,
			lastUsedAt: 1,
		});
		engine.flags.failInspectFrom = engine.flags.inspectCalls + 4;
		engine.flags.failRm = true;
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(
			/could not be inspected.*could not be removed.*rm wedged/s,
		);
		// rm never landed — container and row both survive for the
		// next call's retry, and the original inspect failure is the
		// cause, not hidden behind the rm error.
		expect(engine.containers.has(name)).toBe(true);
		expect(store.get(conv)).not.toBeNull();
	});

	test("a killed exec restarts the sandbox — the in-container command cannot outlive the tool call", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		const conv = "dm:16";
		engine.flags.killedExec = true;
		const out = await sandboxes.exec(conv, "sleep 999", execOpts);
		// restart + a network bring-to-state, and the note says so —
		// the model must not believe the command kept running.
		expect(engine.calls.some((a) => a[0] === "restart")).toBe(true);
		expect(out.note).toContain("restarted");
	});

	test("a reset landing mid-teardown skips the restart — the new container keeps its work", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		const conv = "dm:20";
		engine.flags.killedExec = true;
		// The killed exec's restart enters the lane after its client
		// finishes; reset fires in that gap — between ensure and the
		// restart check — replacing the container under the same name.
		const origExec = engine.podman.exec.bind(engine.podman);
		engine.podman.exec = async (name, argv, o, c) => {
			const r = await origExec(name, argv, o, c);
			if (r.killed) await sandboxes.reset(conv);
			return r;
		};
		const out = await sandboxes.exec(conv, "sleep 999", execOpts);
		// Restarting the replacement would reap work this exec never
		// shared — the generation check skips it and the note is honest
		// about the lost filesystem.
		expect(engine.calls.some((a) => a[0] === "restart")).toBe(false);
		expect(out.note).toContain("replaced");
		expect(out.note).toContain("files are gone");
		const name = containerNameFor(conv, PREFIX);
		expect(engine.containers.get(name)!.running).toBe(true);
	});

	test("the sweep reaps idle rows but never the caller's", async () => {
		const conv = "dm:caller";
		const staleConv = "dm:stale";
		const callerName = containerNameFor(conv, PREFIX);
		const staleName = containerNameFor(staleConv, PREFIX);
		const engine = fakeEngine({
			containers: [{ name: callerName }, { name: staleName }],
		});
		const { sandboxes, store } = rig(engine, { idleHours: 1 });
		const old = Date.now() - 2 * 3_600_000;
		for (const [c, n] of [
			[conv, callerName],
			[staleConv, staleName],
		] as const) {
			store.put({
				conversationId: c,
				container: n,
				image: IMAGE,
				network: false,
				createdAt: old,
				lastUsedAt: old,
			});
		}
		await sandboxes.exec(conv, "true", execOpts);
		expect(engine.containers.has(staleName)).toBe(false);
		expect(store.get(staleConv)).toBeNull();
		expect(engine.containers.has(callerName)).toBe(true);
		expect(store.get(conv)!.lastUsedAt).toBeGreaterThan(old);
	});

	test("idleHours 0 never reaps", async () => {
		const staleConv = "dm:ancient";
		const staleName = containerNameFor(staleConv, PREFIX);
		const engine = fakeEngine({ containers: [{ name: staleName }] });
		const { sandboxes, store } = rig(engine, { idleHours: 0 });
		store.put({
			conversationId: staleConv,
			container: staleName,
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});
		await sandboxes.exec("dm:fresh", "true", execOpts);
		expect(engine.containers.has(staleName)).toBe(true);
		expect(store.get(staleConv)).not.toBeNull();
	});

	test("a missing image fails with the operator's pull line before any create", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine, {
			image: "docker.io/library/debian:stable-slim",
		});
		const conv = "dm:10";
		await expect(sandboxes.exec(conv, "true", execOpts)).rejects.toThrow(
			"podman pull docker.io/library/debian:stable-slim",
		);
		expect(engine.calls.some((a) => a[0] === "run")).toBe(false);
	});

	test("reset validates the target image before destroying — a bad ref leaves the sandbox intact", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		const conv = "dm:12";
		await sandboxes.exec(conv, "true", execOpts);
		const name = containerNameFor(conv, PREFIX);
		const callsBefore = engine.calls.length;
		await expect(sandboxes.reset(conv, "docker.io/library/ghost:latest")).rejects.toThrow(
			"podman pull docker.io/library/ghost:latest",
		);
		expect(engine.containers.has(name)).toBe(true);
		expect(store.get(conv)!.container).toBe(name);
		const after = engine.calls.slice(callsBefore);
		expect(after.some((a) => a[0] === "rm")).toBe(false);
		expect(after.some((a) => a[0] === "run")).toBe(false);
	});

	test("a foreign sweep re-reads inside the row's lane — a fresh touch survives the reap", async () => {
		// Two stale rows: whichever the snapshot processes first parks
		// on its rm while the other's owner returns through a real call —
		// the recheck inside the row's lane must see the fresh timestamp
		// and skip.
		const convX = "dm:race-x";
		const convY = "dm:race-y";
		const nameX = containerNameFor(convX, PREFIX);
		const nameY = containerNameFor(convY, PREFIX);
		const engine = fakeEngine({ containers: [{ name: nameX }, { name: nameY }] });
		const { sandboxes, store } = rig(engine, { idleHours: 1 });
		const old = Date.now() - 2 * 3_600_000;
		for (const [c, n] of [
			[convX, nameX],
			[convY, nameY],
		] as const) {
			store.put({
				conversationId: c,
				container: n,
				image: IMAGE,
				network: false,
				createdAt: old,
				lastUsedAt: old,
			});
		}
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = () => r();
		});
		engine.flags.onRm = () => gate;
		const pending = sandboxes.exec("dm:active", "true", execOpts);
		// Wait for the sweep to reach its first rm — that name is the
		// snapshot's first victim; the other row is the one we refresh.
		for (let i = 0; i < 200 && !engine.calls.some((a) => a[0] === "rm"); i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		const firstName = engine.calls.find((a) => a[0] === "rm")!.at(-1)!;
		const returning = firstName === nameX ? convY : convX;
		const returningName = firstName === nameX ? nameY : nameX;
		const resumed = sandboxes.exec(returning, "true", execOpts);
		await new Promise((r) => setImmediate(r));
		// beginOp must refresh before queuing behind the blocked sweep.
		expect(store.get(returning)!.lastUsedAt).toBeGreaterThan(old);
		release();
		await Promise.all([pending, resumed]);
		expect(engine.containers.has(firstName)).toBe(false);
		expect(engine.containers.has(returningName)).toBe(true);
		expect(store.get(returning)).not.toBeNull();
	});

	test("a failed reap keeps the row — the next call's sweep retries", async () => {
		const staleConv = "dm:flaky";
		const staleName = containerNameFor(staleConv, PREFIX);
		const engine = fakeEngine({ containers: [{ name: staleName }] });
		const { sandboxes, store } = rig(engine, { idleHours: 1 });
		const old = Date.now() - 2 * 3_600_000;
		store.put({
			conversationId: staleConv,
			container: staleName,
			image: IMAGE,
			network: false,
			createdAt: old,
			lastUsedAt: old,
		});
		engine.flags.failRm = true;
		await sandboxes.exec("dm:active", "true", execOpts);
		expect(engine.containers.has(staleName)).toBe(true);
		expect(store.get(staleConv)).not.toBeNull();
		engine.flags.failRm = false;
		await sandboxes.exec("dm:active", "true", execOpts);
		expect(engine.containers.has(staleName)).toBe(false);
		expect(store.get(staleConv)).toBeNull();
	});
});

describe("reset preflight happens before destruction", () => {
	function seededSandbox(conv: string) {
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name }] });
		const rigged = rig(engine);
		rigged.store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});
		engine.containers.get(name)!.files.set("/work/keep.txt", new TextEncoder().encode("k"));
		return { engine, ...rigged, name };
	}

	test("an unavailable replacement image refuses before rm — container, files and row survive", async () => {
		const conv = "dm:reset-image";
		const { engine, sandboxes, store, name } = seededSandbox(conv);
		await expect(sandboxes.reset(conv, "docker.io/library/busybox:latest")).rejects.toThrow(
			"podman pull docker.io/library/busybox:latest",
		);
		expect(engine.calls.some((a) => a[0] === "rm")).toBe(false);
		expect(engine.calls.some((a) => a[0] === "run")).toBe(false);
		const c = engine.containers.get(name)!;
		expect(c.image).toBe(IMAGE);
		expect(c.files.has("/work/keep.txt")).toBe(true);
		expect(store.get(conv)!.container).toBe(name);
		expect(store.get(conv)!.image).toBe(IMAGE);
	});

	test("a failed replacement network preflight leaves the existing sandbox intact", async () => {
		const conv = "dm:reset-net";
		const { engine, sandboxes, store, name } = seededSandbox(conv);
		engine.flags.failNetworkCreate = true;
		await expect(sandboxes.reset(conv)).rejects.toThrow(/network create/);
		expect(engine.calls.some((a) => a[0] === "rm")).toBe(false);
		expect(engine.calls.some((a) => a[0] === "run")).toBe(false);
		expect(engine.containers.get(name)!.files.has("/work/keep.txt")).toBe(true);
		expect(store.get(conv)!.container).toBe(name);
	});

	test("a clean preflight still destroys and recreates, network off", async () => {
		const conv = "dm:reset-ok";
		const { engine, sandboxes, store, name } = seededSandbox(conv);
		const out = await sandboxes.reset(conv);
		expect(out.note).toContain("previous contents are gone");
		const c = engine.containers.get(name)!;
		expect(c.networks.size).toBe(0);
		expect(c.files.has("/work/keep.txt")).toBe(false);
		expect(store.get(conv)!.container).toBe(name);
		expect(engine.calls.some((a) => a[0] === "rm")).toBe(true);
	});
});

describe("catFile regular-file contract", () => {
	async function seeded(): Promise<{
		engine: ReturnType<typeof fakeEngine>;
		sandboxes: ReturnType<typeof rig>["sandboxes"];
		name: string;
	}> {
		const conv = CONV;
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name }] });
		const { sandboxes } = rig(engine);
		engine.containers.get(name)!.files.set("/work/ok.txt", new TextEncoder().encode("data"));
		return { engine, sandboxes, name };
	}

	test("a regular file exports", async () => {
		const { sandboxes } = await seeded();
		const out = await sandboxes.catFile(CONV, "/work/ok.txt");
		expect(new TextDecoder().decode(out.data)).toBe("data");
	});

	test("a leaf symlink is refused — test -L guards what -f follows", async () => {
		const { engine, sandboxes, name } = await seeded();
		engine.containers.get(name)!.files.set("/work/link.txt", new TextEncoder().encode("data"));
		engine.containers.get(name)!.links.add("/work/link.txt");
		await expect(sandboxes.catFile(CONV, "/work/link.txt")).rejects.toThrow(/not a regular file/);
	});

	test("missing paths and dirs are refused", async () => {
		const { sandboxes } = await seeded();
		await expect(sandboxes.catFile(CONV, "/work/nope")).rejects.toThrow(/not a regular file/);
	});

	test("a probe that times out is not reported as a wrong file shape", async () => {
		const { engine, sandboxes } = await seeded();
		engine.flags.execResult = {
			stdout: "",
			stderr: "",
			exitCode: null,
			timedOut: true,
			truncated: false,
			killed: true,
		};
		const err = await sandboxes.catFile(CONV, "/work/ok.txt").catch((e: unknown) => e);
		expect((err as Error).message).toContain("did not answer in time");
		expect((err as Error).message).not.toContain("not a regular file");
	});
});

describe("lifecycle notes reach the caller", () => {
	test("recreate after a missing container reports the note", async () => {
		const conv = "dm:30";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});
		const out = await sandboxes.exec(conv, "true", execOpts);
		expect(out.note).toContain("previous contents are lost");
	});

	test("a killed exec's restart reports the note", async () => {
		const conv = "dm:31";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name }] });
		const { sandboxes, store } = rig(engine);
		store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});
		const controller = new AbortController();
		engine.flags.execImpl = async () => {
			controller.abort();
			return {
				stdout: "",
				stderr: "",
				exitCode: null,
				timedOut: false,
				truncated: false,
				killed: true,
			};
		};
		const timedOut = await sandboxes.exec(conv, "sleep 600", {
			timeoutMs: 5_000,
			maxOutput: 1024,
			abortSignal: controller.signal,
		});
		expect(timedOut.note).toContain("was aborted");
		expect(timedOut.note).toContain("restarted");
	});
});

describe("output-capped execs restart the sandbox", () => {
	// A stream-cap kill is not a deadline: the container restarts (the
	// in-container command may outlive its client), the note names the
	// cap, and the filesystem survives.
	function rigCapped() {
		const conv = "dm:60";
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name }] });
		engine.containers.get(name)!.files.set("/work/keep.txt", new TextEncoder().encode("k"));
		const { sandboxes, store } = rig(engine);
		return { engine, sandboxes, store, conv, name };
	}

	function expectRestarted(
		engine: ReturnType<typeof fakeEngine>,
		name: string,
		note: string | undefined,
	) {
		expect(note).toContain("printed more than 64 KiB");
		expect(note).toContain("Send large output to a file");
		expect(note).not.toContain("deadline");
		expect(engine.calls.some((a) => a[0] === "restart")).toBe(true);
		// Files and the row survive the restart — only processes died.
		expect(engine.containers.get(name)!.files.has("/work/keep.txt")).toBe(true);
	}

	test("text exec", async () => {
		const { engine, sandboxes, conv, name } = rigCapped();
		engine.flags.execResult = {
			stdout: "x".repeat(70_000),
			stderr: "",
			exitCode: null,
			timedOut: false,
			truncated: true,
			killed: true,
			outputCapped: true,
		};
		const out = await sandboxes.exec(conv, "seq 1 500000", execOpts);
		expectRestarted(engine, name, out.note);
	});

	test("argv exec", async () => {
		const { engine, sandboxes, conv, name } = rigCapped();
		engine.flags.execResult = {
			stdout: "",
			stderr: "flooded",
			exitCode: null,
			timedOut: false,
			truncated: true,
			killed: true,
			outputCapped: true,
		};
		const out = await sandboxes.execArgv(conv, ["seq", "1", "500000"], execOpts);
		expectRestarted(engine, name, out.note);
	});

	test("binary argv exec", async () => {
		const { engine, sandboxes, conv, name } = rigCapped();
		engine.flags.execBytesResult = {
			stdout: new Uint8Array(70_000),
			stderr: "",
			exitCode: null,
			timedOut: false,
			truncated: true,
			killed: true,
			outputCapped: true,
		};
		const out = await sandboxes.execBytesArgv(conv, ["cat", "big.bin"], execOpts);
		expectRestarted(engine, name, out.note);
	});
});

// Cancellation: a signal that lands while a call is parked — inside a
// deferred preflight or queued on the conversation lane — must stop the
// call before any mutation dispatches, not after.
describe("aborted lifecycle calls never start a mutation", () => {
	function seeded(conv: string) {
		const name = containerNameFor(conv, PREFIX);
		const engine = fakeEngine({ containers: [{ name }] });
		const rigged = rig(engine);
		rigged.store.put({
			conversationId: conv,
			container: name,
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});
		engine.containers.get(name)!.files.set("/work/keep.txt", new TextEncoder().encode("k"));
		return { engine, ...rigged, name };
	}

	const until = async (cond: () => boolean): Promise<void> => {
		for (let i = 0; i < 200 && !cond(); i++) {
			await new Promise((r) => setImmediate(r));
		}
	};

	// A podman read parked on a gate: `entered` flips when the op
	// reaches it, `release()` lets it complete.
	function hold(
		podman: Podman,
		method: "inspect" | "imageExists",
	): { entered: () => boolean; release: () => void } {
		let entered = false;
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		if (method === "inspect") {
			const orig = podman.inspect.bind(podman);
			podman.inspect = async (n, c) => {
				entered = true;
				await gate;
				return orig(n, c);
			};
		} else {
			const orig = podman.imageExists.bind(podman);
			podman.imageExists = async (ref, c) => {
				entered = true;
				await gate;
				return orig(ref, c);
			};
		}
		return { entered: () => entered, release };
	}

	test("cancellation during start still reconciles the stored network-off intent", async () => {
		const conv = "dm:abort-start";
		const { engine, sandboxes, name } = seeded(conv);
		const container = engine.containers.get(name)!;
		container.running = false;
		container.networks.add(NETWORK);
		const ctl = new AbortController();
		const start = engine.podman.start.bind(engine.podman);
		engine.podman.start = async (...args) => {
			await start(...args);
			ctl.abort();
		};
		await expect(
			sandboxes.catFile(conv, "/work/keep.txt", { abortSignal: ctl.signal }),
		).rejects.toThrow();
		expect(container.running).toBe(true);
		expect(container.networks.size).toBe(0);
	});

	test("reset aborted inside a deferred preflight never rms or recreates", async () => {
		const conv = "dm:abort-preflight";
		const { engine, sandboxes, store, name } = seeded(conv);
		const gate = hold(engine.podman, "imageExists");
		const ctl = new AbortController();
		const pending = sandboxes.reset(conv, undefined, { abortSignal: ctl.signal });
		await until(gate.entered);
		ctl.abort();
		gate.release();
		await expect(pending).rejects.toThrow();
		expect(engine.calls.some((a) => a[0] === "rm")).toBe(false);
		expect(engine.calls.some((a) => a[0] === "run")).toBe(false);
		expect(engine.containers.get(name)!.files.has("/work/keep.txt")).toBe(true);
		expect(store.get(conv)!.container).toBe(name);
	});

	test("reset aborted while parked behind the lane never rms or recreates", async () => {
		const conv = "dm:abort-lane";
		const { engine, sandboxes, store, name } = seeded(conv);
		// Park a network toggle inside the lane; the reset queues behind it.
		const gate = hold(engine.podman, "inspect");
		const first = sandboxes.setNetwork(conv, true);
		await until(gate.entered);
		const ctl = new AbortController();
		const pending = sandboxes.reset(conv, undefined, { abortSignal: ctl.signal });
		await new Promise((r) => setImmediate(r));
		ctl.abort();
		gate.release();
		await expect(pending).rejects.toThrow();
		await first;
		expect(engine.calls.some((a) => a[0] === "rm")).toBe(false);
		expect(engine.calls.some((a) => a[0] === "run")).toBe(false);
		expect(engine.containers.get(name)!.files.has("/work/keep.txt")).toBe(true);
	});

	test("setNetwork aborted mid-reconcile never connects or disconnects", async () => {
		const conv = "dm:abort-net";
		const { engine, sandboxes, store, name } = seeded(conv);
		const gate = hold(engine.podman, "inspect");
		const ctl = new AbortController();
		const pending = sandboxes.setNetwork(conv, true, { abortSignal: ctl.signal });
		await until(gate.entered);
		ctl.abort();
		gate.release();
		await expect(pending).rejects.toThrow();
		expect(
			engine.calls.some((a) => a[0] === "network" && (a[1] === "connect" || a[1] === "disconnect")),
		).toBe(false);
		expect(engine.containers.get(name)!.networks.size).toBe(0);
		expect(store.get(conv)!.network).toBe(false);
	});

	test("cpIn aborted while parked behind the lane never copies", async () => {
		const conv = "dm:abort-import";
		const { engine, sandboxes } = seeded(conv);
		const gate = hold(engine.podman, "inspect");
		const first = sandboxes.setNetwork(conv, true);
		await until(gate.entered);
		const ctl = new AbortController();
		const pending = sandboxes.cpIn(conv, "/tmp/nope", "/work/x", { abortSignal: ctl.signal });
		await new Promise((r) => setImmediate(r));
		ctl.abort();
		gate.release();
		await expect(pending).rejects.toThrow();
		await first;
		expect(engine.calls.some((a) => a[0] === "cp")).toBe(false);
	});
});

describe("catFile", () => {
	test("an abort during the test -f probe surfaces AbortError, not a read failure", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		const conv = "dm:abort";
		const controller = new AbortController();
		// The real subprocess boundary: an aborted boundedRun resolves
		// killed (it never rejects) — the probe exits non-zero, and
		// without an abort check that reads as "not a regular file".
		engine.flags.execImpl = (_args, opts) => {
			const proc = spawnProc(["/bin/sh", "-c", "sleep 30"]);
			controller.abort();
			return boundedRun(proc, opts);
		};
		const err = await sandboxes.catFile(conv, "/work/any", { abortSignal: controller.signal }).then(
			() => null,
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(DOMException);
		expect((err as DOMException).name).toBe("AbortError");
		expect(engine.execCalls).toHaveLength(1);
		expect(engine.execCalls[0]).toContain("sb-check");
	});

	test("a failed probe without an abort still reports not-a-regular-file", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		engine.flags.execImpl = async () => ({
			stdout: "",
			stderr: "",
			exitCode: 1,
			timedOut: false,
			truncated: false,
			killed: false,
		});
		await expect(sandboxes.catFile("dm:x", "/work/missing")).rejects.toThrow(/not a regular file/);
	});
});

describe("all exec variants share recovery and cancellation fences", () => {
	const variants = ["exec", "execArgv", "execBytesArgv"] as const;
	function dispatch(
		sandboxes: ReturnType<typeof makeSandboxes>,
		variant: (typeof variants)[number],
		signal?: AbortSignal,
	) {
		const opts = { ...execOpts, ...(signal ? { abortSignal: signal } : {}) };
		return variant === "exec"
			? sandboxes.exec(CONV, "sleep 999", opts)
			: variant === "execArgv"
				? sandboxes.execArgv(CONV, ["sleep", "999"], opts)
				: sandboxes.execBytesArgv(CONV, ["sleep", "999"], opts);
	}

	for (const variant of variants) {
		test(`${variant}: a killed call cannot restart a reset replacement`, async () => {
			const engine = fakeEngine();
			const { sandboxes } = rig(engine);
			const stopped = {
				stderr: "",
				exitCode: null,
				timedOut: true,
				truncated: false,
				killed: true,
			};
			engine.podman.exec = async () => {
				await sandboxes.reset(CONV);
				return { ...stopped, stdout: "" };
			};
			engine.podman.execBytes = async () => {
				await sandboxes.reset(CONV);
				return { ...stopped, stdout: new Uint8Array() };
			};
			const out = await dispatch(sandboxes, variant);
			expect(out.note).toContain("outlived its deadline");
			expect(out.note).toContain("replaced meanwhile");
			expect(out.note).toContain("files are gone");
			expect(engine.calls.some((a) => a[0] === "restart")).toBe(false);
		});

		test(`${variant}: killed siblings share one restart`, async () => {
			const engine = fakeEngine();
			const { sandboxes } = rig(engine);
			const releases: Array<() => void> = [];
			const wait = () => new Promise<void>((resolve) => releases.push(resolve));
			const stopped = {
				stderr: "",
				exitCode: null,
				timedOut: true,
				truncated: false,
				killed: true,
			};
			engine.podman.exec = async () => {
				await wait();
				return { ...stopped, stdout: "" };
			};
			engine.podman.execBytes = async () => {
				await wait();
				return { ...stopped, stdout: new Uint8Array() };
			};
			const first = dispatch(sandboxes, "exec");
			const sibling = dispatch(sandboxes, variant);
			for (let i = 0; i < 200 && releases.length < 2; i++) {
				await new Promise((r) => setImmediate(r));
			}
			expect(releases).toHaveLength(2);
			releases[0]!();
			await first;
			releases[1]!();
			const out = await sibling;
			expect(out.note).toContain("sibling command already restarted");
			expect(engine.calls.filter((a) => a[0] === "restart")).toHaveLength(1);
		});

		test(`${variant}: a late abort after normal completion never restarts`, async () => {
			const engine = fakeEngine();
			const { sandboxes } = rig(engine);
			const controller = new AbortController();
			const completed = {
				stderr: "",
				exitCode: 0,
				timedOut: false,
				truncated: false,
				killed: false,
			};
			engine.podman.exec = async () => {
				controller.abort();
				return { ...completed, stdout: "" };
			};
			engine.podman.execBytes = async () => {
				controller.abort();
				return { ...completed, stdout: new Uint8Array() };
			};
			await dispatch(sandboxes, variant, controller.signal);
			expect(engine.calls.some((a) => a[0] === "restart")).toBe(false);
		});

		test(`${variant}: already-cancelled calls never reach the engine`, async () => {
			const engine = fakeEngine();
			const { sandboxes } = rig(engine);
			await expect(dispatch(sandboxes, variant, AbortSignal.abort())).rejects.toThrow();
			expect(engine.calls).toEqual([]);
			expect(engine.execCalls).toEqual([]);
		});
	}
});

// warnIfStranded — the disable report's contract: silent on an empty
// store; with rows, one warn naming every container in the podman rm
// line (a removed block can't reap them — the operator does).
describe("warnIfStranded", () => {
	function capture(): { lines: string[]; stop: () => void } {
		const lines: string[] = [];
		setLogFile("sandboxes-test.log");
		setLogWriter((_path, line) => lines.push(line));
		return {
			lines,
			stop: () => {
				setLogFile(null);
				setLogWriter(null);
			},
		};
	}

	const row = (conv: string, container: string) => ({
		conversationId: conv,
		container,
		image: IMAGE,
		network: true,
		createdAt: 1,
		lastUsedAt: 1,
	});

	test("an empty store warns nothing", () => {
		const cap = capture();
		try {
			const store = openSandboxes(tmpDb("goblin-sbx-"));
			warnIfStranded(store);
			expect(cap.lines).toHaveLength(0);
			store.close();
		} finally {
			cap.stop();
		}
	});

	test("tracked rows warn once with every container in the rm line", () => {
		const cap = capture();
		try {
			const store = openSandboxes(tmpDb("goblin-sbx-"));
			store.put(row("dm:1", "goblin-sbx-aaa"));
			store.put(row("dm:2", "goblin-sbx-bbb"));
			warnIfStranded(store);
			expect(cap.lines).toHaveLength(1);
			expect(cap.lines[0]).toContain("2 tracked container(s)");
			expect(cap.lines[0]).toContain("podman rm -f goblin-sbx-aaa goblin-sbx-bbb");
			store.close();
		} finally {
			cap.stop();
		}
	});
});

describe("a sandbox keeps what it was asked", () => {
	const name = containerNameFor(CONV, PREFIX);
	const killed: BoundedProc = { stdout: "", stderr: "", exitCode: null, timedOut: true, truncated: false, killed: true };
	const runs = (engine: ReturnType<typeof fakeEngine>) => engine.calls.filter((c) => c[0] === "run");
	const staleRow = (store: ReturnType<typeof rig>["store"], conv: string) =>
		store.put({
			conversationId: conv,
			container: containerNameFor(conv, PREFIX),
			image: IMAGE,
			network: false,
			createdAt: 1,
			lastUsedAt: 1,
		});

	test("it is created under the configured limits", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine, { memory: "3g", cpus: 3, pids: 333 });

		await sandboxes.exec(CONV, "true", execOpts);

		const run = runs(engine)[0]!;
		for (const [flag, value] of [["--memory", "3g"], ["--cpus", "3"], ["--pids-limit", "333"]]) {
			expect(run[run.indexOf(flag!) + 1]).toBe(value!);
		}
	});

	test("a reset image and a closed network are what the next recreation uses", async () => {
		const other = "docker.io/library/debian:stable-slim";
		const engine = fakeEngine({ images: [other] });
		const { sandboxes, store } = rig(engine);
		await sandboxes.setNetwork(CONV, true);

		await sandboxes.reset(CONV, other);

		expect(store.get(CONV)).toMatchObject({ image: other, network: false });
		engine.containers.delete(name);
		await sandboxes.exec(CONV, "true", execOpts);
		expect(engine.containers.get(name)!.image).toBe(other);
		expect(engine.containers.get(name)!.networks.has(NETWORK)).toBe(false);
	});

	test("reset leaves a container it did not make alone", async () => {
		const engine = fakeEngine({ containers: [{ name, labels: {} }] });
		const { sandboxes } = rig(engine);

		await expect(sandboxes.reset(CONV)).rejects.toThrow(/without the goblin.sandbox label/);

		expect(engine.containers.has(name)).toBe(true);
		expect(engine.calls.some((c) => c[0] === "rm")).toBe(false);
	});

	test("an adopted stopped container is started", async () => {
		const engine = fakeEngine({ containers: [{ name, running: false }] });
		const { sandboxes } = rig(engine);

		const out = await sandboxes.exec(CONV, "true", execOpts);

		expect(engine.containers.get(name)!.running).toBe(true);
		expect(out.note).toContain("restarted");
	});

	test("the restart after a killed command takes a stray network off again", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		engine.flags.execImpl = async () => {
			engine.containers.get(name)!.networks.add(NETWORK);
			return killed;
		};

		const out = await sandboxes.exec(CONV, "sleep 999", execOpts);

		expect(engine.containers.get(name)!.networks.has(NETWORK)).toBe(false);
		expect(out.note).toContain("created a new sandbox");
		expect(out.note).toContain("outlived its deadline");
	});

	test.each([
		["cut off", { truncated: true, exitCode: 0 }, /cap/],
		["unreadable", { truncated: false, exitCode: 1 }, /could not read/],
	])("an export returns no bytes when the file is %s", async (_what, over, message) => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		await sandboxes.exec(CONV, "true", execOpts);
		engine.containers.get(name)!.files.set("/work/a", new TextEncoder().encode("a"));
		engine.flags.execBytesResult = { stdout: new TextEncoder().encode("a"), stderr: "", timedOut: false, killed: false, ...over };

		await expect(sandboxes.catFile(CONV, "/work/a")).rejects.toThrow(message);
	});

	test("a network the engine did not connect is not reported as on", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = rig(engine);
		await sandboxes.exec(CONV, "true", execOpts);
		const connect = engine.podman.networkConnect;
		engine.podman.networkConnect = async () => {};

		await expect(sandboxes.setNetwork(CONV, true)).rejects.toThrow(/would not confirm network connect/);

		expect(store.get(CONV)!.network).toBe(false);
		engine.podman.networkConnect = connect;
	});

	test("two first commands at once make one container", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);

		await Promise.all([sandboxes.exec(CONV, "true", execOpts), sandboxes.exec(CONV, "true", execOpts)]);

		expect(runs(engine)).toHaveLength(1);
	});

	test("a command that arrives during a queued reset waits for it", async () => {
		const engine = fakeEngine();
		const { sandboxes } = rig(engine);
		await sandboxes.exec(CONV, "true", execOpts);
		const gate = Promise.withResolvers<void>();
		const parked = Promise.withResolvers<void>();
		engine.flags.onRm = async () => {
			parked.resolve();
			await gate.promise;
		};
		const first = sandboxes.exec(CONV, "true", execOpts);
		const reset = sandboxes.reset(CONV);
		await first;
		await parked.promise;
		const before = engine.execCalls.length;

		const late = sandboxes.exec(CONV, "true", execOpts);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(engine.execCalls.length).toBe(before);

		gate.resolve();
		await Promise.all([reset, late]);
		expect(runs(engine)).toHaveLength(2);
	});

	test("an owner who returns while the sweep is busy elsewhere keeps the sandbox", async () => {
		const other = containerNameFor("dm:a", PREFIX);
		const mine = containerNameFor("dm:b", PREFIX);
		const engine = fakeEngine({ containers: [{ name: other }, { name: mine }] });
		const { sandboxes, store } = rig(engine, { idleHours: 1 });
		staleRow(store, "dm:a");
		staleRow(store, "dm:b");
		const gate = Promise.withResolvers<void>();
		const parked = Promise.withResolvers<void>();
		const removed: string[] = [];
		engine.flags.onRm = async (target) => {
			removed.push(target);
			if (target !== other) return;
			parked.resolve();
			await gate.promise;
		};
		const caller = sandboxes.exec(CONV, "true", execOpts);
		await parked.promise;

		const owner = sandboxes.exec("dm:b", "true", execOpts);
		await new Promise<void>((resolve) => setImmediate(resolve));
		gate.resolve();
		await Promise.all([caller, owner]);

		expect(removed).toEqual([other]);
		expect(store.get("dm:b")).not.toBeNull();
	});

	test("two calls at once remove an idle sandbox once", async () => {
		const stale = containerNameFor("dm:a", PREFIX);
		const engine = fakeEngine({ containers: [{ name: stale }] });
		const { sandboxes, store } = rig(engine, { idleHours: 1 });
		staleRow(store, "dm:a");

		await Promise.all([sandboxes.exec(CONV, "true", execOpts), sandboxes.exec("dm:2", "true", execOpts)]);

		expect(engine.calls.filter((c) => c[0] === "rm")).toHaveLength(1);
	});
});

describe("an asked-for network off outlives whatever goes wrong", () => {
	const conv = "dm:stays-off";
	const name = containerNameFor(conv, PREFIX);
	const never = <T>(): Promise<T> => new Promise<T>(() => {});

	function restarted(engine: ReturnType<typeof fakeEngine>, store: ReturnType<typeof openSandboxes>) {
		return makeSandboxes({
			podman: engine.podman,
			store,
			config: () => sandboxConfigSchema.parse({}),
			containerPrefix: PREFIX,
			networkName: NETWORK,
		});
	}

	async function online(engine: ReturnType<typeof fakeEngine>) {
		const { sandboxes, store } = rig(engine);
		await sandboxes.setNetwork(conv, true);
		return { sandboxes, store };
	}

	test("a crash right after the disconnect does not reconnect on the next call", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = await online(engine);
		const inspect = engine.podman.inspect.bind(engine.podman);
		const crashed = new Promise<void>((resolve) => {
			engine.flags.onDisconnect = () => {
				engine.podman.inspect = () => {
					resolve();
					return never();
				};
			};
		});
		void sandboxes.setNetwork(conv, false);
		await crashed;
		engine.podman.inspect = inspect;
		engine.flags.onDisconnect = undefined;

		await restarted(engine, store).exec(conv, "true", execOpts);

		expect(engine.containers.get(name)!.networks.size).toBe(0);
	});

	test("a crash while the unconfirmed sandbox is being removed leaves it to come back offline", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = await online(engine);
		engine.flags.failDisconnect = true;
		const removing = new Promise<void>((resolve) => {
			engine.flags.onRm = () => {
				resolve();
				return never();
			};
		});
		void sandboxes.setNetwork(conv, false);
		await removing;
		engine.flags.failDisconnect = false;
		engine.flags.onRm = undefined;

		await restarted(engine, store).exec(conv, "true", execOpts);

		expect(engine.containers.get(name)!.networks.size).toBe(0);
	});

	test("a stopped sandbox is not reconnected on the way to being turned off", async () => {
		const engine = fakeEngine();
		const { sandboxes } = await online(engine);
		const container = engine.containers.get(name)!;
		container.running = false;
		container.networks.clear();
		const before = engine.calls.length;

		await sandboxes.setNetwork(conv, false);

		expect(engine.calls.slice(before).filter((a) => a[0] === "network" && a[1] === "connect")).toEqual([]);
		expect(container.networks.size).toBe(0);
	});

	test("an off that fails while the stopped sandbox is being started is still remembered", async () => {
		const engine = fakeEngine();
		const { sandboxes, store } = await online(engine);
		engine.containers.get(name)!.running = false;
		const start = engine.podman.start.bind(engine.podman);
		engine.podman.start = async () => {
			throw new Error("start wedged");
		};
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow("start wedged");
		engine.podman.start = start;

		await sandboxes.exec(conv, "true", execOpts);

		expect(store.get(conv)!.network).toBe(false);
		expect(engine.containers.get(name)!.networks.size).toBe(0);
	});

	test("a sandbox found with no record and unable to go offline comes back offline", async () => {
		const engine = fakeEngine({ containers: [{ name, networks: [NETWORK] }] });
		const { sandboxes } = rig(engine);
		engine.flags.failDisconnect = true;
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(/container was removed/);
		engine.flags.failDisconnect = false;

		await sandboxes.exec(conv, "true", execOpts);

		expect(engine.containers.get(name)!.networks.size).toBe(0);
	});

	test("a reset whose fresh sandbox cannot go offline comes back offline", async () => {
		const engine = fakeEngine();
		const { sandboxes } = await online(engine);
		engine.flags.failDisconnect = true;
		await expect(sandboxes.reset(conv)).rejects.toThrow(/network disconnect failed/);
		engine.flags.failDisconnect = false;

		await sandboxes.exec(conv, "true", execOpts);

		expect(engine.containers.get(name)!.networks.size).toBe(0);
	});

	test("the failure says the sandbox comes back offline", async () => {
		const engine = fakeEngine();
		const { sandboxes } = await online(engine);
		engine.flags.failDisconnect = true;
		await expect(sandboxes.setNetwork(conv, false)).rejects.toThrow(
			"the next call recreates it with the network off",
		);
	});
});

describe("a sandbox whose creation was cut", () => {
	const conv = "dm:cut";
	const name = containerNameFor(conv, PREFIX);
	const never = <T>(): Promise<T> => new Promise<T>(() => {});

	function restarted(
		engine: ReturnType<typeof fakeEngine>,
		store: ReturnType<typeof openSandboxes>,
		config?: Partial<SandboxConfig>,
	) {
		return makeSandboxes({
			podman: engine.podman,
			store,
			config: () => ({ ...sandboxConfigSchema.parse({}), ...config }),
			containerPrefix: PREFIX,
			networkName: NETWORK,
		});
	}

	async function cutAtDisconnect(
		engine: ReturnType<typeof fakeEngine>,
		start: (sandboxes: ReturnType<typeof makeSandboxes>) => Promise<unknown>,
	) {
		const { sandboxes, store } = rig(engine);
		const disconnect = engine.podman.networkDisconnect.bind(engine.podman);
		const cut = new Promise<void>((resolve) => {
			engine.podman.networkDisconnect = () => {
				resolve();
				return never();
			};
		});
		void start(sandboxes);
		await cut;
		engine.podman.networkDisconnect = disconnect;
		expect(engine.containers.get(name)!.networks.has(NETWORK)).toBe(true);
		return store;
	}

	for (const running of [true, false]) {
		test(`comes back with its network off (${running ? "still running" : "stopped"})`, async () => {
			const engine = fakeEngine();
			const store = await cutAtDisconnect(engine, (s) => s.exec(conv, "true", execOpts));
			engine.containers.get(name)!.running = running;

			const next = restarted(engine, store);
			const out = await next.exec(conv, "true", execOpts);

			expect(engine.containers.get(name)!.networks.size).toBe(0);
			expect(store.get(conv)!.network).toBe(false);
			expect(out.note).toBe("created a new sandbox (network off)");
			expect((await next.exec(conv, "true", execOpts)).note).toBeUndefined();
		});
	}

	test("comes back with its network off when a reset made it", async () => {
		const engine = fakeEngine();
		const store = await cutAtDisconnect(engine, (s) => s.reset(conv));

		await restarted(engine, store).exec(conv, "true", execOpts);

		expect(engine.containers.get(name)!.networks.size).toBe(0);
		expect(store.get(conv)!.network).toBe(false);
	});

	test("is made as new when its container never appeared", async () => {
		const other = "docker.io/library/debian:stable-slim";
		const engine = fakeEngine({ images: [other] });
		const { sandboxes, store } = rig(engine);
		const create = engine.podman.create.bind(engine.podman);
		const cut = new Promise<void>((resolve) => {
			engine.podman.create = () => {
				resolve();
				return never();
			};
		});
		void sandboxes.exec(conv, "true", execOpts);
		await cut;
		engine.podman.create = create;

		const out = await restarted(engine, store, { image: other }).exec(conv, "true", execOpts);

		expect(out.note).toBe("created a new sandbox (network off)");
		expect(engine.containers.get(name)!.image).toBe(other);
		expect(engine.containers.get(name)!.networks.size).toBe(0);
		expect(store.get(conv)!.image).toBe(other);
	});

	test("a store from before creation was recorded opens with its rows finished", () => {
		const path = tmpDb("goblin-sbx-old-");
		const old = new Database(path);
		old.run(`CREATE TABLE sandboxes (conversation_id TEXT PRIMARY KEY, container TEXT NOT NULL, image TEXT NOT NULL,
			network INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL)`);
		old.run("INSERT INTO sandboxes VALUES (?, ?, ?, 1, 1, 1)", [conv, name, IMAGE]);
		old.close();

		const row = openSandboxes(path).get(conv)!;

		expect(row.creating).toBe(false);
		expect(row.network).toBe(true);
	});

	test("can still be given its network", async () => {
		const engine = fakeEngine();
		const store = await cutAtDisconnect(engine, (s) => s.exec(conv, "true", execOpts));

		await restarted(engine, store).setNetwork(conv, true);

		expect(engine.containers.get(name)!.networks.has(NETWORK)).toBe(true);
		expect(store.get(conv)!.network).toBe(true);
	});
});
