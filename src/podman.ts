// Thin adapter over the podman CLI; fakes sit at the argv seam. No
// prune anywhere: lifecycle ops address an exact name or the
// goblin.sandbox/goblin.desktop label — the memory stack shares this
// container store.
// A timed-out exec is group-killed, which does NOT kill the
// in-container process — callers restart the container (sandboxes.ts).

import { z } from "zod";
import { BoundaryError } from './boundary-error.ts';
import type { BoundaryKind } from './boundary-error.ts';
import { log } from "./log.ts";
import { boundedRun, boundedRunBinary, spawnProc } from './proc.ts';
import type { BoundedProc, BoundedProcBytes } from './proc.ts';

export interface PodmanRunResult {
	code: number;
	stdout: string;
	stderr: string;
}
export type PodmanRunner = (args: string[]) => Promise<PodmanRunResult>;

export interface PodmanExecOpts {
	timeoutMs: number;
	maxOutput: number;
	abortSignal?: AbortSignal;
	/** exec -u: desktop containers keep a non-root session user. */
	user?: string;
	/** exec -e pairs: the session's DISPLAY/bus env for desk processes. */
	env?: Record<string, string>;
	/** exec -w — defaults to SANDBOX_WORKDIR. */
	workdir?: string;
}
export type PodmanExecRunner = (args: string[], opts: PodmanExecOpts) => Promise<BoundedProc>;
export type PodmanExecBytesRunner = (
	args: string[],
	opts: PodmanExecOpts,
) => Promise<BoundedProcBytes>;

// Lifecycle calls are local-socket round trips — the budget sits well
// above them.
const PODMAN_TIMEOUT_MS = 60_000;
const PODMAN_MAX_OUTPUT = 1 << 20;

const defaultRunner: PodmanRunner = async (args) => {
	const proc = spawnProc(["podman", ...args]);
	const r = await boundedRun(proc, {
		timeoutMs: PODMAN_TIMEOUT_MS,
		maxOutput: PODMAN_MAX_OUTPUT,
	});
	return {
		code: r.exitCode ?? -1,
		stdout: r.stdout,
		stderr: r.timedOut ? `podman timed out after ${PODMAN_TIMEOUT_MS}ms` : r.stderr,
	};
};

const defaultExecRunner: PodmanExecRunner = (args, opts) =>
	boundedRun(spawnProc(["podman", ...args]), opts);

const defaultExecBytesRunner: PodmanExecBytesRunner = (args, opts) =>
	boundedRunBinary(spawnProc(["podman", ...args]), opts);

export interface PodmanStreamExit {
	exitCode: number | null;
	stderr: string;
}

export interface PodmanStream {
	readonly stdout: ReadableStream<Uint8Array>;
	write(chunk: Uint8Array): boolean;
	endInput(): void;
	kill(): void;
	readonly exited: Promise<PodmanStreamExit>;
}

export type PodmanStreamOpts = Pick<PodmanExecOpts, "user" | "env" | "workdir">;
export type PodmanStreamRunner = (args: string[]) => PodmanStream;

const STREAM_STDERR_CAP = 4096;

const defaultStreamRunner: PodmanStreamRunner = (args) => {
	const proc = Bun.spawn(["podman", ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	let stderr = "";
	const drainStderr = (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of proc.stderr) {
			if (stderr.length < STREAM_STDERR_CAP) stderr += decoder.decode(chunk, { stream: true });
		}
	})().catch(() => undefined);
	let open = true;
	const closeStdin = (err: unknown): void => {
		if (open) log.debug("podman stream stdin closed", { error: err instanceof Error ? err.message : String(err) });
		open = false;
	};
	return {
		stdout: proc.stdout,
		write(chunk) {
			if (!open) return false;
			try {
				Promise.resolve(proc.stdin.write(chunk)).catch(closeStdin);
				Promise.resolve(proc.stdin.flush()).catch(closeStdin);
				return true;
			} catch (err) {
				closeStdin(err);
				return false;
			}
		},
		endInput() {
			if (!open) return;
			open = false;
			try {
				Promise.resolve(proc.stdin.end()).catch(closeStdin);
			} catch (err) {
				closeStdin(err);
			}
		},
		kill() {
			if (open) {
				open = false;
				try {
					Promise.resolve(proc.stdin.end()).catch(closeStdin);
				} catch (err) {
					closeStdin(err);
				}
			}
			if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
		},
		exited: proc.exited.then(async (code) => {
			open = false;
			await drainStderr;
			return { exitCode: proc.signalCode === null ? code : null, stderr: stderr.slice(0, STREAM_STDERR_CAP) };
		}),
	};
};

