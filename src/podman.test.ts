// The podman adapter's argv contract: wall flags are load-bearing and
// must survive every spec variant, byte for byte. Fakes sit at the
// runner seam — no real podman runs here.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePodman, PodmanError } from "./podman.ts";
import { BoundaryError } from "./boundary-error.ts";

const WALL_FLAGS = [
	"--pull=never",
	"--uidmap",
	"0:40000:8192",
	"--gidmap",
	"0:40000:8192",
	"--cap-drop",
	"ALL",
	"--cap-add",
	"CHOWN,DAC_OVERRIDE,FOWNER,SETUID,SETGID",
	"--security-opt",
	"no-new-privileges",
	"--init",
];

function rig() {
	const calls: string[][] = [];
	const podman = makePodman({
		runner: async (args) => {
			calls.push([...args]);
			return { code: 0, stdout: "", stderr: "" };
		},
	});
	return { calls, podman };
}

describe("podman adapter argv", () => {
	test("classifies missing, transient, fatal, and runner failures", async () => {
		const errorFor = async (code: number, stderr: string) => {
			const podman = makePodman({ runner: async () => ({ code, stdout: "", stderr }) });
			try {
				await podman.start("c");
				throw new Error("expected failure");
			} catch (err) {
				if (err instanceof BoundaryError) return err;
				throw err;
			}
		};
		for (const diagnostic of ["no such container", "no such object", "no such network"]) {
			expect((await errorFor(125, diagnostic)).kind).toBe("missing");
		}
		for (const diagnostic of [
			"cannot connect to Podman",
			"connection refused",
			"resource temporarily unavailable",
			"database is locked",
			"timed out",
		]) {
			expect((await errorFor(125, diagnostic)).kind).toBe("transient");
		}
		expect((await errorFor(125, "permission denied")).kind).toBe("fatal");
		const podman = makePodman({ runner: async () => { throw new Error("spawn failed"); } });
		await expect(podman.start("c")).rejects.toMatchObject({ kind: "transient", boundary: "podman" });
		const exec = makePodman({ execRunner: async () => { throw new Error("spawn failed"); } });
		await expect(exec.exec("c", ["true"], { timeoutMs: 10, maxOutput: 10 })).rejects.toMatchObject({
			kind: "transient", boundary: "podman",
		});
		expect(new PodmanError("start", 2, "unknown").kind).toBe("fatal");
		expect(new BoundaryError("podman", "missing", "gone").kind).toBe("missing");
	});
	test("a custom command/hostname/shmSize keeps every wall flag", async () => {
		const { calls, podman } = rig();
		await podman.create({
			name: "goblin-desk-a",
			image: "localhost/goblin-desktop:1",
			network: "goblin-desktop",
			memory: "3g",
			cpus: 2,
			pids: 1024,
			command: ["/usr/local/bin/goblin-desktop-session"],
			hostname: "desktop",
			shmSize: "1g",
			labels: { "goblin.desktop": "1", "goblin.desktop.name": "a" },
		});
		const args = calls[0]!;
		for (const flag of WALL_FLAGS) expect(args).toContain(flag);
		for (const map of ["--uidmap", "--gidmap"]) expect(args[args.indexOf(map) + 1]).toBe("0:40000:8192");
		for (const flag of ["--shm-size", "1g", "--hostname", "desktop"]) {
			expect(args).toContain(flag);
		}
		expect(args).toContain("--label");
		expect(args).toContain("goblin.desktop=1");
		expect(args).toContain("goblin.desktop.name=a");
		// The custom command replaces the sandbox sleep verbatim.
		expect(args.at(-2)).toBe("localhost/goblin-desktop:1");
		expect(args.at(-1)).toBe("/usr/local/bin/goblin-desktop-session");
	});

	test("extraCaps appends to the five-cap allowlist; defaults stay the five", async () => {
		const { calls, podman } = rig();
		await podman.create({
			name: "goblin-desk-a",
			image: "localhost/goblin-desktop:1",
			network: "goblin-desktop",
			memory: "3g",
			cpus: 2,
			pids: 1024,
			command: ["/usr/local/bin/goblin-desktop-session"],
			hostname: "desktop",
			shmSize: "1g",
			extraCaps: ["SYS_CHROOT"],
			labels: { "goblin.desktop": "1", "goblin.desktop.name": "a" },
		});
		const args = calls[0]!;
		expect(args).toEqual(
			expect.arrayContaining(["--cap-add", "CHOWN,DAC_OVERRIDE,FOWNER,SETUID,SETGID,SYS_CHROOT"]),
		);
		// The default spec keeps the exact five — nothing inferred.
		await podman.create({
			name: "goblin-sbx-x",
			image: "docker.io/library/alpine:latest",
			network: "goblin-sandbox",
			memory: "2g",
			cpus: 2,
			pids: 512,
			labels: { "goblin.sandbox": "1" },
		});
		expect(calls[1]).toEqual(
			expect.arrayContaining(["--cap-add", "CHOWN,DAC_OVERRIDE,FOWNER,SETUID,SETGID"]),
		);
	});

	test("a non-cap-name in extraCaps throws before any podman call", async () => {
		const { calls, podman } = rig();
		await expect(
			podman.create({
				name: "goblin-desk-a",
				image: "localhost/goblin-desktop:1",
				network: "goblin-desktop",
				memory: "3g",
				cpus: 2,
				pids: 1024,
				extraCaps: ["-rf /", "sys_chroot"],
				labels: {},
			}),
		).rejects.toThrow(/invalid extra capability/);
		expect(calls.length).toBe(0);
	});

	test("a default spec still ends in the sandbox sleep and hostname", async () => {
		const { calls, podman } = rig();
		await podman.create({
			name: "goblin-sbx-x",
			image: "docker.io/library/alpine:latest",
			network: "goblin-sandbox",
			memory: "2g",
			cpus: 2,
			pids: 512,
			labels: { "goblin.sandbox": "1" },
		});
		const args = calls[0]!;
		for (const flag of WALL_FLAGS) expect(args).toContain(flag);
		for (const map of ["--uidmap", "--gidmap"]) expect(args[args.indexOf(map) + 1]).toBe("0:40000:8192");
		expect(args).not.toContain("--shm-size");
		expect(args).toEqual(expect.arrayContaining(["--hostname", "sandbox"]));
		expect(args.slice(-4)).toEqual([
			"docker.io/library/alpine:latest",
			"/bin/sh",
			"-c",
			"mkdir -p /work && exec sleep infinity",
		]);
	});

	test("exec carries user/env/workdir overrides", async () => {
		const execCalls: string[][] = [];
		const podman = makePodman({
			execRunner: async (args) => {
				execCalls.push([...args]);
				return {
					stdout: "",
					stderr: "",
					exitCode: 0,
					timedOut: false,
					killed: false,
					truncated: false,
				};
			},
		});
		await podman.exec("c", ["true"], {
			timeoutMs: 1000,
			maxOutput: 1024,
			user: "desk",
			env: { DISPLAY: ":99", HOME: "/home/desk" },
			workdir: "/run/desk",
		});
		expect(execCalls[0]).toEqual([
			"exec",
			"-w",
			"/run/desk",
			"-u",
			"desk",
			"-e",
			"DISPLAY=:99",
			"-e",
			"HOME=/home/desk",
			"c",
			"true",
		]);
	});
});