function podmanKind(code: number, message: string): BoundaryKind {
	if (/no such (?:container|object|network)/i.test(message)) return "missing";
	if (/cannot connect to podman|connection refused|resource temporarily unavailable|database is locked|timed out/i.test(message)) return "transient";
	return code === -1 ? "transient" : "fatal";
}

export class PodmanError extends BoundaryError {
	constructor(
		readonly op: string,
		readonly code: number,
		message: string,
	) {
		super("podman", podmanKind(code, message), `podman ${op} failed (exit ${code}): ${message}`);
		this.name = "PodmanError";
	}
}

// The sandbox's PID-1 command under --init. `--workdir /work` is not on
// the create argv: podman run refuses a workdir that doesn't exist in
// the image (measured — `workdir "/work" does not exist`), so the init
// command creates it and exec pins `-w`. `sleep infinity` is busybox-
// and coreutils-safe (verified on alpine).
export const SANDBOX_INIT_COMMAND = ["/bin/sh", "-c", "mkdir -p /work && exec sleep infinity"];
export const SANDBOX_WORKDIR = "/work";

export interface CreateSpec {
	name: string;
	image: string;
	network: string;
	memory: string;
	cpus: number;
	pids: number;
	labels: Record<string, string>;
	/** PID 1 command — the sandbox's idle sleep when omitted. */
	command?: string[];
	hostname?: string;
	shmSize?: string;
	/** Caps appended to the five-cap wall — desktops only (SYS_CHROOT
	 *  for Chromium's own sandbox). Never inferred from labels. */
	extraCaps?: readonly string[];
}

export interface ContainerInspect {
	state: "running" | "stopped" | "missing";
	/** The image ref the container was created from ("" when missing). */
	image: string;
	/** Attached network names ([] when missing or disconnected). */
	networks: string[];
	labels: Record<string, string>;
	/** State.StartedAt — the boot generation ("" when missing). A
	 *  restart moves it while Running stays true, so it is the only
	 *  witness that a recorded observation's boot is gone. */
	startedAt: string;
}

// podman inspect: an array of container objects ([] on a miss).
const inspectSchema = z.array(
	z
		.object({
			Config: z
				.object({
					Image: z.string(),
					Labels: z.record(z.string(), z.string()).nullable().optional(),
				})
				.passthrough(),
			// StartedAt optional: a build or fixture without it parses to
			// "" — an unknown generation, which callers treat as stable.
			State: z
				.object({ Status: z.string(), Running: z.boolean(), StartedAt: z.string().optional() })
				.passthrough(),
			NetworkSettings: z
				.object({ Networks: z.record(z.string(), z.unknown()).nullable().optional() })
				.passthrough(),
		})
		.passthrough(),
);

// options.isolate is the opt we create with and the existing-network
// check enforces.
const networkInspectSchema = z.array(
	z.object({ options: z.record(z.string(), z.string()).optional() }).passthrough(),
);

export interface Podman {
	/** Exists → verify isolate=strict (fail loud otherwise); missing →
	 *  create it with isolate=strict. */
	networkEnsure(name: string, conv?: string): Promise<void>;
	create(spec: CreateSpec, conv?: string): Promise<void>;
	inspect(name: string, conv?: string): Promise<ContainerInspect>;
	start(name: string, conv?: string): Promise<void>;
	/** -t 0: no grace — a restart here is for a dead-but-running exec. */
	restart(name: string, conv?: string): Promise<void>;
	/** -f -t 0 — idempotent (missing containers exit 0). */
	rm(name: string, conv?: string): Promise<void>;
	exec(name: string, argv: string[], opts: PodmanExecOpts, conv?: string): Promise<BoundedProc>;
	execBytes(
		name: string,
		argv: string[],
		opts: PodmanExecOpts,
		conv?: string,
	): Promise<BoundedProcBytes>;
	execStream(name: string, argv: string[], opts: PodmanStreamOpts, conv?: string): PodmanStream;
	cp(name: string, hostPath: string, containerPath: string, conv?: string): Promise<void>;
	networkConnect(network: string, name: string, conv?: string): Promise<void>;
	networkDisconnect(network: string, name: string, conv?: string): Promise<void>;
	imageExists(ref: string, conv?: string): Promise<boolean>;
	/** Names of containers carrying the label (all states). */
	listByLabel(label: string, conv?: string): Promise<string[]>;
}