describe("networkEnsure convergence", () => {
	const STRICT = JSON.stringify([{ options: { isolate: "strict" } }]);

	// inspect → create → re-inspect: a losing create is only a real
	// failure when the re-inspect still finds nothing usable.
	function raceRig(opts: { secondInspect: { code: number; stdout: string; stderr: string } }) {
		const calls: string[][] = [];
		let inspections = 0;
		const podman = makePodman({
			runner: async (args) => {
				calls.push([...args]);
				if (args[0] === "network" && args[1] === "inspect") {
					inspections++;
					return inspections === 1
						? { code: 1, stdout: "", stderr: "not found" }
						: opts.secondInspect;
				}
				if (args[0] === "network" && args[1] === "create") {
					return { code: 1, stdout: "", stderr: "network already exists" };
				}
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		return { calls, podman, inspections: () => inspections };
	}

	test("a losing create accepts the winner's identical network", async () => {
		const r = raceRig({
			secondInspect: { code: 0, stdout: STRICT, stderr: "" },
		});
		await r.podman.networkEnsure("goblin-sandbox", "c1");
		expect(r.inspections()).toBe(2);
	});

	test("a real create failure still throws when nothing usable appeared", async () => {
		const r = raceRig({
			secondInspect: { code: 1, stdout: "", stderr: "not found" },
		});
		await expect(r.podman.networkEnsure("goblin-sandbox", "c1")).rejects.toThrow(/network create/);
	});

	test("a network that appeared without isolate=strict is refused", async () => {
		const r = raceRig({
			secondInspect: {
				code: 0,
				stdout: JSON.stringify([{ options: { isolate: "none" } }]),
				stderr: "",
			},
		});
		await expect(r.podman.networkEnsure("goblin-sandbox", "c1")).rejects.toThrow(/isolate=strict/);
	});
});

describe("podman adapter failures", () => {
	const failing = (code: number, stderr: string, stdout = "") => makePodman({ runner: async () => ({ code, stdout, stderr }) });

	test.each([
		["cp", (p: ReturnType<typeof makePodman>) => p.cp("c", "/h", "/g")],
		["restart", (p: ReturnType<typeof makePodman>) => p.restart("c")],
		["rm", (p: ReturnType<typeof makePodman>) => p.rm("c")],
		["image exists", (p: ReturnType<typeof makePodman>) => p.imageExists("x")],
	])("a failed %s is reported, not swallowed", async (_op, call) => {
		await expect(call(failing(125, "Error: storage broke"))).rejects.toThrow(/storage broke/);
	});

	test("a podman that never answered is worth retrying", async () => {
		await expect(failing(-1, "").start("c")).rejects.toMatchObject({ kind: "transient" });
	});

	test("an inspect that names a missing container only on stderr reads as missing", async () => {
		await expect(failing(125, "Error: no such container c").inspect("c")).resolves.toMatchObject({ state: "missing" });
	});

	test("labelled containers are listed without blank lines", async () => {
		await expect(failing(0, "", "goblin-a\n goblin-b \n\n").listByLabel("l")).resolves.toEqual(["goblin-a", "goblin-b"]);
	});
});

test("killing a live stream ends the podman process and reports no exit code", async () => {
	const bin = mkdtempSync(join(tmpdir(), "goblin-fake-podman-"));
	writeFileSync(join(bin, "podman"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
	const script = `
		const { makePodman } = await import(${JSON.stringify(join(import.meta.dir, "podman.ts"))});
		const stream = makePodman().execStream("c", ["x"], {});
		stream.kill();
		const exit = await stream.exited;
		process.stdout.write("RESULT " + JSON.stringify({ exitCode: exit.exitCode, wrote: stream.write(new Uint8Array([1])) }));
	`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		env: { ...process.env, PATH: `${bin}:${process.env["PATH"]}` },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 4000,
	});

	const out = await new Response(child.stdout).text();

	expect(out.slice(out.indexOf("RESULT "))).toBe('RESULT {"exitCode":null,"wrote":false}');
});