export function makePodman(deps?: {
	runner?: PodmanRunner;
	execRunner?: PodmanExecRunner;
	execBytesRunner?: PodmanExecBytesRunner;
	streamRunner?: PodmanStreamRunner;
}): Podman {
	const runner = deps?.runner ?? defaultRunner;
	const execRunner = deps?.execRunner ?? defaultExecRunner;
	const execBytesRunner = deps?.execBytesRunner ?? defaultExecBytesRunner;
	const streamRunner = deps?.streamRunner ?? defaultStreamRunner;

	// Log the outcome here; the op interprets the exit code —
	// missing-vs-error is per-op.
	async function call(
		op: string,
		args: string[],
		fields: { container?: string | undefined; conversation?: string | undefined },
	): Promise<PodmanRunResult> {
		const t0 = performance.now();
		let r: PodmanRunResult;
		try {
			r = await runner(args);
		} catch (err) {
			log.error("podman call runner failed", err, { op, ...fields, ms: performance.now() - t0 });
			throw new BoundaryError("podman", "transient", `podman ${op} runner failed`, { cause: err });
		}
		log.info("podman call", {
			op,
			...fields,
			status: r.code,
			ms: performance.now() - t0,
		});
		return r;
	}

	function fail(op: string, r: PodmanRunResult): PodmanError {
		const detail = (r.stderr || r.stdout).replace(/\s+/g, " ").trim().slice(0, 300);
		const error = new PodmanError(op, r.code, detail === "" ? "no output" : detail);
		log[error.kind === "fatal" ? "error" : "warn"]("podman call failed", error, {
			op,
			exitCode: r.code,
			boundary: error.boundary,
			kind: error.kind,
		});
		return error;
	}

	function execArgs(name: string, argv: string[], opts: PodmanStreamOpts, interactive = false): string[] {
		return [
			"exec",
			...(interactive ? ["-i"] : []),
			"-w",
			opts.workdir ?? SANDBOX_WORKDIR,
			...(opts.user === undefined ? [] : ["-u", opts.user]),
			...(opts.env === undefined
				? []
				: Object.entries(opts.env).flatMap(([k, v]) => ["-e", `${k}=${v}`])),
			name,
			...argv,
		];
	}

	// false only when missing — a present-but-wrong network is a hard
	// error.
	async function networkOk(name: string, conv: string | undefined): Promise<boolean> {
		const r = await call("network inspect", ["network", "inspect", name], {
			conversation: conv,
		});
		if (r.code !== 0) return false;
		let parsed: z.infer<typeof networkInspectSchema>;
		try {
			parsed = networkInspectSchema.parse(JSON.parse(r.stdout));
		} catch (err) {
			throw new PodmanError("network inspect", 0, `unexpected output — ${err}`);
		}
		const isolate = parsed[0]?.options?.isolate;
		if (parsed.length === 0 || isolate !== "strict") {
			throw new PodmanError(
				"network inspect",
				0,
				`network ${name} exists without options.isolate=strict (found ${JSON.stringify(isolate ?? null)}) — refusing to use it`,
			);
		}
		return true;
	}

	return {
		async networkEnsure(name, conv) {
			if (await networkOk(name, conv)) return;
			const created = await call(
				"network create",
				["network", "create", "--opt", "isolate=strict", name],
				{ conversation: conv },
			);
			if (created.code === 0) return;
			// A peer's create can win the inspect→create gap — only a
			// now-compliant network turns the loser's failure into a
			// success; anything else reports the original create error.
			if (await networkOk(name, conv)) return;
			throw fail("network create", created);
		},

		async create(spec, conv) {
			const caps = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETUID", "SETGID"];
			for (const cap of spec.extraCaps ?? []) {
				// Names only — a bad string must never reach the argv.
				if (!/^[A-Z][A-Z0-9_]{0,31}$/.test(cap)) {
					throw new Error(`invalid extra capability ${JSON.stringify(cap)}`);
				}
				if (!caps.includes(cap)) caps.push(cap);
			}
			const args = [
				"run",
				"-d",
				"--name",
				spec.name,
				...Object.entries(spec.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
				"--pull=never",
				"--uidmap",
				"0:40000:8192",
				"--gidmap",
				"0:40000:8192",
				"--cap-drop",
				"ALL",
				"--cap-add",
				caps.join(","),
				"--security-opt",
				"no-new-privileges",
				"--network",
				spec.network,
				"--memory",
				spec.memory,
				"--cpus",
				String(spec.cpus),
				"--pids-limit",
				String(spec.pids),
				"--hostname",
				spec.hostname ?? "sandbox",
				...(spec.shmSize === undefined ? [] : ["--shm-size", spec.shmSize]),
				"--init",
				spec.image,
				...(spec.command ?? SANDBOX_INIT_COMMAND),
			];
			const r = await call("create", args, { container: spec.name, conversation: conv });
			if (r.code !== 0) throw fail("create", r);
		},

		async inspect(name, conv) {
			const r = await call("inspect", ["inspect", name], {
				container: name,
				conversation: conv,
			});
			const missing: ContainerInspect = {
				state: "missing",
				image: "",
				networks: [],
				labels: {},
				startedAt: "",
			};
			// Missing is `[]` on stdout (podman 6: "no such object" +
			// 125). Some builds exit non-zero with EMPTY stdout, naming it
			// on stderr — a bare throw there would wedge every reconcile
			// before create. Any other non-zero is a real failure.
			if (r.code !== 0) {
				if (r.stdout.trim() === "[]") return missing;
				if (r.stdout.trim() === "" && /no such (object|container)/i.test(r.stderr)) {
					return missing;
				}
				throw fail("inspect", r);
			}
			let parsed: z.infer<typeof inspectSchema>;
			try {
				parsed = inspectSchema.parse(JSON.parse(r.stdout));
			} catch (err) {
				throw new PodmanError("inspect", 0, `unexpected output — ${err}`);
			}
			const c = parsed[0];
			if (c === undefined) return missing;
			return {
				state: c.State.Running ? "running" : "stopped",
				image: c.Config.Image,
				networks: Object.keys(c.NetworkSettings.Networks ?? {}),
				labels: c.Config.Labels ?? {},
				startedAt: c.State.StartedAt ?? "",
			};
		},

		async start(name, conv) {
			const r = await call("start", ["start", name], {
				container: name,
				conversation: conv,
			});
			if (r.code !== 0) throw fail("start", r);
		},

		async restart(name, conv) {
			const r = await call("restart", ["restart", "-t", "0", name], {
				container: name,
				conversation: conv,
			});
			if (r.code !== 0) throw fail("restart", r);
		},

		async rm(name, conv) {
			const r = await call("rm", ["rm", "-f", "-t", "0", name], {
				container: name,
				conversation: conv,
			});
			if (r.code !== 0) throw fail("rm", r);
		},

		async exec(name, argv, opts, conv) {
			const t0 = performance.now();
			let r: BoundedProc;
			try {
				r = await execRunner(execArgs(name, argv, opts), opts);
			} catch (err) {
				log.error("podman exec runner failed", err, { op: "exec", container: name, conversation: conv, ms: performance.now() - t0 });
				throw new BoundaryError("podman", "transient", "podman exec runner failed", { cause: err });
			}
			log.info("podman call", {
				op: "exec",
				container: name,
				conversation: conv,
				status: r.exitCode,
				...(r.timedOut ? { timedOut: true } : {}),
				...(r.outputCapped === true ? { outputCapped: true } : {}),
				...(r.truncated ? { truncated: true } : {}),
				ms: performance.now() - t0,
			});
			return r;
		},

		async execBytes(name, argv, opts, conv) {
			const t0 = performance.now();
			let r: BoundedProcBytes;
			try {
				r = await execBytesRunner(execArgs(name, argv, opts), opts);
			} catch (err) {
				log.error("podman execBytes runner failed", err, { op: "execBytes", container: name, conversation: conv, ms: performance.now() - t0 });
				throw new BoundaryError("podman", "transient", "podman execBytes runner failed", { cause: err });
			}
			log.info("podman call", {
				op: "execBytes",
				container: name,
				conversation: conv,
				status: r.exitCode,
				...(r.timedOut ? { timedOut: true } : {}),
				...(r.outputCapped === true ? { outputCapped: true } : {}),
				...(r.truncated ? { truncated: true } : {}),
				ms: performance.now() - t0,
			});
			return r;
		},

		execStream(name, argv, opts, conv) {
			const t0 = performance.now();
			let stream: PodmanStream;
			try {
				stream = streamRunner(execArgs(name, argv, opts, true));
			} catch (err) {
				log.error("podman execStream runner failed", err, { op: "execStream", container: name, conversation: conv });
				throw new BoundaryError("podman", "transient", "podman execStream runner failed", { cause: err });
			}
			log.info("podman stream opened", { op: "execStream", container: name, conversation: conv });
			void stream.exited.then((exit) => {
				log.info("podman stream closed", {
					op: "execStream",
					container: name,
					conversation: conv,
					status: exit.exitCode,
					...(exit.exitCode !== 0 && exit.stderr.trim() !== "" ? { stderr: exit.stderr.trim().slice(0, 300) } : {}),
					ms: performance.now() - t0,
				});
			});
			return stream;
		},

		async cp(name, hostPath, containerPath, conv) {
			const r = await call("cp", ["cp", hostPath, `${name}:${containerPath}`], {
				container: name,
				conversation: conv,
			});
			if (r.code !== 0) throw fail("cp", r);
		},

		async networkConnect(network, name, conv) {
			const r = await call("network connect", ["network", "connect", network, name], {
				container: name,
				conversation: conv,
			});
			if (r.code !== 0) throw fail("network connect", r);
		},

		async networkDisconnect(network, name, conv) {
			const r = await call("network disconnect", ["network", "disconnect", network, name], {
				container: name,
				conversation: conv,
			});
			if (r.code !== 0) throw fail("network disconnect", r);
		},

		async imageExists(ref, conv) {
			const r = await call("image exists", ["image", "exists", ref], {
				conversation: conv,
			});
			if (r.code === 0) return true;
			if (r.code === 1) return false;
			throw fail("image exists", r);
		},

		async listByLabel(label, conv) {
			const r = await call(
				"ps",
				["ps", "-a", "--filter", `label=${label}`, "--format", "{{.Names}}"],
				{ conversation: conv },
			);
			if (r.code !== 0) throw fail("ps", r);
			return r.stdout
				.split("\n")
				.map((s) => s.trim())
				.filter((s) => s !== "");
		},
	};
}
